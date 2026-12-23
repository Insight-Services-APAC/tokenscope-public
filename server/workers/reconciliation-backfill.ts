import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { runReconcileEngine } from '../reconciliation/engine'
import { ADAPTER_FACTORIES } from '../reconciliation/adapters/registry'
import { resolveOrgCredential, resolveEnterpriseCredential, type ResolvedCredential } from '../reconciliation/credentials'
import {
  GOV_RECONCILIATION_EPSILON_USD,
  GOV_RECONCILIATION_LAG_BUFFER_HOURS,
  resolveGovernanceSettings,
} from '../utils/governance-settings'
import { reconcileUnaccountedUsage } from '../usage/unaccounted-reconciliation'
import { detectOverEmission } from '../usage/over-emission-detection'
import { runProviderTransform } from './provider-transform'
import { sourceForGithubEnterprise } from './provider-transform-github'
import { runCopilotPoolBill, type BillingReportClient } from './copilot-pool-bill'

type Db = PostgresJsDatabase<typeof schema>

// why(perf): the run-worker gateway times out near 120s, so each invocation pulls in budgeted slices
export const BACKFILL_CHUNK_DAYS = 1
export const BACKFILL_BUDGET_MS = 30_000

export interface ReconcileBackfillResult {
  claimed: number
  requestId: string | null
  status: 'succeeded' | 'failed' | 'running' | null
  rowsWritten: number
  unasserted?: number
  monthsRecomputed?: string[]
}

interface ClaimedRequest extends Record<string, unknown> {
  id: string
  provider: 'anthropic' | 'github'
  external_ref: string
  start_date: string
  end_date: string
  cursor_date: string
}

function monthStartOf(day: string): string {
  return `${day.slice(0, 7)}-01`
}

async function finishGithubBackfill(
  db: Db,
  req: { id: string; external_ref: string; start_date: string; end_date: string },
  changedMonths: string[],
  now: Date,
  billingClient: BillingReportClient | undefined,
): Promise<{ monthsRecomputed: string[] }> {
  const [ent] = [
    ...(await db.execute<{ id: string; pooled: boolean }>(sql`
      SELECT id::text AS id, reconciliation_mode = 'reconciled' AS pooled FROM provider_enterprise
       WHERE provider = 'github' AND lower(external_id) = lower(${req.external_ref})`)),
  ]
  // why(invariant): only a reconciled enterprise has a pooled bill to split; any other has no overage split to recompute.
  if (!ent?.pooled) return { monthsRecomputed: [] }
  // why(invariant): an earlier request of this enterprise whose recompute failed still owes its months, so they are carried until one succeeds.
  const owed = [
    ...(await db.execute<{ m: string }>(sql`
      SELECT DISTINCT m::text AS m
        FROM reconciliation_backfill_request r, unnest(r.changed_months) AS m
       WHERE r.provider = 'github' AND lower(r.external_ref) = lower(${req.external_ref})
         AND r.status = 'failed' AND r.id <> ${req.id}::uuid`)),
  ].map((r) => r.m)
  const months = [...new Set([...changedMonths, ...owed])].sort()
  if (months.length === 0) return { monthsRecomputed: [] }
  const [floor] = [
    ...(await db.execute<{ through: string | null }>(sql`
      SELECT archived_through::text AS through FROM provider_usage_archive_state WHERE id = 'singleton'`)),
  ]
  // why(invariant): recording a month is a snapshot, not a lock, so a recorded month is recomputed like any other; the pool worker refuses a month that starts below the archive floor as a late arrival.
  const recomputable = months.filter((m) => !floor?.through || m >= floor.through)
  const pool = await runCopilotPoolBill(db, { now, enterpriseId: ent.id, explicitMonths: months, clientOverride: billingClient })
  if (pool.enterprisesConsidered !== 1 || pool.enterprisesErrored > 0 || pool.overageAllocationsComputed < recomputable.length) {
    throw new Error(`the Copilot overage split could not be recomputed for ${months.join(', ')}; request the backfill again`)
  }
  await db.execute(sql`
    UPDATE reconciliation_backfill_request SET changed_months = '{}'
     WHERE provider = 'github' AND lower(external_ref) = lower(${req.external_ref})
       AND (status = 'failed' OR id = ${req.id}::uuid) AND changed_months <> '{}'`)
  return { monthsRecomputed: recomputable }
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function daysOf(from: string, to: string): string[] {
  const out: string[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d)
  return out
}

function dayRuns(days: readonly string[]): string {
  const runs: { from: string; to: string }[] = []
  for (const d of days) {
    const last = runs.at(-1)
    if (last && addDays(last.to, 1) === d) last.to = d
    else runs.push({ from: d, to: d })
  }
  return runs.map((r) => (r.from === r.to ? r.from : `${r.from} to ${r.to}`)).join(', ')
}

// why(invariant): a day can fail for one person and be read whole for the others, so the message says only that the usage left out is unchanged, not the day.
export function incompleteDaysMessage(days: readonly string[], unasserted: number): string {
  const which = days.length === 0 ? `${unasserted} login-day(s) whole` : `${days.length === 1 ? '1 day' : `${days.length} days`} whole: ${dayRuns(days)}`
  return `GitHub did not return ${which}. The usage it left out is unchanged in TokenScope; request the backfill again`
}

export async function runReconciliationBackfill(
  db: Db,
  opts?: { now?: Date; runId?: string | null; budgetMs?: number; billingClient?: BillingReportClient },
): Promise<ReconcileBackfillResult> {
  const now = opts?.now ?? new Date()
  const runId = opts?.runId ?? null
  const budgetMs = opts?.budgetMs ?? BACKFILL_BUDGET_MS

  const claimedRows = await db.execute<ClaimedRequest>(sql`
    UPDATE reconciliation_backfill_request
    SET status = 'running', claimed_at = now(), started_at = COALESCE(started_at, now()),
        cursor_date = COALESCE(cursor_date, start_date), run_id = ${runId}, error = NULL
    WHERE id = (
      SELECT id FROM reconciliation_backfill_request
      WHERE status IN ('pending', 'running')
      ORDER BY (status = 'running') DESC, requested_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING id::text AS id, provider, external_ref,
              start_date::text AS start_date, end_date::text AS end_date, cursor_date::text AS cursor_date
  `)
  const req = claimedRows[0]
  if (!req) return { claimed: 0, requestId: null, status: null, rowsWritten: 0 }

  try {
    const dials = await resolveGovernanceSettings(db, [GOV_RECONCILIATION_EPSILON_USD, GOV_RECONCILIATION_LAG_BUFFER_HOURS])
    const epsilonUsd = dials[GOV_RECONCILIATION_EPSILON_USD]
    const lagBufferHours = dials[GOV_RECONCILIATION_LAG_BUFFER_HOURS]

    let credential: ResolvedCredential | null
    let adapter: ReturnType<NonNullable<typeof ADAPTER_FACTORIES.github>>
    if (req.provider === 'anthropic') {
      const factory = ADAPTER_FACTORIES.anthropic
      if (!factory) throw new Error('no anthropic adapter registered')
      credential = await resolveOrgCredential(db, { provider: 'anthropic', externalOrgId: req.external_ref })
      if (!credential) throw new Error(`no resolvable credential for anthropic org '${req.external_ref}'`)
      adapter = factory(db, { externalRef: req.external_ref, credential, apiKind: credential.apiKind ?? null })
    } else {
      const factory = ADAPTER_FACTORIES.github
      if (!factory) throw new Error('no github adapter registered')
      credential = await resolveEnterpriseCredential(db, { provider: 'github', externalId: req.external_ref })
      if (!credential) throw new Error(`no resolvable credential for github enterprise '${req.external_ref}'`)
      adapter = factory(db, { externalRef: req.external_ref, credential })
    }

    let cursor = req.cursor_date
    let rowsThisRun = 0
    const deadline = now.getTime() + budgetMs
    while (cursor <= req.end_date) {
      const chunkEnd = addDays(cursor, BACKFILL_CHUNK_DAYS - 1)
      const sliceEnd = chunkEnd < req.end_date ? chunkEnd : req.end_date
      const slice = { startDate: cursor, endDate: sliceEnd, now }
      const pulled = adapter.pullWithAssertions
        ? await adapter.pullWithAssertions(slice)
        : { lines: await adapter.pull(slice), assertions: undefined }
      const r = await runReconcileEngine(db, pulled.lines, {
        now,
        runId,
        epsilonUsd,
        lagBufferHours,
        assertions: pulled.assertions,
      })
      rowsThisRun += r.recordsWritten
      // why(invariant): the count is for the slice, so a slice is one day (BACKFILL_CHUNK_DAYS) for its days to be named.
      const missed = r.unasserted > 0 ? daysOf(cursor, sliceEnd) : []
      cursor = addDays(sliceEnd, 1)
      const months = [...new Set(r.changedDays.map(monthStartOf))]
      // why(invariant): a backfill runs in slices across worker runs, so what each slice learns is kept on the request until it finishes.
      await db.execute(sql`
        UPDATE reconciliation_backfill_request
        SET cursor_date = ${cursor}::date, rows_written = rows_written + ${r.recordsWritten}, claimed_at = now(),
            unasserted = unasserted + ${r.unasserted},
            incomplete_days = ARRAY(SELECT DISTINCT d FROM unnest(incomplete_days || ${sql.param(missed)}::text[]::date[]) AS d ORDER BY d),
            changed_months = ARRAY(SELECT DISTINCT m FROM unnest(changed_months || ${sql.param(months)}::text[]::date[]) AS m ORDER BY m)
        WHERE id = ${req.id}::uuid`)
      if (Date.now() >= deadline) break
    }

    if (cursor > req.end_date) {
      const window = { startDate: req.start_date, endDate: req.end_date }
      // why(invariant): the facts come first, since a residual's gap reason is read from them; the window reaches past the scheduled transform's 30 days, and a day it emptied has its facts pruned.
      if (req.provider === 'github') {
        await runProviderTransform(db, {
          startingAt: req.start_date,
          endingAt: req.end_date,
          source: sourceForGithubEnterprise(req.external_ref),
        })
      }
      await reconcileUnaccountedUsage(db, window)
      await detectOverEmission(db, { ...window, dispatchPersonalPrompts: false })
      const [kept] = [
        ...(await db.execute<{ unasserted: number; changed_months: string[]; incomplete_days: string[] }>(sql`
          SELECT unasserted, changed_months::text[] AS changed_months, incomplete_days::text[] AS incomplete_days
            FROM reconciliation_backfill_request WHERE id = ${req.id}::uuid`)),
      ]
      const unasserted = Number(kept?.unasserted ?? 0)
      const finished =
        req.provider === 'github'
          ? await finishGithubBackfill(db, req, kept?.changed_months ?? [], now, opts?.billingClient)
          : { monthsRecomputed: [] }
      // why(invariant): a backfill never reports success over days it could not fetch whole; what it did replace is still carried downstream above.
      if (unasserted > 0) {
        const message = incompleteDaysMessage(kept?.incomplete_days ?? [], unasserted)
        await db.execute(sql`
          UPDATE reconciliation_backfill_request SET status = 'failed', finished_at = now(), error = ${message}
          WHERE id = ${req.id}::uuid`)
        console.warn(`[reconciliation-backfill] request ${req.id} (${req.provider}:${req.external_ref}): ${message}`)
        return { claimed: 1, requestId: req.id, status: 'failed', rowsWritten: rowsThisRun, unasserted, ...finished }
      }
      await db.execute(sql`UPDATE reconciliation_backfill_request SET status = 'succeeded', finished_at = now() WHERE id = ${req.id}::uuid`)
      return { claimed: 1, requestId: req.id, status: 'succeeded', rowsWritten: rowsThisRun, unasserted, ...finished }
    }
    return { claimed: 1, requestId: req.id, status: 'running', rowsWritten: rowsThisRun }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db.execute(sql`
      UPDATE reconciliation_backfill_request SET status = 'failed', finished_at = now(), error = ${message.slice(0, 2000)}
      WHERE id = ${req.id}::uuid`)
    console.warn(`[reconciliation-backfill] request ${req.id} (${req.provider}:${req.external_ref}) failed: ${message}`)
    return { claimed: 1, requestId: req.id, status: 'failed', rowsWritten: 0 }
  }
}
