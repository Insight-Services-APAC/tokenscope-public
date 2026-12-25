import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { withMachineRls, type MachineIdentity } from '../db/machine-rls'
import { getWorkerDb } from '../db/worker-db'
import { sessionTagXactLock } from '../db/advisory-lock'
import { assertInstanceLive, loadInstance } from '../auth/instance-lifecycle'
import { recordAuditEvent } from '../db/audit'
import { runReadJoiner } from '../workers/azure-monitor-reader'
import {
  NO_CONTROL_CHARS_RE,
  SAFE_IDENTIFIER_RE,
  type EventWindow,
  type TelemetryReader,
  type UsageRecord,
} from '../azure/reader'
import { queueUnaccountedRecompute, recomputeQueuedSpan } from './unaccounted-recompute'

export const IMPORT_DAYS_BEFORE_SETUP = 31
export const IMPORT_MAX_RECORDS = 500
export const IMPORT_BATCHES_PER_HOUR = 200

const DAY_MS = 86_400_000

export function importWindow(setupAt: Date): EventWindow {
  const setupDay = Math.floor(setupAt.getTime() / DAY_MS) * DAY_MS
  return {
    from: new Date(setupDay - IMPORT_DAYS_BEFORE_SETUP * DAY_MS),
    // why(invariant): from setup on, live emission carries the usage, so the import ends where emission began and never counts a request the live path stores later at its own time
    to: setupAt,
  }
}

const tokens = z.number().int().nonnegative().max(1e12)

export const ImportRecord = z.object({
  session_id: z.string().min(1).max(128).regex(SAFE_IDENTIFIER_RE),
  request_id: z.string().min(1).max(128).regex(SAFE_IDENTIFIER_RE),
  ts: z.string().datetime(),
  model: z.string().min(1).max(256).regex(NO_CONTROL_CHARS_RE),
  input_tokens: tokens,
  output_tokens: tokens,
  cache_read_tokens: tokens,
  cache_creation_tokens: tokens,
  cache_creation_1h_tokens: tokens.optional(),
  cost_usd: z.number().nonnegative().max(1e6).optional(),
  project_code_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
})
export type ImportRecordT = z.infer<typeof ImportRecord>

export const ImportBody = z.object({
  import_id: z.string().uuid(),
  final: z.boolean().default(false),
  records: z.array(z.unknown()).max(IMPORT_MAX_RECORDS),
})

// why(provider): the four token types the live reader expands an api_request into (reader.ts buildSessionUsageKql).
const TOKEN_TYPES = [
  ['input', 'input_tokens'],
  ['output', 'output_tokens'],
  ['cache-read', 'cache_read_tokens'],
  ['cache-write', 'cache_creation_tokens'],
] as const

export interface ParsedImport {
  usage: UsageRecord[]
  accepted: number
  invalid: number
  outOfWindow: number
  firstDay: string | null
  lastDay: string | null
}

export function parseImportRecords(raw: readonly unknown[], window: EventWindow): ParsedImport {
  const out: ParsedImport = { usage: [], accepted: 0, invalid: 0, outOfWindow: 0, firstDay: null, lastDay: null }
  for (const item of raw) {
    const parsed = ImportRecord.safeParse(item)
    if (!parsed.success) {
      out.invalid += 1
      continue
    }
    const r = parsed.data
    const at = new Date(r.ts)
    if (at.getTime() < window.from.getTime() || at.getTime() >= window.to.getTime()) {
      out.outOfWindow += 1
      continue
    }
    const tsEvent = at.toISOString()
    let any = false
    for (const [tokenType, field] of TOKEN_TYPES) {
      const n = r[field]
      if (n <= 0) continue
      any = true
      out.usage.push({
        tokens: n,
        tokenType,
        model: r.model,
        tsEvent,
        sourceRunId: r.request_id,
        claudeSessionId: r.session_id,
        ...(tokenType === 'cache-write' && r.cache_creation_1h_tokens
          ? { cacheWrite1hTokens: Math.min(r.cache_creation_1h_tokens, n) }
          : {}),
        ...(r.project_code_hash ? { projectCodeHash: r.project_code_hash } : {}),
        ...(r.cost_usd !== undefined ? { lawCostUsd: r.cost_usd } : {}),
        backfill: true,
        imported: true,
      })
    }
    if (!any) {
      out.invalid += 1
      continue
    }
    out.accepted += 1
    const day = tsEvent.slice(0, 10)
    if (out.firstDay === null || day < out.firstDay) out.firstDay = day
    if (out.lastDay === null || day > out.lastDay) out.lastDay = day
  }
  return out
}

export class ImportReader implements TelemetryReader {
  constructor(private readonly usage: UsageRecord[]) {}
  async getSessionUsage(): Promise<UsageRecord[]> {
    return this.usage
  }
  async listSessions(): Promise<never[]> {
    return []
  }
  async healthCheck() {
    return { ok: true, kind: 'local' as const, latencyMs: 0 }
  }
  async billableIngestionLast24h(): Promise<never> {
    throw new Error('an import reader has no ingestion')
  }
}

export interface ImportReply {
  import_id: string
  window: { from: string; to: string }
  records_received: number
  records_new_rows: number
  rows_duplicate: number
  refused_out_of_window: number
  refused_invalid: number
  rows_in_project: number
  rows_untagged: number
  skipped_no_rate_card: number
  usd_imported: string
  complete: boolean
}

function conflict(detail: string): never {
  throw createError({
    statusCode: 409,
    statusMessage: 'Usage already imported',
    data: { type: 'https://tokenscope.example.com/errors/import-done', title: 'Usage already imported', status: 409, detail },
  })
}

export async function importInstanceUsage(
  teammate: MachineIdentity,
  sid: string,
  body: z.infer<typeof ImportBody>,
  now: Date,
): Promise<ImportReply> {
  const gate = await withMachineRls(teammate, async (tx) => {
    // why(invariant): the same lock order as the work route: the session lock, then the instance row.
    await tx.execute(sessionTagXactLock(sid, teammate.teammateId))
    const row = await loadInstance(tx, sid, { lock: true })
    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId || !row.tsStart) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }
    assertInstanceLive(row)
    const [attested] = await tx.execute<{ tool: string }>(sql`SELECT tool FROM instance_attestation WHERE instance_id = ${sid}::uuid`)
    if (attested?.tool !== 'claude-code') {
      throw createError({ statusCode: 400, statusMessage: 'Only a Claude Code instance can import usage' })
    }
    // why(security): counts batches, the audit row each one leaves is the counter, as in the work route.
    const recent = await tx.execute<{ n: number }>(sql`
      SELECT count(DISTINCT ts_recorded)::int AS n FROM audit_event
       WHERE actor_teammate_id = ${teammate.teammateId}::uuid
         AND ts_recorded > now() - interval '1 hour'
         AND event_type = 'usage-imported'`)
    if ((recent[0]?.n ?? 0) >= IMPORT_BATCHES_PER_HOUR) {
      throw createError({ statusCode: 429, statusMessage: 'Too many import batches' })
    }
    const window = importWindow(row.tsStart)
    const [state] = await tx.execute<{ completed: boolean }>(sql`
      SELECT completed_at IS NOT NULL AS completed FROM instance_usage_import WHERE instance_id = ${sid}::uuid FOR UPDATE`)
    if (state?.completed) conflict('This instance has already imported its earlier usage; an import runs once per instance.')
    await tx.execute(sql`
      INSERT INTO instance_usage_import (instance_id, teammate_id, import_id, window_from, window_to)
      VALUES (${sid}::uuid, ${teammate.teammateId}::uuid, ${body.import_id}::uuid, ${window.from.toISOString()}::timestamptz, ${window.to.toISOString()}::timestamptz)
      ON CONFLICT (instance_id) DO UPDATE SET import_id = EXCLUDED.import_id`)
    return { window }
  })

  const parsed = parseImportRecords(body.records, gate.window)
  const db = await getWorkerDb()
  const [clock] = await db.execute<{ at: string }>(sql`SELECT clock_timestamp()::text AS at`)
  const startedAt = clock!.at

  const offeredRows = parsed.usage.length

  let skippedNoRateCard = 0
  let rowsNew = 0
  let usd = '0.000000'
  let inProject = 0
  // why(invariant): every day the batch offers is recomputed, stored now or by an earlier attempt that failed part-way, so a retry whose rows are all duplicates still settles the unaccounted remainder of its days
  if (parsed.firstDay && parsed.lastDay) await queueUnaccountedRecompute(db, teammate.teammateId, parsed.firstDay, parsed.lastDay)
  if (parsed.usage.length > 0) {
    const joined = await runReadJoiner(db, new ImportReader(parsed.usage), {
      sessionIds: [sid],
      window: gate.window,
      noRereadMark: true,
      scoped: true,
      now,
    })
    if (joined.errors > 0) {
      throw createError({ statusCode: 500, statusMessage: 'The import batch could not be written; send it again' })
    }
    skippedNoRateCard = joined.spansSkippedNoRateCard
    // why(invariant): the reconciliation worker may take the request queued above while the joiner writes; queued again once the rows are in, its recompute counts them
    if (parsed.firstDay && parsed.lastDay) await queueUnaccountedRecompute(db, teammate.teammateId, parsed.firstDay, parsed.lastDay)
    const [landed] = await db.execute<{ n: number; usd: string; placed: number }>(sql`
      SELECT count(*)::int AS n, COALESCE(sum(cost_usd), 0)::numeric(14,6)::text AS usd,
             count(*) FILTER (WHERE project_id IS NOT NULL)::int AS placed
        FROM attribution_record
       WHERE COALESCE(emitted_instance_id, instance_id) = ${sid}::uuid
         AND teammate_id = ${teammate.teammateId}::uuid
         AND metadata->>'import' = 'true'
         AND ts_recorded >= ${startedAt}::timestamptz`)
    rowsNew = landed?.n ?? 0
    usd = landed?.usd ?? '0.000000'
    inProject = landed?.placed ?? 0
  }

  const totals = await withMachineRls(teammate, async (tx) => {
    const [t] = await tx.execute<{ batches: number; rows_new: number; usd: string }>(sql`
      UPDATE instance_usage_import
         SET batches = batches + 1,
             records_received = records_received + ${body.records.length},
             rows_new = rows_new + ${rowsNew},
             usd = usd + ${usd}::numeric,
             completed_at = CASE WHEN ${body.final} THEN now() ELSE completed_at END
       WHERE instance_id = ${sid}::uuid
      RETURNING batches, rows_new, usd::text AS usd`)
    await recordAuditEvent(tx as never, {
      eventType: 'usage-imported',
      actorTeammateId: teammate.teammateId,
      actorSystem: 'instance-import',
      subjectKind: 'instance',
      subjectId: sid,
      payload: {
        import_id: body.import_id,
        records: body.records.length,
        accepted: parsed.accepted,
        rows_new: rowsNew,
        usd,
        total_usd: t?.usd ?? usd,
        final: body.final,
        window_from: gate.window.from.toISOString(),
        window_to: gate.window.to.toISOString(),
      },
    })
    return t
  })

  if (body.final && (totals?.rows_new ?? 0) > 0) await recomputeQueuedSpan(db, teammate.teammateId)

  return {
    import_id: body.import_id,
    window: { from: gate.window.from.toISOString(), to: gate.window.to.toISOString() },
    records_received: body.records.length,
    records_new_rows: rowsNew,
    rows_duplicate: Math.max(0, offeredRows - rowsNew - skippedNoRateCard),
    refused_out_of_window: parsed.outOfWindow,
    refused_invalid: parsed.invalid,
    rows_in_project: inProject,
    rows_untagged: rowsNew - inProject,
    skipped_no_rate_card: skippedNoRateCard,
    usd_imported: usd,
    complete: body.final,
  }
}

export interface ImportStatus {
  tool: string
  instance_started_at: string
  window: { from: string; to: string }
  started: boolean
  complete: boolean
  completed_at: string | null
  rows_new: number
  usd: string
}

export async function importStatus(teammate: MachineIdentity, sid: string): Promise<ImportStatus> {
  return withMachineRls(teammate, async (tx) => {
    const row = await loadInstance(tx, sid)
    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId || !row.tsStart) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }
    assertInstanceLive(row)
    const [attested] = await tx.execute<{ tool: string }>(sql`SELECT tool FROM instance_attestation WHERE instance_id = ${sid}::uuid`)
    const [state] = await tx.execute<{ completed_at: string | null; rows_new: number; usd: string }>(sql`
      SELECT completed_at::text AS completed_at, rows_new, usd::text AS usd
        FROM instance_usage_import WHERE instance_id = ${sid}::uuid`)
    const window = importWindow(row.tsStart)
    return {
      tool: attested?.tool ?? '',
      instance_started_at: row.tsStart.toISOString(),
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      started: state !== undefined,
      complete: state?.completed_at != null,
      completed_at: state?.completed_at ?? null,
      rows_new: state?.rows_new ?? 0,
      usd: state?.usd ?? '0.000000',
    }
  })
}
