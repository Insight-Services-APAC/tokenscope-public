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

type Db = PostgresJsDatabase<typeof schema>

// why(perf): the run-worker gateway times out near 120s, so each invocation pulls in budgeted slices
export const BACKFILL_CHUNK_DAYS = 1
export const BACKFILL_BUDGET_MS = 30_000

export interface ReconcileBackfillResult {
  claimed: number
  requestId: string | null
  status: 'succeeded' | 'failed' | 'running' | null
  rowsWritten: number
}

interface ClaimedRequest extends Record<string, unknown> {
  id: string
  provider: 'anthropic' | 'github'
  external_ref: string
  start_date: string
  end_date: string
  cursor_date: string
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export async function runReconciliationBackfill(
  db: Db,
  opts?: { now?: Date; runId?: string | null; budgetMs?: number },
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
      const lines = await adapter.pull({ startDate: cursor, endDate: sliceEnd })
      const r = await runReconcileEngine(db, lines, { now, runId, epsilonUsd, lagBufferHours })
      rowsThisRun += r.recordsWritten
      cursor = addDays(sliceEnd, 1)
      await db.execute(sql`
        UPDATE reconciliation_backfill_request
        SET cursor_date = ${cursor}::date, rows_written = rows_written + ${r.recordsWritten}, claimed_at = now()
        WHERE id = ${req.id}::uuid`)
      if (Date.now() >= deadline) break
    }

    if (cursor > req.end_date) {
      const window = { startDate: req.start_date, endDate: req.end_date }
      await reconcileUnaccountedUsage(db, window)
      await detectOverEmission(db, { ...window, dispatchPersonalPrompts: false })
      await db.execute(sql`UPDATE reconciliation_backfill_request SET status = 'succeeded', finished_at = now() WHERE id = ${req.id}::uuid`)
      return { claimed: 1, requestId: req.id, status: 'succeeded', rowsWritten: rowsThisRun }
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
