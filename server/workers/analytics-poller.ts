import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { announceRemovedProviderDays } from '../usage/removed-provider-days'
import { withProviderSource } from './source-lock'
import { ANTHROPIC_REVISION_WINDOW_DAYS, pullCoversRecentWindow, recordSourceObserved } from '../usage/source-observation'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import {
  AnthropicAnalyticsClient,
  daysInclusive,
  recordEmail,
  recordDate,
  sumRecordInputTokens,
  sumRecordOutputTokens,
  sumRecordCostUsd,
  type UsageRecord,
} from '../anthropic/client'
import {
  AnthropicEnterpriseClient,
  centsStringToUsd,
  type EnterpriseUsageRow,
  type EnterpriseCostRow,
} from '../anthropic/enterprise-client'
import { AnthropicHttpError } from '../anthropic/keyed-fetch'
import { withoutParams } from '../utils/redact-probe-error'
import { readSecret } from '../reconciliation/credentials'
import { enqueueOwedBill } from '../reconciliation/placement-store'
import {
  teammateDimensionSnapshotSql,
  DIMENSION_SOURCE_INGEST_SNAPSHOT,
} from '../reconciliation/dimension-snapshot'
import {
  resolveAnthropicGovernanceKey,
  createGovernanceKeyCache,
  type GovernanceKeyRef,
} from '../reconciliation/governance-keys'
import {
  loadGovernanceResolutionContext,
  resolveAnthropicVerdict,
  type Verdict,
} from '../governance/verdict'
import { recordAuditEvent } from '../db/audit'
import {
  mapProductToTool,
  isKnownProduct,
  CLAUDE_CODE_TOOL,
  CLAUDE_FAMILY_TOOLS,
} from '../../shared/usage/surface'

interface OwedAgg {
  email: string
  date: string
  tool: string
  inputTokens: number
  outputTokens: number
  costUsd: number
}
function accumulateOwed(m: Map<string, OwedAgg>, email: string, date: string, tool: string, inT: number, outT: number, cost: number): void {
  const e = email.toLowerCase()
  const key = `${e}:${date}:${tool}`
  const a = m.get(key) ?? { email: e, date, tool, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  a.inputTokens += inT
  a.outputTokens += outT
  if (Number.isFinite(cost)) a.costUsd += cost
  m.set(key, a)
}
async function flushOwed(
  db: PostgresJsDatabase<typeof schema>,
  m: Map<string, OwedAgg>,
  args: { source: string; governanceKey: GovernanceKeyRef },
): Promise<void> {
  for (const a of m.values()) {
    await enqueueOwedBill(db, {
      provider: 'anthropic',
      actualSource: args.source,
      email: a.email,
      tool: a.tool,
      date: a.date,
      costUsd: a.costUsd,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      providerOrgId: args.governanceKey.providerOrgId,
      providerEnterpriseId: args.governanceKey.providerEnterpriseId,
    })
  }
}

export interface PollResult {
  daysPulled: number
  recordsTotal: number
  recordsUpserted: number
  recordsChanged: number
  recordsSkippedUnknownUser: number
  rowsByTool?: Record<string, number>
  unknownProducts?: Record<string, number>
  staleRowsDeleted?: number
  pruneDeferred?: boolean
  peakRowsPerDayReport?: number
}

export interface PollOptions {
  startingAt: string
  endingAt: string
  externalOrgId?: string
}

export const SOURCE_PREFIX = 'anthropic-analytics-api'
export function sourceForOrg(externalOrgId?: string): string {
  return externalOrgId ? `${SOURCE_PREFIX}:${externalOrgId}` : SOURCE_PREFIX
}

export interface ActualSpendAgg {
  teammateId: string
  date: string
  tool: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  rawPayload: unknown
}

export async function upsertActualSpend(
  db: PostgresJsDatabase<typeof schema>,
  agg: ActualSpendAgg,
  source: string,
  governance: { key: GovernanceKeyRef; verdict: Verdict },
  opts: { rewriteUnchanged?: boolean } = {},
): Promise<boolean> {
  return (await upsertActualSpendBatch(db, [agg], source, governance, opts)) > 0
}

const UPSERT_BATCH_ROWS = 1_000

// why(perf): one statement per pulled day, not per (person, day, tool): the per-row loop ran ~10,600 statements a 15-minute tick on a few hundred people and grows linearly with headcount.
// why(invariant): callers pass one pulled day per call, so each statement's triggers mark one billed_unit_dirty month and two concurrent pulls cannot take those month locks in opposite orders.
export async function upsertActualSpendBatch(
  db: PostgresJsDatabase<typeof schema>,
  aggs: readonly ActualSpendAgg[],
  source: string,
  governance: { key: GovernanceKeyRef; verdict: Verdict },
  opts: { rewriteUnchanged?: boolean } = {},
): Promise<number> {
  // why(invariant): one row order, in JS for the chunks and in SQL for each statement, so concurrent pulls of overlapping keys take their row locks in the same order.
  const key = (a: ActualSpendAgg): string => `${a.teammateId}|${a.date}|${a.tool}`
  const sorted = [...aggs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  const dims = teammateDimensionSnapshotSql(sql`v.teammate_id`)
  let changed = 0
  // why(invariant): each statement logs its own late days against the floor it read, and a day an earlier statement of this call logged as late adds no pass, so "seen N times" stays one per pull.
  const countedDays: string[] = []
  for (let i = 0; i < sorted.length; i += UPSERT_BATCH_ROWS) {
    const chunk = sorted.slice(i, i + UPSERT_BATCH_ROWS)
    const chunkDays = [...new Set(chunk.map((a) => a.date))].sort()
    // why(invariant): numbers and the payload travel as text and are cast in SQL exactly as the single-row statement cast them, so the IS DISTINCT FROM guard compares the same values.
    const rows = JSON.stringify(
      chunk.map((a) => ({
        teammate_id: a.teammateId,
        date: a.date,
        tool: a.tool,
        input_tokens: String(a.inputTokens),
        output_tokens: String(a.outputTokens),
        cost_usd: a.costUsd.toFixed(6),
        raw_payload: JSON.stringify(a.rawPayload),
      })),
    )
    // why(invariant): a day below the archive floor is logged as arrived after archive and not written, in the same statement that reads the floor, so a provider correction cannot change a figure the retirement proved equal.
    const result = await db.execute<{ kind: 'written' | 'late'; value: string }>(
      sql`
        WITH f AS (
          SELECT COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS at
        ), v AS (
          SELECT r.teammate_id::uuid AS teammate_id, r.date::date AS date, r.tool,
                 r.input_tokens::bigint AS input_tokens, r.output_tokens::bigint AS output_tokens,
                 r.cost_usd::numeric AS cost_usd, r.raw_payload::jsonb AS raw_payload
            FROM jsonb_to_recordset(${rows}::jsonb) AS r(
                 teammate_id text, date text, tool text, input_tokens text, output_tokens text,
                 cost_usd text, raw_payload text)
        ), late AS (
          INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
          SELECT DISTINCT ${source}, d.day::date, 'anthropic', now(), now(), 1
            FROM jsonb_array_elements_text(${JSON.stringify(chunkDays)}::jsonb) AS d(day), f
           WHERE d.day::date < f.at
           ORDER BY 2
          ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(),
            passes = provider_usage_late_arrival.passes
                   + CASE WHEN EXCLUDED.date::text = ANY(${sql.param(countedDays)}::text[]) THEN 0 ELSE 1 END
          RETURNING date::text AS date
        ), written AS (
        INSERT INTO actual_spend
          (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, raw_payload,
           region_id, org_unit_id, cost_owning_unit_id, dimension_source,
           provider_org_id, provider_enterprise_id, governance_key_status,
           chargeback_exempt, governance_verdict_source)
        SELECT
           v.teammate_id, v.date, v.tool, v.input_tokens, v.output_tokens, v.cost_usd, ${source}, v.raw_payload,
           ${dims.regionId}, ${dims.orgUnitId}, ${dims.costOwningUnitId}, ${DIMENSION_SOURCE_INGEST_SNAPSHOT},
           ${governance.key.providerOrgId}::uuid, ${governance.key.providerEnterpriseId}::uuid,
           ${governance.key.providerOrgId ? 'resolved' : 'unresolved'},
           ${governance.verdict.exempt}::boolean, ${governance.verdict.source}
          FROM v, f WHERE v.date >= f.at
         ORDER BY v.teammate_id, v.date, v.tool
        ON CONFLICT (teammate_id, date, tool, source)
        DO UPDATE SET
          input_tokens = EXCLUDED.input_tokens,
          output_tokens = EXCLUDED.output_tokens,
          cost_usd = EXCLUDED.cost_usd,
          raw_payload = EXCLUDED.raw_payload,
          pulled_at = NOW(),
          provider_org_id = EXCLUDED.provider_org_id,
          provider_enterprise_id = EXCLUDED.provider_enterprise_id,
          governance_key_status = EXCLUDED.governance_key_status,
          chargeback_exempt = EXCLUDED.chargeback_exempt,
          governance_verdict_source = EXCLUDED.governance_verdict_source
        WHERE ${opts.rewriteUnchanged === true}::boolean
           OR (actual_spend.input_tokens, actual_spend.output_tokens, actual_spend.cost_usd,
               actual_spend.raw_payload,
               actual_spend.provider_org_id, actual_spend.provider_enterprise_id,
               actual_spend.governance_key_status, actual_spend.chargeback_exempt,
               actual_spend.governance_verdict_source)
          IS DISTINCT FROM
              (EXCLUDED.input_tokens, EXCLUDED.output_tokens, EXCLUDED.cost_usd,
               EXCLUDED.raw_payload,
               EXCLUDED.provider_org_id, EXCLUDED.provider_enterprise_id,
               EXCLUDED.governance_key_status, EXCLUDED.chargeback_exempt,
               EXCLUDED.governance_verdict_source)
        RETURNING id::text AS id
        )
        SELECT 'written' AS kind, id AS value FROM written
        UNION ALL
        SELECT 'late' AS kind, date AS value FROM late
      `,
    )
    for (const r of result) {
      if (r.kind === 'written') changed += 1
      else countedDays.push(r.value)
    }
  }
  return changed
}

export async function resolveTeammateId(
  db: PostgresJsDatabase<typeof schema>,
  cache: Map<string, string | null>,
  email: string,
): Promise<string | null> {
  const key = email.toLowerCase()
  let tmId = cache.get(key)
  if (tmId === undefined) {
    const [tm] = await db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM teammate
           WHERE lower(email) = lower(${email}) AND NOT provisional
           ORDER BY id LIMIT 1`,
    )
    tmId = tm?.id ?? null
    cache.set(key, tmId)
  }
  return tmId
}

const FAILED_DAYS_IN_A_ROW_STOP = 3
const WHOLE_RUN_REFUSALS = new Set([401, 403, 429])

// why(invariant): one bad day is passed over so the other days still arrive, and the pull still ends as failed, naming it; several in a row are the provider not answering, and a refused key or a spent rate limit is about every day, so the first one ends it. The newest day comes first, so old days that keep failing never hold back today's.
async function eachDay(days: string[], pull: (day: string) => Promise<void>): Promise<string | null> {
  let failed = 0
  let inARow = 0
  let first: string | null = null
  let notAsked = 0
  let stop: string | null = null
  for (const [i, day] of [...days].reverse().entries()) {
    try {
      await pull(day)
      inARow = 0
    } catch (err) {
      failed += 1
      first ??= `${day}: ${withoutParams(err instanceof Error ? err.message : String(err))}`
      if (err instanceof AnthropicHttpError && WHOLE_RUN_REFUSALS.has(err.status)) stop = `HTTP ${err.status}`
      else if (++inARow >= FAILED_DAYS_IN_A_ROW_STOP) stop = `${FAILED_DAYS_IN_A_ROW_STOP} in a row`
      if (stop) {
        notAsked = days.length - i - 1
        break
      }
    }
  }
  if (first === null) return null
  const rest = notAsked > 0 ? `, and ${notAsked} were not asked for after ${stop}` : ''
  return `${failed} of ${days.length} days could not be read${rest}; the newest is ${first}`
}

export async function runAnalyticsPoll(
  db: PostgresJsDatabase<typeof schema>,
  client: AnthropicAnalyticsClient,
  opts: PollOptions,
): Promise<PollResult> {
  const source = sourceForOrg(opts.externalOrgId)
  let daysPulled = 0
  let total = 0
  let upserted = 0
  let changed = 0
  let skipped = 0
  const governanceKey = await resolveAnthropicGovernanceKey(db, createGovernanceKeyCache(), opts.externalOrgId)
  const governanceCtx = await loadGovernanceResolutionContext(db)
  const verdict = resolveAnthropicVerdict(governanceCtx, { providerOrgId: governanceKey.providerOrgId })

  interface DayAgg extends ActualSpendAgg {
    recs: UsageRecord[]
  }
  const teammateCache = new Map<string, string | null>()
  const owed = new Map<string, OwedAgg>()

  const failedDays = await eachDay(daysInclusive(opts.startingAt, opts.endingAt), async (day) => {
    const report = await client.getClaudeCodeUsage({ startingAt: day })
    daysPulled += 1
    // why(invariant): a day's amounts for people without an account count only once the whole day is in; part of a day would be saved as its bill.
    const dayOwed = new Map<string, OwedAgg>()
    const aggs = new Map<string, DayAgg>()
    for (const rec of report.data) {
      total += 1
      const email = recordEmail(rec)
      if (!email) {
        skipped += 1
        continue
      }
      const tmId = await resolveTeammateId(db, teammateCache, email)
      if (!tmId) {
        skipped += 1
        accumulateOwed(dayOwed, email, recordDate(rec), CLAUDE_CODE_TOOL, sumRecordInputTokens(rec), sumRecordOutputTokens(rec), sumRecordCostUsd(rec))
        continue
      }
      const recDate = recordDate(rec)
      const key = `${tmId}:${recDate}`
      const agg = aggs.get(key) ?? {
        teammateId: tmId,
        date: recDate,
        tool: CLAUDE_CODE_TOOL,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        rawPayload: null,
        recs: [],
      }
      agg.inputTokens += sumRecordInputTokens(rec)
      agg.outputTokens += sumRecordOutputTokens(rec)
      const cost = sumRecordCostUsd(rec)
      if (Number.isFinite(cost)) {
        agg.costUsd += cost
      } else {
        consola.warn(`[analytics-poll] non-numeric estimated_cost skipped for ${agg.date}`)
      }
      agg.recs.push(rec)
      aggs.set(key, agg)
    }
    for (const agg of aggs.values()) {
      agg.rawPayload = agg.recs.length === 1 ? agg.recs[0] : agg.recs
      upserted += 1
    }
    changed += await upsertActualSpendBatch(db, [...aggs.values()], source, { key: governanceKey, verdict })
    for (const a of dayOwed.values()) accumulateOwed(owed, a.email, a.date, a.tool, a.inputTokens, a.outputTokens, a.costUsd)
  })

  await flushOwed(db, owed, { source, governanceKey })
  if (failedDays) throw new Error(failedDays)
  if (pullCoversRecentWindow(opts, ANTHROPIC_REVISION_WINDOW_DAYS)) await recordSourceObserved(db, 'pull', source)
  return {
    daysPulled,
    recordsTotal: total,
    recordsUpserted: upserted,
    recordsChanged: changed,
    recordsSkippedUnknownUser: skipped,
  }
}

export async function runEnterpriseAnalyticsPoll(
  db: PostgresJsDatabase<typeof schema>,
  client: AnthropicEnterpriseClient,
  opts: PollOptions,
): Promise<PollResult> {
  return withProviderSource(db, sourceForOrg(opts.externalOrgId), (run) =>
    pullEnterpriseAnalytics(db, client, opts, { rewriteUnchanged: !run.alone, deferPrune: run.contended }),
  )
}

async function pullEnterpriseAnalytics(
  db: PostgresJsDatabase<typeof schema>,
  client: AnthropicEnterpriseClient,
  opts: PollOptions,
  mode: { rewriteUnchanged: boolean; deferPrune: boolean },
): Promise<PollResult> {
  const source = sourceForOrg(opts.externalOrgId)
  let daysPulled = 0
  let peakRowsPerDayReport = 0
  let identityEligible = 0
  let total = 0
  let upserted = 0
  let skipped = 0
  const rowsByTool: Record<string, number> = {}
  let changed = 0
  const unknownProducts: Record<string, number> = {}
  const noteUnknownProduct = (product: string | null | undefined): void => {
    const key = product ?? '(null)'
    unknownProducts[key] = (unknownProducts[key] ?? 0) + 1
  }

  const governanceKey = await resolveAnthropicGovernanceKey(db, createGovernanceKeyCache(), opts.externalOrgId)
  const governanceCtx = await loadGovernanceResolutionContext(db)
  const verdict = resolveAnthropicVerdict(governanceCtx, { providerOrgId: governanceKey.providerOrgId })

  const teammateCache = new Map<string, string | null>()
  const owed = new Map<string, OwedAgg>()

  const [clock] = await db.execute<{ run_started: string }>(sql`SELECT now()::timestamptz AS run_started`)
  if (!clock) throw new Error('enterprise-analytics-poll: could not read DB clock for the prune marker')
  const runStarted = clock.run_started
  const staleRowIds: string[] = []
  const claudeFamilyList = sql.join(
    CLAUDE_FAMILY_TOOLS.map((t) => sql`${t}`),
    sql.raw(', '),
  )

  interface EntDayAgg extends ActualSpendAgg {
    usageRows: EnterpriseUsageRow[]
    costRows: EnterpriseCostRow[]
  }

  const failedDays = await eachDay(daysInclusive(opts.startingAt, opts.endingAt), async (day) => {
    daysPulled += 1
    const dayOwed = new Map<string, OwedAgg>()
    const startingAt = `${day}T00:00:00Z`
    const next = new Date(`${day}T00:00:00.000Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    const endingAt = next.toISOString().replace(/\.\d{3}Z$/, 'Z')

    // why(provider): send cost_type only on the cost report; UsageRow has no such field and it would fragment usage rows.
    // why(provider): context_window rides both reports because they sit at different grains.
    const usageGroupBy = ['product', 'model', 'context_window']
    const costGroupBy = ['product', 'model', 'cost_type', 'context_window']
    // why(provider): pull usage and cost serially; the Enterprise API caps 60 RPM org-wide, shared with reconciliation-sync.
    const usage = await client.getUserUsageReport({ startingAt, endingAt, groupBy: usageGroupBy })
    const cost = await client.getUserCostReport({ startingAt, endingAt, groupBy: costGroupBy })
    peakRowsPerDayReport = Math.max(peakRowsPerDayReport, usage.data.length, cost.data.length)

    const aggs = new Map<string, EntDayAgg>()
    const getAgg = (teammateId: string, tool: string): EntDayAgg => {
      const key = `${teammateId}:${day}:${tool}`
      let agg = aggs.get(key)
      if (!agg) {
        agg = {
          teammateId,
          date: day,
          tool,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          rawPayload: null,
          usageRows: [],
          costRows: [],
        }
        aggs.set(key, agg)
      }
      return agg
    }

    const rowTool = (product: string | null | undefined): string => {
      if (!isKnownProduct(product)) noteUnknownProduct(product)
      return mapProductToTool(product)
    }

    const actorEmail = (actor: { email?: string | null; deleted?: boolean }): string | null =>
      actor.email && !actor.deleted ? actor.email : null

    for (const row of usage.data) {
      total += 1
      identityEligible += 1
      const tool = rowTool(row.product)
      const email = actorEmail(row.actor)
      const teammateId = email ? await resolveTeammateId(db, teammateCache, email) : null
      if (!teammateId) {
        skipped += 1
        if (email) accumulateOwed(dayOwed, email, day, tool, row.uncached_input_tokens, row.output_tokens, 0)
        continue
      }
      const agg = getAgg(teammateId, tool)
      agg.inputTokens += row.uncached_input_tokens
      agg.outputTokens += row.output_tokens
      agg.usageRows.push(row)
    }

    for (const row of cost.data) {
      total += 1
      if (row.cost_type === 'web_search' || row.cost_type === 'code_execution') {
        continue
      }
      identityEligible += 1
      const tool = rowTool(row.product)
      const usd = centsStringToUsd(row.amount)
      const email = actorEmail(row.actor)
      const teammateId = email ? await resolveTeammateId(db, teammateCache, email) : null
      if (!teammateId) {
        skipped += 1
        if (email) accumulateOwed(dayOwed, email, day, tool, 0, 0, Number.isFinite(usd) ? usd : 0)
        continue
      }
      if (!Number.isFinite(usd)) {
        consola.warn(`[enterprise-analytics-poll] non-numeric cost amount skipped for ${day}`)
        continue
      }
      const agg = getAgg(teammateId, tool)
      agg.costUsd += usd
      agg.costRows.push(row)
    }

    for (const agg of aggs.values()) {
      agg.rawPayload = { day, usage: agg.usageRows, cost: agg.costRows }
      upserted += 1
      rowsByTool[agg.tool] = (rowsByTool[agg.tool] ?? 0) + 1
    }
    changed += await upsertActualSpendBatch(db, [...aggs.values()], source, { key: governanceKey, verdict }, mode)

    const asserted = JSON.stringify([...aggs.values()].map((a) => ({ teammate_id: a.teammateId, tool: a.tool })))
    const stale = await db.execute<{ id: string }>(sql`
      SELECT a.id::text AS id FROM actual_spend a
       WHERE a.source = ${source}
         AND a.date = ${day}::date
         AND a.tool IN (${claudeFamilyList})
         AND a.pulled_at < ${runStarted}::timestamptz
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_to_recordset(${asserted}::jsonb) AS k(teammate_id uuid, tool text)
            WHERE k.teammate_id = a.teammate_id AND k.tool = a.tool
         )`)
    for (const row of stale) staleRowIds.push(row.id)
    for (const a of dayOwed.values()) accumulateOwed(owed, a.email, a.date, a.tool, a.inputTokens, a.outputTokens, a.costUsd)
  })

  const PRUNE_MAX_SKIP_RATIO = 0.5
  let staleRowsDeleted = 0
  const skipRatio = identityEligible > 0 ? skipped / identityEligible : 0
  if (mode.deferPrune) {
    consola.info(`[enterprise-analytics-poll] ${source}: another pull holds the source; the stale-row prune waits for it`)
  } else if (skipRatio <= PRUNE_MAX_SKIP_RATIO) {
    if (staleRowIds.length > 0) {
      staleRowsDeleted = await db.transaction(async (tx) => {
        const removed: { teammateId: string; date: string; tool: string }[] = []
        for (let i = 0; i < staleRowIds.length; i += 5_000) {
          const ids = sql.param(staleRowIds.slice(i, i + 5_000))
          // why(invariant): a removal of a row below the archive floor is logged as arrived after archive and not applied, in the same statement that reads the floor.
          const deleted = await tx.execute<{ teammate_id: string; date: string; tool: string }>(sql`
            WITH f AS (
              SELECT COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS at
            ), late AS (
              INSERT INTO provider_usage_late_arrival (source, date, provider, first_seen_at, last_seen_at, passes)
              SELECT DISTINCT ${source}, a.date, 'anthropic', now(), now(), 1
                FROM actual_spend a, f
               WHERE a.id = ANY(${ids}::uuid[]) AND a.pulled_at < ${runStarted}::timestamptz AND a.date < f.at
              ON CONFLICT (source, date) DO UPDATE SET last_seen_at = now(), passes = provider_usage_late_arrival.passes + 1
              RETURNING 1
            )
            DELETE FROM actual_spend a
             USING f
             WHERE a.id = ANY(${ids}::uuid[])
               AND a.pulled_at < ${runStarted}::timestamptz
               AND a.date >= f.at
            RETURNING a.teammate_id::text AS teammate_id, a.date::text AS date, a.tool`)
          for (const row of deleted) removed.push({ teammateId: row.teammate_id, date: row.date, tool: row.tool })
        }
        await announceRemovedProviderDays(tx, removed)
        return removed.length
      })
    }
  } else {
    consola.warn(
      `[enterprise-analytics-poll] skipping stale-row prune: ${skipped}/${identityEligible} identity-eligible API rows failed to bind a teammate (ratio ${skipRatio.toFixed(2)} > ${PRUNE_MAX_SKIP_RATIO}) — identity resolution looks broken`,
    )
  }

  await flushOwed(db, owed, { source, governanceKey })

  if (staleRowsDeleted > 0 || Object.keys(unknownProducts).length > 0) {
    if (Object.keys(unknownProducts).length > 0) {
      consola.warn('[enterprise-analytics-poll] unmapped product values landed in claude-other', unknownProducts)
    }
    await recordAuditEvent(db, {
      eventType: 'actual-spend-surface-adjusted',
      actorSystem: 'worker:analytics-poll',
      subjectKind: 'provider_org',
      subjectId: null,
      payload: {
        window: { startingAt: opts.startingAt, endingAt: opts.endingAt },
        source,
        externalOrgId: opts.externalOrgId ?? null,
        staleRowsDeleted,
        unknownProducts,
        rowsByTool,
        peakRowsPerDayReport,
      },
    })
  }

  if (failedDays) throw new Error(failedDays)
  if (pullCoversRecentWindow(opts, ANTHROPIC_REVISION_WINDOW_DAYS)) await recordSourceObserved(db, 'pull', source)

  return {
    daysPulled,
    recordsTotal: total,
    peakRowsPerDayReport,
    recordsUpserted: upserted,
    recordsChanged: changed,
    recordsSkippedUnknownUser: skipped,
    rowsByTool,
    unknownProducts,
    staleRowsDeleted,
    pruneDeferred: mode.deferPrune,
  }
}

export interface MultiOrgPollResult {
  orgsConsidered: number
  orgsPolled: number
  orgsSkippedNoCredential: number
  perOrg: Array<{ externalOrgId: string; polled: boolean; reason?: string; result?: PollResult }>
}

export function resolveOrgApiKey(credentialSecretName: string | null | undefined): string | null {
  return readSecret('anthropic', credentialSecretName)
}

export async function runAnalyticsPollReconciledOrgs(
  db: PostgresJsDatabase<typeof schema>,
  opts: PollOptions,
  scope: { onlyExternalOrgId?: string } = {},
): Promise<MultiOrgPollResult> {
  const orgFilter = scope.onlyExternalOrgId ? sql` AND external_org_id = ${scope.onlyExternalOrgId}` : sql``
  const orgs = await db.execute<{
    external_org_id: string
    credential_secret_name: string | null
    api_kind: string | null
  }>(
    sql`
      SELECT external_org_id, credential_secret_name, api_kind
      FROM provider_org
      WHERE provider = 'anthropic' AND reconciliation_mode = 'reconciled'${orgFilter}
      ORDER BY external_org_id
    `,
  )

  const result: MultiOrgPollResult = {
    orgsConsidered: orgs.length,
    orgsPolled: 0,
    orgsSkippedNoCredential: 0,
    perOrg: [],
  }
  if (orgs.length === 0) return result

  const endpoint = process.env.NUXT_ANTHROPIC_API_ENDPOINT
  for (const org of orgs) {
    const apiKey = resolveOrgApiKey(org.credential_secret_name)
    if (!apiKey || !endpoint) {
      result.orgsSkippedNoCredential += 1
      result.perOrg.push({
        externalOrgId: org.external_org_id,
        polled: false,
        reason: !endpoint
          ? 'NUXT_ANTHROPIC_API_ENDPOINT unset'
          : 'no api key for credential_secret_name',
      })
      continue
    }
    try {
      let r: PollResult
      if (org.api_kind === 'enterprise-analytics') {
        const client = new AnthropicEnterpriseClient(endpoint, apiKey)
        r = await runEnterpriseAnalyticsPoll(db, client, { ...opts, externalOrgId: org.external_org_id })
      } else {
        const client = new AnthropicAnalyticsClient(endpoint, apiKey)
        r = await runAnalyticsPoll(db, client, { ...opts, externalOrgId: org.external_org_id })
      }
      result.orgsPolled += 1
      result.perOrg.push({ externalOrgId: org.external_org_id, polled: true, result: r })
    } catch (err) {
      result.perOrg.push({
        externalOrgId: org.external_org_id,
        polled: false,
        reason: `poll failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
  return result
}
