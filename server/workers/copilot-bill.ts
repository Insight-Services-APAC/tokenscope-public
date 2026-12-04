import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { GithubCopilotClient } from '../reconciliation/adapters/github-client'
import { GithubAppAuth } from '../reconciliation/adapters/github-app-auth'
import type { ResolvedCredential } from '../reconciliation/credentials'
import { seatLicenseOrg } from '../reconciliation/adapters/github'
import { createGovernanceKeyCache, resolveGithubGovernanceKey, type GovernanceKeyRef } from '../reconciliation/governance-keys'
import { loadGovernanceResolutionContext, resolveGithubVerdict } from '../governance/verdict'
import {
  teammateDimensionSnapshotSql,
  DIMENSION_SOURCE_INGEST_SNAPSHOT,
} from '../reconciliation/dimension-snapshot'
import { recordAuditEvent } from '../db/audit'
import { withProviderSource } from './source-lock'
import { recordSourceObserved } from '../usage/source-observation'
import { replaceCopilotSeatRoster } from '../reconciliation/copilot-seat-roster'
import { describeError } from '../utils/redact-probe-error'

type Db = PostgresJsDatabase<typeof schema>

export type CopilotBillSeatClient = Partial<
  Pick<GithubCopilotClient, 'listSeatsWithDiagnostics' | 'listOrgCopilotSeatsWithDiagnostics'>
>

export interface CopilotBillOptions {
  enterpriseSlug: string
  credential: ResolvedCredential
  now: Date
  flatSeatPriceUsd: number | null
  clientOverride?: CopilotBillSeatClient
}

export interface CopilotBillResult {
  seatsTotal: number
  seatsResolved: number
  seatsCarriedUnmapped: number
  flatRowsWritten: number
  flatRowsChanged: number
  overageRowsWritten: number
  prunedRows: number
  pruneDeferred: boolean
  seatPagesCapped: boolean
  seatRosterIncomplete: boolean
  seatPageShort: boolean
  seatOrgsUnavailable: number
}

export function monthStartIso(now: Date): string {
  const y = now.getUTCFullYear()
  const m = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}-01`
}

async function resolveRoster(db: Db, enterpriseSlug: string): Promise<Map<string, string>> {
  const rows = await db.execute<{ login: string; teammate_id: string }>(sql`
    SELECT DISTINCT ON (lower(identifier))
           lower(identifier) AS login, teammate_id::text AS teammate_id
    FROM teammate_identity_map
    WHERE system = 'github'
      AND (lower(enterprise_slug) = lower(${enterpriseSlug}) OR enterprise_slug IS NULL)
    ORDER BY lower(identifier), (enterprise_slug IS NULL) ASC
  `)
  const map = new Map<string, string>()
  for (const r of rows) map.set(r.login, r.teammate_id)
  return map
}

async function upsertCopilotBillRow(
  db: Db,
  row: {
    teammateId: string
    date: string
    source: string
    category: string
    costUsd: number
    chargebackExempt: boolean
    governanceVerdictSource: string
    governanceKey: GovernanceKeyRef
    raw: unknown
    rewriteUnchanged: boolean
  },
): Promise<boolean> {
  const teammateIdSql = sql`${row.teammateId}::uuid`
  const dims = teammateDimensionSnapshotSql(teammateIdSql)
  // why(invariant): a month below the archive floor is logged as arrived after archive and not written, in the same statement that reads the floor, so a provider correction cannot change a figure the retirement proved equal.
  const result = await db.execute<{ id: string }>(sql`
    WITH f AS (
      SELECT COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS at
    ), late AS (
      INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
      SELECT ${row.source}, ${row.date}::date, 'github', now(), now(), 1 FROM f WHERE ${row.date}::date < f.at
      ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1
      RETURNING 1
    )
    INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, category, chargeback_exempt, raw_payload,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source,
       provider_org_id, provider_enterprise_id, governance_key_status, governance_verdict_source)
    SELECT
      ${row.teammateId}::uuid, ${row.date}::date, 'copilot-cli', 0::bigint, 0::bigint,
       ${row.costUsd.toFixed(6)}::numeric, ${row.source}, ${row.category}, ${row.chargebackExempt}::boolean,
       ${JSON.stringify(row.raw)}::jsonb,
       ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId}, ${DIMENSION_SOURCE_INGEST_SNAPSHOT},
       ${row.governanceKey.providerOrgId}::uuid, ${row.governanceKey.providerEnterpriseId}::uuid,
       ${row.governanceKey.providerEnterpriseId ? 'resolved' : 'unresolved'}, ${row.governanceVerdictSource}
      FROM f WHERE ${row.date}::date >= f.at
    ON CONFLICT (teammate_id, date, tool, source)
    DO UPDATE SET
      cost_usd = EXCLUDED.cost_usd,
      category = EXCLUDED.category,
      raw_payload = EXCLUDED.raw_payload,
      pulled_at = NOW(),
      provider_org_id = EXCLUDED.provider_org_id,
      provider_enterprise_id = EXCLUDED.provider_enterprise_id,
      governance_key_status = EXCLUDED.governance_key_status,
      chargeback_exempt = EXCLUDED.chargeback_exempt,
      governance_verdict_source = EXCLUDED.governance_verdict_source
    WHERE ${row.rewriteUnchanged}::boolean
       OR (actual_spend.cost_usd, actual_spend.category, actual_spend.raw_payload,
           actual_spend.provider_org_id, actual_spend.provider_enterprise_id,
           actual_spend.governance_key_status, actual_spend.chargeback_exempt,
           actual_spend.governance_verdict_source)
      IS DISTINCT FROM
          (EXCLUDED.cost_usd, EXCLUDED.category, EXCLUDED.raw_payload,
           EXCLUDED.provider_org_id, EXCLUDED.provider_enterprise_id,
           EXCLUDED.governance_key_status, EXCLUDED.chargeback_exempt,
           EXCLUDED.governance_verdict_source)
    RETURNING id::text AS id
  `)
  return result.length > 0
}


const PRUNE_MAX_SKIP_RATIO = 0.5

async function enterpriseOrgSet(db: Db, enterpriseSlug: string): Promise<string[]> {
  const rows = await db.execute<{ org: string }>(sql`
    SELECT DISTINCT lower(po.external_org_id) AS org
    FROM provider_org po
    JOIN provider_enterprise pe ON pe.id = po.provider_enterprise_id
    WHERE po.provider = 'github' AND pe.provider = 'github' AND lower(pe.external_id) = lower(${enterpriseSlug})
    ORDER BY org
  `)
  return rows.map((r) => r.org)
}

interface SeatRosterPull {
  seats: Array<{ login: string; licenseOrg: string | null; lastActivityAt: string | null; createdAt: string | null }>
  pagesCapped: boolean
  shortPageBreak: boolean
  rosterIncomplete: boolean
  orgsUnavailable: number
  confirmedEmpty: boolean
  emptyUnconfirmed?: boolean
}

async function pullSeatRoster(
  client: CopilotBillSeatClient,
  credential: ResolvedCredential,
  enterpriseSlug: string,
  orgSet: string[],
): Promise<SeatRosterPull> {
  if (credential.kind !== 'github-app') {
    if (!client.listSeatsWithDiagnostics) {
      throw new Error('copilot-bill: PAT mode requires a client exposing listSeatsWithDiagnostics')
    }
    const pull = await client.listSeatsWithDiagnostics()
    return {
      seats: pull.seats.map((s) => ({
        login: s.assignee.login,
        licenseOrg: seatLicenseOrg(s),
        lastActivityAt: s.last_activity_at ?? null,
        createdAt: s.created_at ?? null,
      })),
      pagesCapped: pull.pagesCapped,
      shortPageBreak: pull.shortPageBreak,
      rosterIncomplete: pull.rosterIncomplete,
      orgsUnavailable: 0,
      confirmedEmpty: pull.reportedEmpty === true,
    }
  }

  if (!client.listOrgCopilotSeatsWithDiagnostics) {
    throw new Error('copilot-bill: App mode requires a client exposing listOrgCopilotSeatsWithDiagnostics')
  }
  const readOrgSeats = client.listOrgCopilotSeatsWithDiagnostics.bind(client)
  if (orgSet.length === 0) {
    consola.warn(
      `[copilot-bill] ${enterpriseSlug} App mode: no license orgs onboarded (provider_org) — no seats to bill`,
    )
    return { seats: [], pagesCapped: false, shortPageBreak: false, rosterIncomplete: false, orgsUnavailable: 0, confirmedEmpty: false }
  }
  const seats: SeatRosterPull['seats'] = []
  let pagesCapped = false
  let shortPageBreak = false
  let rosterIncomplete = false
  let orgsUnavailable = 0
  let allReportedEmpty = true
  let emptyUnconfirmed = false
  for (const org of orgSet) {
    try {
      const pull = await readOrgSeats(org)
      if (!pull.installed) {
        orgsUnavailable += 1
        consola.warn(`[copilot-bill] ${enterpriseSlug} App mode: App not installed on license org '${org}' — its seats carry forward`)
        continue
      }
      for (const s of pull.seats) {
        seats.push({ login: s.login, licenseOrg: org, lastActivityAt: s.lastActivityAt ?? null, createdAt: s.createdAt ?? null })
      }
      pagesCapped = pagesCapped || pull.pagesCapped
      shortPageBreak = shortPageBreak || pull.shortPageBreak
      rosterIncomplete = rosterIncomplete || pull.rosterIncomplete
      emptyUnconfirmed = emptyUnconfirmed || (pull.seats.length === 0 && pull.reportedEmpty !== true)
      allReportedEmpty = allReportedEmpty && pull.reportedEmpty === true
    } catch (err) {
      orgsUnavailable += 1
      consola.warn(`[copilot-bill] ${enterpriseSlug} App mode: seat pull failed for license org '${org}': ${describeError(err)}`)
    }
  }
  return { seats, pagesCapped, shortPageBreak, rosterIncomplete, orgsUnavailable, confirmedEmpty: seats.length === 0 && orgsUnavailable === 0 && allReportedEmpty, emptyUnconfirmed }
}

export async function runCopilotBillWriter(db: Db, opts: CopilotBillOptions): Promise<CopilotBillResult> {
  return withProviderSource(db, `copilot-seat:${opts.enterpriseSlug}`, (run) =>
    writeCopilotBill(db, opts, { rewriteUnchanged: !run.alone, deferPrune: run.contended }),
  )
}

async function writeCopilotBill(
  db: Db,
  opts: CopilotBillOptions,
  mode: { rewriteUnchanged: boolean; deferPrune: boolean },
): Promise<CopilotBillResult> {
  const result: CopilotBillResult = {
    seatsTotal: 0,
    seatsResolved: 0,
    seatsCarriedUnmapped: 0,
    flatRowsWritten: 0,
    flatRowsChanged: 0,
    overageRowsWritten: 0,
    prunedRows: 0,
    pruneDeferred: false,
    seatPagesCapped: false,
    seatRosterIncomplete: false,
    seatPageShort: false,
    seatOrgsUnavailable: 0,
  }

  const monthStart = monthStartIso(opts.now)

  const [clock] = await db.execute<{ run_started: string }>(sql`SELECT now()::timestamptz AS run_started`)
  if (!clock) throw new Error('copilot-bill: could not read DB clock for the prune marker')
  const runStarted = clock.run_started
  const assertedSeats: { teammate_id: string; source: string }[] = []

  // why(security): a github-app credential must never reach withPat; its value is the App private key.
  const client: CopilotBillSeatClient =
    opts.clientOverride ??
    (opts.credential.kind === 'github-app'
      ? GithubCopilotClient.withApp(opts.enterpriseSlug, new GithubAppAuth(opts.credential.appId!, opts.credential.value))
      : GithubCopilotClient.withPat(opts.enterpriseSlug, opts.credential.value))
  const orgSet = await enterpriseOrgSet(db, opts.enterpriseSlug)
  const [seatPull, roster] = await Promise.all([
    pullSeatRoster(client, opts.credential, opts.enterpriseSlug, orgSet),
    resolveRoster(db, opts.enterpriseSlug),
  ])
  const seats = seatPull.seats
  result.seatPagesCapped = seatPull.pagesCapped
  result.seatPageShort = seatPull.shortPageBreak
  result.seatRosterIncomplete = seatPull.rosterIncomplete
  result.seatOrgsUnavailable = seatPull.orgsUnavailable

  const govCtx = await loadGovernanceResolutionContext(db)
  const govKeyCache = createGovernanceKeyCache()

  for (const seat of seats) {
    result.seatsTotal += 1
    const login = seat.login
    const teammateId = roster.get(login.toLowerCase())
    if (!teammateId) {
      result.seatsCarriedUnmapped += 1
      continue
    }
    result.seatsResolved += 1

    const licenseOrg = seat.licenseOrg
    const orgKey = licenseOrg?.toLowerCase() ?? 'unknown'
    const governanceKey = await resolveGithubGovernanceKey(db, govKeyCache, {
      enterpriseSlug: opts.enterpriseSlug,
      licenseOrg,
    })
    const verdict = resolveGithubVerdict(govCtx, {
      providerEnterpriseId: governanceKey.providerEnterpriseId,
      enterpriseSlug: opts.enterpriseSlug,
      licenseOrg,
    })

    if (opts.flatSeatPriceUsd != null) {
      assertedSeats.push({ teammate_id: teammateId, source: `copilot-seat:${orgKey}` })
      const wrote = await upsertCopilotBillRow(db, {
        teammateId,
        date: monthStart,
        source: `copilot-seat:${orgKey}`,
        category: 'seat-license',
        costUsd: opts.flatSeatPriceUsd,
        chargebackExempt: verdict.exempt,
        governanceVerdictSource: verdict.source,
        governanceKey,
        raw: { kind: 'flat-seat', login, licenseOrg, month: monthStart, priceUsd: opts.flatSeatPriceUsd, showbackOnly: true },
        rewriteUnchanged: mode.rewriteUnchanged,
      })
      result.flatRowsWritten += 1
      if (wrote) result.flatRowsChanged += 1
    }
  }

  // why(invariant): an empty roster replaces the stored one only when GitHub itself reported zero seats (total_seats 0 on every license org); an empty page with no such statement is treated as a truncation and leaves the stored roster alone.
  const rosterComplete =
    (result.seatsTotal > 0 || seatPull.confirmedEmpty) &&
    seatPull.emptyUnconfirmed !== true &&
    !result.seatPagesCapped &&
    !result.seatRosterIncomplete &&
    result.seatOrgsUnavailable === 0
  // why(invariant): a contended source run defers the destructive roster replace exactly as it defers the bill prune; overlapping pulls must not overwrite each other's snapshot.
  if (rosterComplete && !mode.deferPrune) {
    try {
      await replaceCopilotSeatRoster(db, {
        enterpriseSlug: opts.enterpriseSlug,
        seenAt: opts.now,
        seats: seats.map((s) => ({
          login: s.login,
          licenseOrg: s.licenseOrg,
          teammateId: roster.get(s.login.toLowerCase()) ?? null,
          lastActivityAt: s.lastActivityAt,
          createdAt: s.createdAt,
        })),
      })
    } catch (err) {
      consola.warn(`[copilot-bill] ${opts.enterpriseSlug} seat roster snapshot failed: ${describeError(err)}`)
    }
  }

  const skipRatio = result.seatsTotal > 0 ? result.seatsCarriedUnmapped / result.seatsTotal : 1
  result.pruneDeferred = mode.deferPrune
  const prunePreconditionsMet =
    !mode.deferPrune &&
    result.seatsTotal > 0 &&
    skipRatio <= PRUNE_MAX_SKIP_RATIO &&
    !result.seatPagesCapped &&
    result.seatOrgsUnavailable === 0 &&
    !result.seatRosterIncomplete &&
    // why(invariant): an org whose page came back empty without GitHub confirming total_seats 0 is an unread org, not a removed one; pruning on it would delete that org's stored seat rows.
    seatPull.emptyUnconfirmed !== true
  if (prunePreconditionsMet) {
    if (orgSet.length > 0) {
      const sourceList = orgSet.map((org) => `copilot-seat:${org}`)
      await db.transaction(async (tx) => {
        // why(invariant): a removal of a row below the archive floor is logged as arrived after archive and not applied, in the same statement that reads the floor.
        const pruned = await tx.execute<{ id: string }>(sql`
          WITH f AS (
            SELECT COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS at
          ), late AS (
            INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
            SELECT DISTINCT a.source, a.date, 'github', now(), now(), 1
              FROM actual_spend a, f
             WHERE a.tool = 'copilot-cli' AND a.date = ${monthStart}::date AND a.date < f.at
               AND a.source = ANY(${sql.param(sourceList)}::text[])
               AND a.pulled_at < ${runStarted}::timestamptz
               AND NOT EXISTS (
                 SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(assertedSeats)}::jsonb) AS k(teammate_id uuid, source text)
                  WHERE k.teammate_id = a.teammate_id AND k.source = a.source
               )
            ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1
            RETURNING 1
          )
          DELETE FROM actual_spend
          USING f
          WHERE actual_spend.tool = 'copilot-cli'
            AND actual_spend.date = ${monthStart}::date
            AND actual_spend.date >= f.at
            AND actual_spend.source = ANY(${sql.param(sourceList)}::text[])
            AND actual_spend.pulled_at < ${runStarted}::timestamptz
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(assertedSeats)}::jsonb) AS k(teammate_id uuid, source text)
               WHERE k.teammate_id = actual_spend.teammate_id AND k.source = actual_spend.source
            )
          RETURNING actual_spend.id::text AS id
        `)
        if (pruned.length > 0) {
          await recordAuditEvent(tx, {
            eventType: 'actual-spend-surface-adjusted',
            actorSystem: 'worker:copilot-bill',
            subjectKind: 'provider_enterprise',
            subjectId: null,
            payload: {
              enterpriseSlug: opts.enterpriseSlug,
              monthStart,
              prunedRows: pruned.length,
              seatsTotal: result.seatsTotal,
              seatsCarriedUnmapped: result.seatsCarriedUnmapped,
              seatPagesCapped: result.seatPagesCapped,
              seatPageShort: result.seatPageShort,
              seatOrgsUnavailable: result.seatOrgsUnavailable,
            },
          })
        }
        result.prunedRows = pruned.length
      })
    }
  } else {
    consola.warn(
      `[copilot-bill] skipping seat-convergence prune for ${opts.enterpriseSlug}: ` +
        (result.seatsTotal === 0
          ? 'seatsTotal is 0 (a genuinely empty roster is indistinguishable from a truncated pull — never pruning on it)'
          : result.seatPagesCapped
            ? 'seat pull hit the pagination cap — the roster is TRUNCATED, so seats absent from it are unfetched, not removed'
            : result.seatOrgsUnavailable > 0
              ? `${result.seatOrgsUnavailable} license org(s) could not be read this run (App not installed / pull failed) — their rosters are UNKNOWN, not empty`
              : result.seatRosterIncomplete
                ? 'the seat roster came back INCOMPLETE (a page with no `seats` key, or fewer seats than the API\'s own total_seats) — the missing seats are unread, not removed'
                : seatPull.emptyUnconfirmed === true
                  ? 'a license org returned an empty page without confirming total_seats 0 — its seats are unread, not removed'
                  : `${result.seatsCarriedUnmapped}/${result.seatsTotal} seats unmapped (ratio ${skipRatio.toFixed(2)} > ${PRUNE_MAX_SKIP_RATIO}) — identity resolution looks broken`),
    )
  }

  if (monthStart === monthStartIso(new Date())) {
    for (const seatSource of new Set(assertedSeats.map((s) => s.source))) {
      await recordSourceObserved(db, 'pull', seatSource)
    }
  }

  return result
}
