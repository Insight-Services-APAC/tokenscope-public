import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { z } from 'zod'
import type * as schema from '../../../../../drizzle/schema'
import { requireRole } from '../../../../auth/rbac'
import { getValidated } from '../../../../utils/validated-body'
import { requestClock } from '../../../../utils/request-clock'
import { withRequestRls } from '../../../../db/request-rls'
import { readUnavailable, type ReadAvailability } from '../../../../utils/redact-probe-error'

type Tx = PostgresJsDatabase<typeof schema>

const STATEMENT_TIMEOUT_MS = 1500
const PER_READ_BUDGET_MS = 2000
const SECTION_COUNT = 6
const HANDLER_DEADLINE_MS = SECTION_COUNT * PER_READ_BUDGET_MS

const MAX_STATEMENT_CHARS = 400
const MIN_UNUSED_INDEX_BYTES = 65536

const CREDENTIAL_TEXT = /\bpassword\b/i
const WITHHELD_TEXT = '[text withheld: statement mentions a credential]'

export function redactStatementText(
  query: string,
  fullLength: number,
): { query: string; truncated: boolean; textWithheld: boolean } {
  if (CREDENTIAL_TEXT.test(query)) {
    return { query: WITHHELD_TEXT, truncated: false, textWithheld: true }
  }
  return { query, truncated: fullLength > MAX_STATEMENT_CHARS, textWithheld: false }
}

const QuerySchema = z.object({
  top: z.coerce.number().int().min(1).max(50).default(10),
})

type BoundedOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

function budgetExceeded(ms: number): Error & { code: string } {
  return Object.assign(new Error(`db-performance read exceeded its ${ms} ms budget`), { code: '57014' })
}

async function boundedCall<T>(fn: () => Promise<T>, ms: number): Promise<BoundedOutcome<T>> {
  if (ms <= 0) return { ok: false, error: budgetExceeded(0) }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      fn().then((value) => ({ ok: true as const, value })),
      new Promise<BoundedOutcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: budgetExceeded(ms) }), ms)
      }),
    ])
  } catch (err) {
    return { ok: false, error: err }
  } finally {
    clearTimeout(timer)
  }
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export interface StatementRow {
  query: string
  truncated: boolean
  textWithheld: boolean
  calls: number
  totalMs: number
  meanMs: number
  maxMs: number
  rows: number
}

export interface SeqScanRow {
  table: string
  seqScan: number
  seqTupRead: number
  idxScan: number
  liveTuples: number
  partitions: number
  lastAnalyzed: string | null
  neverAnalyzed: number
  rowsChangedSinceAnalyze: number
}

export interface CacheRow {
  table: string
  heapHit: number
  heapRead: number
  idxHit: number
  idxRead: number
  hitRatio: number | null
  partitions: number
}

export interface UnusedIndexRow {
  index: string
  table: string
  bytes: number
  partitions: number
}

export interface SizeRow {
  table: string
  tableBytes: number
  indexBytes: number
  totalBytes: number
  partitions: number
}

export interface SettingRow {
  name: string
  setting: string
  unit: string
  display: string
  source: string
  pendingRestart: boolean
}

export interface StatsWindow {
  databaseSince: string | null
  available: boolean
}

export function isPgStatStatementsPreloaded(raw: string | null | undefined): boolean {
  return (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .includes('pg_stat_statements')
}

export default defineEventHandler(async (event) => {
  await requireRole(event, 'platform-admin')
  const { top } = await getValidated(event, QuerySchema)

  const generatedAt = requestClock(event).now
  const startedMono = Date.now()
  const remainingMs = () => HANDLER_DEADLINE_MS - (Date.now() - startedMono)

  async function read<T>(
    context: string,
    body: (tx: Tx) => Promise<T>,
  ): Promise<{ value: T | null; availability: ReadAvailability }> {
    const outcome = await boundedCall(
      () =>
        withRequestRls(event, async (tx) => {
          await tx.execute(
            sql`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`,
          )
          return body(tx)
        }),
      Math.min(PER_READ_BUDGET_MS, remainingMs()),
    )
    if (outcome.ok) return { value: outcome.value, availability: { available: true } }
    return { value: null, availability: readUnavailable(outcome.error, context) }
  }

  let extension: {
    preloaded: boolean | null
    installed: boolean | null
    ready: boolean
    note: string
  } = {
    preloaded: null,
    installed: null,
    ready: false,
    note: 'The extension state could not be read.',
  }
  const statementsRead = await read('diagnostics:db-performance:statements', async (tx) => {
    const stateRows = await tx.execute<{
      preload: string | null
      installed: boolean
      track: string | null
    }>(sql`
      SELECT COALESCE(current_setting('shared_preload_libraries', true), '') AS preload,
             EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS installed,
             COALESCE(current_setting('pg_stat_statements.track', true), '') AS track
    `)
    const state = [...stateRows][0]
    const preloaded = isPgStatStatementsPreloaded(state?.preload)
    const installed = Boolean(state?.installed)
    const track = (state?.track ?? '').trim().toLowerCase()
    const tracking = track !== '' && track !== 'none'
    const ready = preloaded && installed && tracking
    extension = {
      preloaded,
      installed,
      ready,
      note: ready
        ? 'Loaded. Counters are CUMULATIVE since the last reset or server restart — not per-request.'
        : !preloaded
          ? "pg_stat_statements is NOT in shared_preload_libraries, so the server is collecting no per-statement history at all. To enable: add it to the server's shared_preload_libraries (infra/modules/postgresql.bicep declares it) and RESTART the server, then run CREATE EXTENSION pg_stat_statements."
          : !installed
            ? 'pg_stat_statements is preloaded but the extension is not created in this database. To enable: CREATE EXTENSION pg_stat_statements.'
            : `pg_stat_statements is preloaded and installed, but pg_stat_statements.track is '${track || 'unset'}', so nothing is being recorded. Set it to 'top' or 'all'.`,
    }
    if (!ready) return []

    const rows = await tx.execute<{
      query: string
      full_len: number
      calls: string
      total_ms: string
      mean_ms: string
      max_ms: string
      rows: string
    }>(sql`
      SELECT left(query, ${MAX_STATEMENT_CHARS}) AS query,
             length(query) AS full_len,
             calls,
             round(total_exec_time::numeric, 1) AS total_ms,
             round(mean_exec_time::numeric, 2) AS mean_ms,
             round(max_exec_time::numeric, 2) AS max_ms,
             rows
      FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY total_exec_time DESC
      LIMIT ${top}
    `)
    return [...rows].map((r) => ({
      ...redactStatementText(r.query, num(r.full_len)),
      calls: num(r.calls),
      totalMs: num(r.total_ms),
      meanMs: num(r.mean_ms),
      maxMs: num(r.max_ms),
      rows: num(r.rows),
    }))
  })
  const statements: StatementRow[] = statementsRead.value ?? []

  const seqRead = await read('diagnostics:db-performance:sequential-scans', async (tx) => {
    const rows = await tx.execute<{
      table_name: string
      seq_scan: string
      seq_tup_read: string
      idx_scan: string
      n_live_tup: string
      partitions: number
      last_analyzed: string | null
      never_analyzed: number
      mod_since_analyze: string
    }>(sql`
      WITH t AS (
        SELECT COALESCE(pg_partition_root(s.relid), s.relid) AS root_oid,
               s.relid, s.seq_scan, s.seq_tup_read, s.idx_scan, s.n_live_tup,
               GREATEST(s.last_analyze, s.last_autoanalyze) AS analyzed_at,
               s.n_mod_since_analyze
        FROM pg_stat_user_tables s
      )
      SELECT (root_oid::regclass)::text AS table_name,
             COALESCE(SUM(seq_scan), 0)::bigint AS seq_scan,
             COALESCE(SUM(seq_tup_read), 0)::bigint AS seq_tup_read,
             COALESCE(SUM(idx_scan), 0)::bigint AS idx_scan,
             COALESCE(SUM(n_live_tup), 0)::bigint AS n_live_tup,
             COUNT(*) FILTER (WHERE relid <> root_oid)::int AS partitions,
             MIN(analyzed_at) AS last_analyzed,
             COUNT(*) FILTER (WHERE analyzed_at IS NULL)::int AS never_analyzed,
             COALESCE(SUM(n_mod_since_analyze), 0)::bigint AS mod_since_analyze
      FROM t
      GROUP BY root_oid
      ORDER BY seq_tup_read DESC, table_name
      LIMIT ${top}
    `)
    return [...rows].map((r) => ({
      table: r.table_name,
      seqScan: num(r.seq_scan),
      seqTupRead: num(r.seq_tup_read),
      idxScan: num(r.idx_scan),
      liveTuples: num(r.n_live_tup),
      partitions: num(r.partitions),
      lastAnalyzed: r.last_analyzed ? new Date(r.last_analyzed).toISOString() : null,
      neverAnalyzed: num(r.never_analyzed),
      rowsChangedSinceAnalyze: num(r.mod_since_analyze),
    }))
  })
  const sequentialScans: SeqScanRow[] = seqRead.value ?? []

  const cacheRead = await read('diagnostics:db-performance:cache', async (tx) => {
    const rows = await tx.execute<{
      table_name: string
      heap_hit: string
      heap_read: string
      idx_hit: string
      idx_read: string
      partitions: number
    }>(sql`
      WITH t AS (
        SELECT COALESCE(pg_partition_root(s.relid), s.relid) AS root_oid,
               s.relid,
               COALESCE(s.heap_blks_hit, 0) AS hh, COALESCE(s.heap_blks_read, 0) AS hr,
               COALESCE(s.idx_blks_hit, 0) AS ih, COALESCE(s.idx_blks_read, 0) AS ir
        FROM pg_statio_user_tables s
      )
      SELECT (root_oid::regclass)::text AS table_name,
             SUM(hh)::bigint AS heap_hit,
             SUM(hr)::bigint AS heap_read,
             SUM(ih)::bigint AS idx_hit,
             SUM(ir)::bigint AS idx_read,
             COUNT(*) FILTER (WHERE relid <> root_oid)::int AS partitions
      FROM t
      GROUP BY root_oid
      ORDER BY (SUM(hr) + SUM(ir)) DESC, table_name
      LIMIT ${top}
    `)
    return [...rows].map((r) => {
      const hit = num(r.heap_hit) + num(r.idx_hit)
      const readBlocks = num(r.heap_read) + num(r.idx_read)
      return {
        table: r.table_name,
        heapHit: num(r.heap_hit),
        heapRead: num(r.heap_read),
        idxHit: num(r.idx_hit),
        idxRead: num(r.idx_read),
        hitRatio: hit + readBlocks === 0 ? null : hit / (hit + readBlocks),
        partitions: num(r.partitions),
      }
    })
  })
  const cache: CacheRow[] = cacheRead.value ?? []

  const unusedRead = await read('diagnostics:db-performance:unused-indexes', async (tx) => {
    const rows = await tx.execute<{
      index_name: string
      table_name: string
      bytes: string
      partitions: number
    }>(sql`
      WITH ix AS (
        SELECT COALESCE(pg_partition_root(s.indexrelid), s.indexrelid) AS root_ix,
               s.indexrelid,
               s.idx_scan,
               i.indisunique,
               i.indisprimary,
               i.indisexclusion,
               COALESCE(pg_partition_root(s.relid), s.relid) AS root_tbl
        FROM pg_stat_user_indexes s
        JOIN pg_index i ON i.indexrelid = s.indexrelid
      )
      SELECT (root_ix::regclass)::text AS index_name,
             (MIN(root_tbl)::regclass)::text AS table_name,
             SUM(pg_relation_size(indexrelid))::bigint AS bytes,
             COUNT(*) FILTER (WHERE indexrelid <> root_ix)::int AS partitions
      FROM ix
      GROUP BY root_ix
      HAVING COALESCE(SUM(idx_scan), 0) = 0
         AND NOT bool_or(indisunique)
         AND NOT bool_or(indisprimary)
         AND NOT bool_or(indisexclusion)
         AND SUM(pg_relation_size(indexrelid)) >= ${MIN_UNUSED_INDEX_BYTES}
      ORDER BY bytes DESC, index_name
      LIMIT ${top}
    `)
    return [...rows].map((r) => ({
      index: r.index_name,
      table: r.table_name,
      bytes: num(r.bytes),
      partitions: num(r.partitions),
    }))
  })
  const unusedIndexes: UnusedIndexRow[] = unusedRead.value ?? []

  const sizesRead = await read('diagnostics:db-performance:sizes', async (tx) => {
    const rows = await tx.execute<{
      table_name: string
      table_bytes: string
      index_bytes: string
      total_bytes: string
      partitions: number
    }>(sql`
      WITH rel AS (
        SELECT c.oid AS oid, COALESCE(pg_partition_root(c.oid), c.oid) AS root_oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      )
      SELECT (root_oid::regclass)::text AS table_name,
             SUM(pg_table_size(oid))::bigint AS table_bytes,
             SUM(pg_indexes_size(oid))::bigint AS index_bytes,
             SUM(pg_total_relation_size(oid))::bigint AS total_bytes,
             COUNT(*) FILTER (WHERE oid <> root_oid)::int AS partitions
      FROM rel
      GROUP BY root_oid
      ORDER BY total_bytes DESC, table_name
      LIMIT ${top}
    `)
    return [...rows].map((r) => ({
      table: r.table_name,
      tableBytes: num(r.table_bytes),
      indexBytes: num(r.index_bytes),
      totalBytes: num(r.total_bytes),
      partitions: num(r.partitions),
    }))
  })
  const sizes: SizeRow[] = sizesRead.value ?? []

  const settingsRead = await read('diagnostics:db-performance:settings', async (tx) => {
    const rows = await tx.execute<{
      name: string
      setting: string
      unit: string
      display: string
      source: string
      pending_restart: boolean
      stats_reset: string | null
    }>(sql`
      SELECT s.name,
             s.setting,
             COALESCE(s.unit, '') AS unit,
             current_setting(s.name) AS display,
             s.source,
             s.pending_restart,
             (SELECT stats_reset FROM pg_stat_database
               WHERE datname = current_database()) AS stats_reset
      FROM pg_settings s
      WHERE s.name IN (
        'shared_buffers', 'work_mem', 'effective_cache_size', 'max_connections',
        'log_min_duration_statement', 'track_io_timing', 'shared_preload_libraries',
        -- why(security): track_utility ON stores utility statements verbatim, including ALTER ROLE ... PASSWORD, so show it.
        'pg_stat_statements.track', 'pg_stat_statements.track_utility'
      )
      ORDER BY s.name
    `)
    const all = [...rows]
      return {
        rows: all.map((r) => ({
          name: r.name,
          setting: r.setting,
          unit: r.unit,
          display: r.display,
          source: r.source,
          pendingRestart: Boolean(r.pending_restart),
        })),
        statsResetAt: all[0]?.stats_reset ?? null,
      }
  })
  const settings: SettingRow[] = settingsRead.value?.rows ?? []
  const iso = (v: string | null | undefined): string | null =>
    v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null
  const statsWindow: StatsWindow = {
    databaseSince: iso(settingsRead.value?.statsResetAt),
    available: settingsRead.availability.available,
  }

  return {
    generatedAt,
    topN: top,
    budget: {
      statementTimeoutMs: STATEMENT_TIMEOUT_MS,
      perReadMs: PER_READ_BUDGET_MS,
      deadlineMs: HANDLER_DEADLINE_MS,
      elapsedMs: Date.now() - startedMono,
    },
    statements: { extension, rows: statements },
    statsWindow,
    sequentialScans,
    cache,
    unusedIndexes: { minBytes: MIN_UNUSED_INDEX_BYTES, rows: unusedIndexes },
    sizes,
    settings,
    reads: {
      statements: statementsRead.availability,
      sequentialScans: seqRead.availability,
      cache: cacheRead.availability,
      unusedIndexes: unusedRead.availability,
      sizes: sizesRead.availability,
      settings: settingsRead.availability,
    },
  }
})
