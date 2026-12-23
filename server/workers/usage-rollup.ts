import { sql, type SQL } from 'drizzle-orm'
import { sourceWritesSql } from '../usage/source-writes'
import { drainUnitDirty, markPlacementMoves } from '../usage/usage-unit-daily'
import { runBilledUnitRollup, type BilledUnitRollupResult } from '../billed/billed-unit-writer'
import { evaluateBudgetAlerts } from '../ai-budget/alert-facts'
import { failureClass } from './copilot-pool-bill'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'

type Db = PostgresJsDatabase<typeof schema>

export const REFRESH_DAYS = 62
export const WIDE_DAYS_KEY = 'wide-days'
export const LEGACY_WIDE_DAYS = 40
export const NARROW_REFRESH_DAYS = 2
const WIDE_HOUR_UTC = 3
export const DEFAULT_RETAG_LOOKBACK_DAYS = 2

export const SLICES_DEFERRED_KEY = 'slices-deferred'
const CHUNK_DAYS = 10
const MAX_CHUNKS_PER_RUN = 8
const MAX_REFRESH_PER_RUN = 50
const MAX_REBUILDS_PER_RUN = 20
export const REBUILD_PEOPLE_SWITCH = 200
const ALL_TOOLS = ''
const WHOLE_DAY_AT_TOOLS = 3

export const UNIT_DRAIN_DEADLINE_MS = 110_000

const BILLED_DRAIN_DEADLINE_MS = 150_000

export interface UsageRollupResult {
  mode: 'incremental' | 'backfill'
  daysRecomputed: number
  slicesRecomputed: number
  cells: number
  cellsChanged: number
  refreshedTeammates: number
  rebuildsDrained: number
  unitPlacementMoves: number
  unitSlicesSummed: number
  unitSlicesRemaining: boolean
  billedMonthsRebuilt: number
  billedMonthsRemaining: boolean
  backfillComplete: boolean
  slicesDeferred: boolean
  wide: boolean
  partitions: PartitionAhead[]
  partitionsError?: string
  analyzedLanes: boolean
  partsFailed: number
  firstPartFailure?: string
}

export interface PartitionAhead {
  table: string
  created: number
  failed: number
  defaultRows: number | null
  lastError: string | null
}

export const PARTITION_MONTHS_AHEAD = 3

export async function ensurePartitionsAhead(db: Db): Promise<PartitionAhead[]> {
  const rows = await db.execute<{
    table_name: string
    created: number
    failed: number
    default_rows: string | null
    last_error: string | null
  }>(sql`SELECT table_name, created, failed, default_rows::text AS default_rows, last_error
           FROM ensure_monthly_partitions(${PARTITION_MONTHS_AHEAD}::int)`)
  return [...rows].map((r) => ({
    table: r.table_name,
    created: Number(r.created),
    failed: Number(r.failed),
    defaultRows: r.default_rows === null ? null : Number(r.default_rows),
    lastError: r.last_error,
  }))
}

async function partitionsStep(db: Db): Promise<{ partitions: PartitionAhead[]; partitionsError?: string }> {
  try {
    const partitions = await ensurePartitionsAhead(db)
    for (const p of partitions) {
      if (p.failed > 0 || (p.defaultRows ?? 0) > 0 || p.defaultRows === null) {
        console.warn('[usage-rollup] partitions', JSON.stringify(p))
      }
    }
    return { partitions }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.warn('[usage-rollup] ensure_monthly_partitions failed:', message)
    return { partitions: [], partitionsError: message }
  }
}

async function registerTools(db: Db, days: string[]): Promise<void> {
  if (days.length === 0) return
  try {
    await db.execute(sql`
      INSERT INTO usage_tool (tool)
      SELECT DISTINCT r.tool
        FROM usage_rollup_daily r
       WHERE r.day = ANY(${sql.param(days)}::text[]::date[]) AND r.tool <> ''
         AND NOT EXISTS (SELECT 1 FROM usage_tool t WHERE t.tool = r.tool)
      ON CONFLICT DO NOTHING
    `)
  } catch (err) {
    console.warn('[usage-rollup] registering tools failed:', err instanceof Error ? err.message : String(err))
  }
}

interface DayRow extends Record<string, unknown> {
  day: string
}

const cellsSelect = (predicate: ReturnType<typeof sql>): ReturnType<typeof sql> => sql`
  SELECT (u.ts_event AT TIME ZONE 'UTC')::date AS day,
         u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
         u.tool, u.model, u.usage_provenance, u.model_gap_reason,
         NULLIF(u.activity, '') AS activity,
         NULLIF(u.identity_state, '') AS identity_state,
         u.basis, u.assignment_id,
         COALESCE(SUM(u.cost_usd), 0) AS cost_usd,
         COALESCE(SUM(u.tokens), 0) AS tokens,
         COALESCE(SUM(u.tokens) FILTER (WHERE u.token_type = 'cache-read'), 0) AS cache_read_tokens,
         COALESCE(SUM(u.unpriced_tokens), 0) AS unpriced_tokens,
         COALESCE(SUM(u.unpriced_records), 0) AS unpriced_records,
         COALESCE(SUM(u.credits), 0) AS credits,
         COUNT(*) FILTER (WHERE u.share_rank = 1) AS record_count
  FROM v_resolved_usage u
  WHERE ${predicate}
  GROUP BY (u.ts_event AT TIME ZONE 'UTC')::date,
           u.teammate_id, u.region_id, u.org_unit_id, u.cost_owning_unit_id, u.project_id,
           u.tool, u.model, u.usage_provenance, u.model_gap_reason, NULLIF(u.activity, ''),
           NULLIF(u.identity_state, ''), u.basis, u.assignment_id`

const SENTINEL = '00000000-0000-0000-0000-000000000000'

const GRAIN_COLUMNS = sql`day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
       tool, model, usage_provenance, model_gap_reason, activity, identity_state,
       basis, assignment_id`

const GRAIN_ARBITER = sql`(day, teammate_id,
                 COALESCE(region_id, ${SENTINEL}::uuid),
                 COALESCE(org_unit_id, ${SENTINEL}::uuid),
                 COALESCE(cost_owning_unit_id, ${SENTINEL}::uuid),
                 COALESCE(project_id, ${SENTINEL}::uuid),
                 tool, COALESCE(model, ''), usage_provenance,
                 COALESCE(model_gap_reason, ''), COALESCE(activity, ''),
                 COALESCE(identity_state, ''),
                 basis, COALESCE(assignment_id, ${SENTINEL}::uuid))`

const grainKey = (alias: 'r' | 'c'): ReturnType<typeof sql> => {
  const a = sql.raw(alias)
  return sql`ROW(${a}.day, ${a}.teammate_id,
          COALESCE(${a}.region_id, ${SENTINEL}::uuid),
          COALESCE(${a}.org_unit_id, ${SENTINEL}::uuid),
          COALESCE(${a}.cost_owning_unit_id, ${SENTINEL}::uuid),
          COALESCE(${a}.project_id, ${SENTINEL}::uuid),
          ${a}.tool, COALESCE(${a}.model, ''), ${a}.usage_provenance,
          COALESCE(${a}.model_gap_reason, ''), COALESCE(${a}.activity, ''),
          COALESCE(${a}.identity_state, ''),
          ${a}.basis, COALESCE(${a}.assignment_id, ${SENTINEL}::uuid))`
}

const SESSION_COLUMNS = sql`teammate_id, session_key, day, tool, project_id, project_basis, activity,
       cost_usd, tokens, record_count, first_event, last_event, instance_id`

const sessionCellsSelect = (predicate: ReturnType<typeof sql>): ReturnType<typeof sql> => sql`
  SELECT u.teammate_id,
         COALESCE(u.claude_session_id, u.instance_id::text) AS session_key,
         (u.ts_event AT TIME ZONE 'UTC')::date AS day,
         u.tool, u.project_id,
         NULLIF(u.project_basis, '') AS project_basis,
         NULLIF(u.activity, '') AS activity,
         COALESCE(SUM(u.cost_usd), 0)::numeric(14, 6) AS cost_usd,
         COALESCE(SUM(u.tokens), 0)::bigint AS tokens,
         COUNT(*)::int AS record_count,
         MIN(u.ts_event) AS first_event,
         MAX(u.ts_event) AS last_event,
         MAX(u.instance_id::text) AS instance_id
  FROM attribution_record u
  WHERE ${predicate}
  GROUP BY u.teammate_id, COALESCE(u.claude_session_id, u.instance_id::text),
           (u.ts_event AT TIME ZONE 'UTC')::date, u.tool, u.project_id,
           NULLIF(u.project_basis, ''), NULLIF(u.activity, '')`

const SESSION_GRAIN_ARBITER = sql`(teammate_id, session_key, day, tool,
                 COALESCE(project_id, ${SENTINEL}::uuid),
                 COALESCE(project_basis, ''), COALESCE(activity, ''))`

const sessionGrainKey = (alias: 'r' | 'c'): ReturnType<typeof sql> => {
  const a = sql.raw(alias)
  return sql`ROW(${a}.teammate_id, ${a}.session_key, ${a}.day, ${a}.tool,
          COALESCE(${a}.project_id, ${SENTINEL}::uuid),
          COALESCE(${a}.project_basis, ''), COALESCE(${a}.activity, ''))`
}

async function restateSessionsForPeople(
  tx: Pick<Db, 'execute'>,
  scope: { owned: ReturnType<typeof sql>; cellsPredicate: ReturnType<typeof sql> },
): Promise<void> {
  await tx.execute(sql`DELETE FROM usage_session_daily WHERE ${scope.owned}`)
  await tx.execute(sql`
    INSERT INTO usage_session_daily (${SESSION_COLUMNS})
    ${sessionCellsSelect(scope.cellsPredicate)}
    ON CONFLICT ${SESSION_GRAIN_ARBITER}
    DO UPDATE SET cost_usd = EXCLUDED.cost_usd, tokens = EXCLUDED.tokens,
                  record_count = EXCLUDED.record_count, first_event = EXCLUDED.first_event,
                  last_event = EXCLUDED.last_event, instance_id = EXCLUDED.instance_id`)
}

const upsertFromCells = (cells: ReturnType<typeof sql>): ReturnType<typeof sql> => sql`
  WITH cells AS (${cells}), inserted AS (
    INSERT INTO usage_rollup_daily (${GRAIN_COLUMNS}, cost_usd, tokens, cache_read_tokens, unpriced_tokens, unpriced_records, credits, record_count, refresh_at, sessions_at)
    SELECT ${GRAIN_COLUMNS}, cost_usd, tokens, cache_read_tokens, unpriced_tokens, unpriced_records, credits, record_count, now(), now()
    FROM cells
    ON CONFLICT ${GRAIN_ARBITER}
    DO UPDATE SET cost_usd = EXCLUDED.cost_usd, tokens = EXCLUDED.tokens, cache_read_tokens = EXCLUDED.cache_read_tokens,
                  unpriced_tokens = EXCLUDED.unpriced_tokens, unpriced_records = EXCLUDED.unpriced_records,
                  credits = EXCLUDED.credits, record_count = EXCLUDED.record_count, refresh_at = now(), sessions_at = now()
    RETURNING 1
  )
  SELECT COUNT(*)::text AS n FROM inserted`

const rebuildSliceSql = (opts: {
  cells: ReturnType<typeof sql>
  owned: ReturnType<typeof sql>
  dayList: ReturnType<typeof sql>
  tool: string | null
  sessionCells: ReturnType<typeof sql>
}): ReturnType<typeof sql> => sql`
  WITH cells AS MATERIALIZED (${opts.cells}),
  -- why(perf): rollup keys are found by grouping both key sets, not an anti-join, whose plan rescans every cell per rollup row when statistics predate this run.
  gone AS (
    DELETE FROM usage_rollup_daily r
     WHERE ${opts.owned}
       AND r.ctid = ANY (ARRAY(
         SELECT (array_agg(k.rid))[1]
           FROM (
             SELECT r.ctid AS rid, ${grainKey('r')} AS key FROM usage_rollup_daily r WHERE ${opts.owned}
             UNION ALL
             SELECT NULL::tid, ${grainKey('c')} FROM cells c
           ) k
          GROUP BY k.key
         HAVING bool_and(k.rid IS NOT NULL)))
    RETURNING 1
  ),
  put AS (
    INSERT INTO usage_rollup_daily AS was (${GRAIN_COLUMNS}, cost_usd, tokens, cache_read_tokens, unpriced_tokens, unpriced_records, credits, record_count, refresh_at, sessions_at)
    SELECT ${GRAIN_COLUMNS}, cost_usd, tokens, cache_read_tokens, unpriced_tokens, unpriced_records, credits, record_count, now(), now()
    FROM cells
    ON CONFLICT ${GRAIN_ARBITER}
    DO UPDATE SET cost_usd = EXCLUDED.cost_usd, tokens = EXCLUDED.tokens, cache_read_tokens = EXCLUDED.cache_read_tokens,
                  unpriced_tokens = EXCLUDED.unpriced_tokens, unpriced_records = EXCLUDED.unpriced_records,
                  credits = EXCLUDED.credits, record_count = EXCLUDED.record_count, refresh_at = now(), sessions_at = now()
    WHERE (was.cost_usd, was.tokens, was.cache_read_tokens, was.unpriced_tokens, was.unpriced_records,
           was.credits, was.record_count)
      IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.tokens, EXCLUDED.cache_read_tokens, EXCLUDED.unpriced_tokens, EXCLUDED.unpriced_records, EXCLUDED.credits, EXCLUDED.record_count)
    RETURNING 1
  ),
  s_cells AS MATERIALIZED (${opts.sessionCells}),
  s_gone AS (
    DELETE FROM usage_session_daily r
     WHERE ${opts.owned}
       AND r.ctid = ANY (ARRAY(
         SELECT (array_agg(k.rid))[1]
           FROM (
             SELECT r.ctid AS rid, ${sessionGrainKey('r')} AS key FROM usage_session_daily r WHERE ${opts.owned}
             UNION ALL
             SELECT NULL::tid, ${sessionGrainKey('c')} FROM s_cells c
           ) k
          GROUP BY k.key
         HAVING bool_and(k.rid IS NOT NULL)))
    RETURNING 1
  ),
  s_put AS (
    INSERT INTO usage_session_daily (${SESSION_COLUMNS})
    SELECT ${SESSION_COLUMNS} FROM s_cells
    ON CONFLICT ${SESSION_GRAIN_ARBITER}
    DO UPDATE SET cost_usd = EXCLUDED.cost_usd, tokens = EXCLUDED.tokens,
                  record_count = EXCLUDED.record_count, first_event = EXCLUDED.first_event,
                  last_event = EXCLUDED.last_event, instance_id = EXCLUDED.instance_id
    WHERE (usage_session_daily.cost_usd, usage_session_daily.tokens, usage_session_daily.record_count,
           usage_session_daily.first_event, usage_session_daily.last_event, usage_session_daily.instance_id)
      IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.tokens, EXCLUDED.record_count,
                        EXCLUDED.first_event, EXCLUDED.last_event, EXCLUDED.instance_id)
    RETURNING 1
  ),
  stamped AS (
    INSERT INTO usage_rollup_slice (day, tool, rebuilt_at, sessions_at)
    SELECT d, ${opts.tool ?? ALL_TOOLS}, now(), now() FROM unnest(ARRAY[${opts.dayList}]) AS d
    ON CONFLICT (day, tool) DO UPDATE SET rebuilt_at = EXCLUDED.rebuilt_at, sessions_at = EXCLUDED.sessions_at
    RETURNING 1
  )
  SELECT (SELECT COUNT(*) FROM cells)::text AS cells,
         ((SELECT COUNT(*) FROM gone) + (SELECT COUNT(*) FROM put))::text AS changed,
         (SELECT COUNT(*) FROM stamped)::text AS stamped,
         ((SELECT COUNT(*) FROM s_gone) + (SELECT COUNT(*) FROM s_put))::text AS session_changed`

interface SignalOpts {
  since: SQL
}

interface StaleSlice extends Record<string, unknown> {
  day: string
  tool: string
}

async function isBackfillMode(db: Db): Promise<boolean> {
  const probe = await db.execute<{ ok: number }>(sql`
    SELECT 1 AS ok FROM usage_rollup_daily LIMIT 1
  `)
  if ([...probe].length === 0) {
    const lane = await db.execute<{ ok: number }>(sql`
      SELECT 1 AS ok FROM v_complete_usage
       WHERE identity_state IS DISTINCT FROM 'provisional' LIMIT 1
    `)
    if ([...lane].length === 0) return false
    await db.execute(sql`
      DELETE FROM kv_store
      WHERE mount = 'usage-rollup' AND key IN ('backfill-complete', 'wide-through', ${WIDE_DAYS_KEY})
    `)
    return true
  }
  const prior = await db.execute<{ ok: number }>(sql`
    SELECT 1 AS ok FROM kv_store
    WHERE mount = 'usage-rollup' AND key = 'backfill-complete'
    UNION ALL
    SELECT 1 AS ok FROM worker_run
    WHERE worker_name = 'usage-rollup' AND status = 'success'
      AND (result->>'backfillComplete') = 'true'
    LIMIT 1
  `)
  return [...prior].length === 0
}

async function resolveWideGate(
  db: Db,
  wideHourUtc: number,
): Promise<{ todayUtc: string; wide: boolean }> {
  const [row] = await db.execute<{ today: string; hour: number; through: string | null; width: string | null }>(sql`
    SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS today,
           EXTRACT(HOUR FROM (now() AT TIME ZONE 'UTC'))::int AS hour,
           (SELECT value FROM kv_store
             WHERE mount = 'usage-rollup' AND key = 'wide-through') AS through,
           (SELECT value FROM kv_store
             WHERE mount = 'usage-rollup' AND key = ${WIDE_DAYS_KEY}) AS width
  `)
  const stale = row!.through == null || row!.through < row!.today
  const widthChanged = row!.through != null && row!.width !== String(REFRESH_DAYS)
  return { todayUtc: row!.today, wide: (row!.hour >= wideHourUtc && stale) || widthChanged }
}

export function rollupLookbackSinceSql(floorDays: number = DEFAULT_RETAG_LOOKBACK_DAYS): SQL {
  return sql`LEAST(now() - make_interval(days => ${floorDays}),
    COALESCE((SELECT MAX(wr.started_at) FROM worker_run wr
               WHERE wr.worker_name = 'usage-rollup' AND wr.status = 'success'
                 AND (wr.result->>'slicesDeferred') IS DISTINCT FROM 'true') - interval '1 day',
             (SELECT MIN(wr.started_at) FROM worker_run wr
               WHERE wr.worker_name = 'usage-rollup' AND wr.status = 'success') - interval '1 day',
             now() - make_interval(days => ${floorDays})))`
}

async function staleSignalSlices(db: Db, opts: SignalOpts): Promise<StaleSlice[]> {
  const rows = await db.execute<StaleSlice>(sql`
    WITH writes AS (
      ${sourceWritesSql({ since: opts.since })}
    ), cand AS (
      SELECT day, tool, MAX(w) AS w FROM writes GROUP BY day, tool
    )
    SELECT (c.day)::text AS day, c.tool AS tool FROM cand c
    WHERE NOT EXISTS (
      SELECT 1 FROM usage_rollup_slice s
      WHERE s.day = c.day AND s.tool IN (c.tool, ${ALL_TOOLS})
        AND s.sessions_at >= c.w + interval '1 minute'
    )
    ORDER BY c.tool, c.day
  `)
  return [...rows]
}

async function missingBackfillDays(db: Db): Promise<string[]> {
  const rows = await db.execute<DayRow>(sql`
    SELECT DISTINCT ((u.ts_event AT TIME ZONE 'UTC')::date)::text AS day
    FROM v_complete_usage u
    WHERE u.identity_state IS DISTINCT FROM 'provisional'
      AND NOT EXISTS (
      SELECT 1 FROM usage_rollup_daily r
      WHERE r.day = (u.ts_event AT TIME ZONE 'UTC')::date
    )
    ORDER BY day ASC
  `)
  return [...rows].map((r) => r.day)
}

async function trailingWindowDays(
  db: Db,
  refreshDays: number,
  anchorDayUtc: string | null,
): Promise<string[]> {
  const anchor =
    anchorDayUtc != null ? sql`${anchorDayUtc}::date` : sql`(now() AT TIME ZONE 'UTC')::date`
  const rows = await db.execute<DayRow>(sql`
    SELECT (d::date)::text AS day
    FROM generate_series(
      ${anchor} - ${refreshDays}::int,
      ${anchor},
      interval '1 day'
    ) AS d
  `)
  return [...rows].map((r) => r.day)
}

export const PROVIDER_ARCHIVE_FLOOR = sql`COALESCE(
  (SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date)`

const PROVIDER_ARCHIVE_FLOOR_TS = sql`(${PROVIDER_ARCHIVE_FLOOR}::timestamp AT TIME ZONE 'UTC')`

function chunkScope(chunk: string[], tool: string | null) {
  const dayList = sql.join(
    chunk.map((d) => sql`${d}::date`),
    sql`, `,
  )
  const minDay = chunk[0]!
  const maxDay = chunk[chunk.length - 1]!
  const toolOfView = tool === null ? sql`` : sql`AND u.tool = ${tool}`
  const toolOfRollup = tool === null ? sql`` : sql`AND r.tool = ${tool}`
  return {
    dayList,
    predicate: sql`
    u.ts_event >= (${minDay}::timestamp AT TIME ZONE 'UTC')
      AND u.ts_event < ((${maxDay}::date + 1)::timestamp AT TIME ZONE 'UTC')
      AND (u.ts_event AT TIME ZONE 'UTC')::date IN (SELECT d FROM unnest(ARRAY[${dayList}]) AS d)
      AND u.ts_event >= ${PROVIDER_ARCHIVE_FLOOR_TS}
      ${toolOfView}`,
    owned: sql`r.day IN (SELECT d FROM unnest(ARRAY[${dayList}]) AS d) AND r.day >= ${PROVIDER_ARCHIVE_FLOOR} ${toolOfRollup}`,
  }
}

async function rebuildChunk(db: Db, chunk: string[], tool: string | null): Promise<{ cells: number; changed: number }> {
  const scope = chunkScope(chunk, tool)
  const [row] = [
    ...(await db.execute<{ cells: string; changed: string }>(
      rebuildSliceSql({
        cells: cellsSelect(scope.predicate),
        owned: scope.owned,
        dayList: scope.dayList,
        tool,
        sessionCells: sessionCellsSelect(scope.predicate),
      }),
    )),
  ]
  return { cells: Number(row?.cells ?? 0), changed: Number(row?.changed ?? 0) }
}

function chunksOf(days: string[]): string[][] {
  const out: string[][] = []
  let prevMs = 0
  for (const day of days) {
    const ms = Date.parse(`${day}T00:00:00.000Z`)
    const cur = out[out.length - 1]
    if (cur && cur.length < CHUNK_DAYS && ms - prevMs === 86_400_000) cur.push(day)
    else out.push([day])
    prevMs = ms
  }
  return out
}

async function hasPendingRebuild(db: Db): Promise<boolean> {
  const rows = await db.execute(sql`SELECT 1 FROM usage_rollup_rebuild LIMIT 1`)
  return [...rows].length > 0
}

export async function consumeRefreshRequest(
  tx: { execute: (query: SQL) => PromiseLike<unknown> },
  req: { teammate_id: string; requested_at: string },
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM usage_rollup_refresh
    WHERE teammate_id = ${req.teammate_id}::uuid
      AND requested_at = ${req.requested_at}::timestamptz
  `)
}

export function backfillWholeDays(
  missing: readonly string[],
  signalSlices: readonly { day: string }[],
  limit: number,
): string[] {
  const capped = missing.slice(0, limit)
  return [...new Set([...capped, ...signalSlices.map((slice) => slice.day)])].sort()
}

export interface RollupUnit {
  day: string
  tool: string | null
}

export function planRollupUnits(input: {
  isBackfill: boolean
  missing: readonly string[]
  windowDays: readonly string[]
  signalSlices: readonly RollupUnit[]
  maxChunks: number
}): { units: RollupUnit[]; backfillHasRemainder: boolean } {
  const { isBackfill, missing, windowDays, signalSlices, maxChunks } = input
  const wholeDays = isBackfill
    ? backfillWholeDays(missing, signalSlices, maxChunks * CHUNK_DAYS)
    : [...windowDays].sort()
  const backfillHasRemainder = isBackfill && missing.length > maxChunks * CHUNK_DAYS
  const toolsSignalled = new Map<string, number>()
  for (const slice of signalSlices) toolsSignalled.set(slice.day, (toolsSignalled.get(slice.day) ?? 0) + 1)
  const whole = new Set(wholeDays)
  if (!isBackfill) {
    for (const [day, tools] of toolsSignalled) if (tools >= WHOLE_DAY_AT_TOOLS) whole.add(day)
  }
  const units: RollupUnit[] = [
    ...[...whole].map((day) => ({ day, tool: null })),
    ...(isBackfill ? [] : signalSlices.filter((slice) => !whole.has(slice.day))),
  ].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : (a.tool ?? '').localeCompare(b.tool ?? '')))
  return { units, backfillHasRemainder }
}

export async function drainRefreshQueue(db: Db): Promise<number> {
  const queued = [
    ...(await db.execute<{ teammate_id: string; requested_at: string }>(sql`
      SELECT teammate_id::text AS teammate_id, requested_at::text AS requested_at
      FROM usage_rollup_refresh
      ORDER BY requested_at ASC
      LIMIT ${MAX_REFRESH_PER_RUN}
    `)),
  ]
  for (const req of queued) {
    const standIns = sql`(
      SELECT s.id FROM teammate t
        JOIN teammate s ON lower(s.email) = lower(t.email) AND s.provisional
       WHERE t.id = ${req.teammate_id}::uuid AND NOT t.provisional
    )`
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        DELETE FROM usage_rollup_daily
         WHERE (teammate_id = ${req.teammate_id}::uuid OR teammate_id IN ${standIns})
           AND day >= ${PROVIDER_ARCHIVE_FLOOR}
      `)
      await tx.execute(
        upsertFromCells(
          cellsSelect(sql`(u.teammate_id = ${req.teammate_id}::uuid OR u.teammate_id IN ${standIns})
            AND u.ts_event >= ${PROVIDER_ARCHIVE_FLOOR_TS}`),
        ),
      )
      await restateSessionsForPeople(tx, {
        owned: sql`(teammate_id = ${req.teammate_id}::uuid OR teammate_id IN ${standIns})
          AND day >= ${PROVIDER_ARCHIVE_FLOOR}`,
        cellsPredicate: sql`(u.teammate_id = ${req.teammate_id}::uuid OR u.teammate_id IN ${standIns})
          AND u.ts_event >= ${PROVIDER_ARCHIVE_FLOOR_TS}`,
      })
      await consumeRefreshRequest(tx, req)
    })
  }
  return queued.length
}

interface RebuildRequest extends Record<string, unknown> {
  id: string
  generation: string
  people: string[] | null
  first_day: string
  last_day: string
  tool: string | null
}

async function drainRebuildRequests(
  db: Db,
  budget: { chunks: number },
): Promise<{ drained: number; cells: number; changed: number }> {
  const requests = [
    ...(await db.execute<RebuildRequest>(sql`
      SELECT id::text AS id, generation::text AS generation, people::text[] AS people,
             first_day::text AS first_day, last_day::text AS last_day, tool
        FROM usage_rollup_rebuild
       ORDER BY requested_at ASC, id ASC
       LIMIT ${MAX_REBUILDS_PER_RUN}
    `)),
  ]
  let drained = 0
  let cells = 0
  let changed = 0
  for (const req of requests) {
    if (budget.chunks <= 0) break
    const clear = sql`
      DELETE FROM usage_rollup_rebuild
       WHERE id = ${req.id}::bigint AND generation = ${req.generation}::bigint
      RETURNING 1`

    if (req.people !== null && req.people.length <= REBUILD_PEOPLE_SWITCH) {
      const people = sql`(
        SELECT p::uuid AS id FROM unnest(${sql.param(req.people)}::text[]) AS p
        UNION
        SELECT s.id FROM teammate t
          JOIN teammate s ON lower(s.email) = lower(t.email) AND s.provisional
         WHERE t.id = ANY(${sql.param(req.people)}::uuid[]) AND NOT t.provisional
      )`
      const toolOfView = req.tool === null ? sql`` : sql`AND u.tool = ${req.tool}`
      const toolOfRollup = req.tool === null ? sql`` : sql`AND tool = ${req.tool}`
      await db.transaction(async (tx) => {
        const gone = await tx.execute(sql`
          DELETE FROM usage_rollup_daily
           WHERE teammate_id IN (SELECT id FROM ${people} AS who)
             AND day >= ${req.first_day}::date AND day <= ${req.last_day}::date
             AND day >= ${PROVIDER_ARCHIVE_FLOOR}
             ${toolOfRollup}
          RETURNING 1`)
        const ins = await tx.execute<{ n: string }>(
          upsertFromCells(
            cellsSelect(sql`
              u.teammate_id IN (SELECT id FROM ${people} AS who)
              AND u.ts_event >= (${req.first_day}::timestamp AT TIME ZONE 'UTC')
              AND u.ts_event < ((${req.last_day}::date + 1)::timestamp AT TIME ZONE 'UTC')
              AND u.ts_event >= ${PROVIDER_ARCHIVE_FLOOR_TS}
              ${toolOfView}`),
          ),
        )
        await restateSessionsForPeople(tx, {
          owned: sql`teammate_id IN (SELECT id FROM ${people} AS who)
            AND day >= ${req.first_day}::date AND day <= ${req.last_day}::date
            AND day >= ${PROVIDER_ARCHIVE_FLOOR}
            ${toolOfRollup}`,
          cellsPredicate: sql`
            u.teammate_id IN (SELECT id FROM ${people} AS who)
            AND u.ts_event >= (${req.first_day}::timestamp AT TIME ZONE 'UTC')
            AND u.ts_event < ((${req.last_day}::date + 1)::timestamp AT TIME ZONE 'UTC')
            AND u.ts_event >= ${PROVIDER_ARCHIVE_FLOOR_TS}
            ${toolOfView}`,
        })
        const n = Number([...ins][0]?.n ?? 0)
        cells += n
        changed += n + [...gone].length
        if ([...(await tx.execute(clear))].length > 0) drained += 1
      })
      budget.chunks -= 1
      continue
    }

    const [picked] = [
      ...(await db.execute<{ first_day: string; last_day: string; tool: string | null }>(sql`
        UPDATE usage_rollup_rebuild SET rewind_day = NULL
         WHERE id = ${req.id}::bigint
        RETURNING first_day::text AS first_day, last_day::text AS last_day, tool
      `)),
    ]
    if (!picked) continue
    const days = [
      ...(await db.execute<DayRow>(sql`
        SELECT (d::date)::text AS day
          FROM generate_series(${picked.first_day}::date, ${picked.last_day}::date, interval '1 day') AS d
         ORDER BY d
         LIMIT ${budget.chunks * CHUNK_DAYS}
      `)),
    ].map((r) => r.day)
    let through: string | null = null
    for (const chunk of chunksOf(days)) {
      const res = await rebuildChunk(db, chunk, picked.tool)
      cells += res.cells
      changed += res.changed
      budget.chunks -= 1
      through = chunk[chunk.length - 1]!
    }
    if (through === null) continue
    const [settled] = [
      ...(await db.execute<{ finished: boolean }>(sql`
        WITH cur AS (
          SELECT id, last_day,
                 LEAST(${through}::date + 1, COALESCE(rewind_day, ${through}::date + 1)) AS next_day
            FROM usage_rollup_rebuild WHERE id = ${req.id}::bigint
             FOR UPDATE
        ), finished AS (
          DELETE FROM usage_rollup_rebuild r USING cur
           WHERE r.id = cur.id AND cur.next_day > cur.last_day
          RETURNING 1
        ), moved AS (
          UPDATE usage_rollup_rebuild r SET first_day = cur.next_day, rewind_day = NULL
            FROM cur
           WHERE r.id = cur.id AND cur.next_day <= cur.last_day
          RETURNING 1
        )
        SELECT EXISTS (SELECT 1 FROM finished) AS finished
      `)),
    ]
    if (settled?.finished) drained += 1
  }
  return { drained, cells, changed }
}

export async function runUsageRollup(
  db: Db,
  opts: {
    refreshDays?: number
    retagLookbackDays?: number
    maxChunksPerRun?: number
    forceWide?: boolean
    wideHourUtc?: number
  } = {},
): Promise<UsageRollupResult> {
  const startedAt = Date.now()
  const partitionsResult = await partitionsStep(db)
  const retagLookbackDays = opts.retagLookbackDays ?? DEFAULT_RETAG_LOOKBACK_DAYS
  const maxChunks = opts.maxChunksPerRun ?? MAX_CHUNKS_PER_RUN

  const isBackfill = await isBackfillMode(db)
  const signalSlices = await staleSignalSlices(db, { since: rollupLookbackSinceSql(retagLookbackDays) })

  let wide = false
  let todayUtc: string | null = null
  if (!isBackfill && opts.refreshDays == null) {
    const gate = await resolveWideGate(db, opts.wideHourUtc ?? WIDE_HOUR_UTC)
    todayUtc = gate.todayUtc
    wide = opts.forceWide === true || gate.wide
  }

  const missing = isBackfill ? await missingBackfillDays(db) : []
  const windowDays = isBackfill
    ? []
    : await trailingWindowDays(db, opts.refreshDays ?? (wide ? REFRESH_DAYS : NARROW_REFRESH_DAYS), todayUtc)
  const plan = planRollupUnits({ isBackfill, missing, windowDays, signalSlices, maxChunks })
  let backfillHasRemainder = plan.backfillHasRemainder
  const units = plan.units

  const reserved = !isBackfill && maxChunks > 1 && (await hasPendingRebuild(db)) ? 1 : 0
  let taken = units.slice(0, maxChunks * CHUNK_DAYS)
  let toGive = taken.length - (maxChunks - reserved) * CHUNK_DAYS
  if (toGive > 0) {
    const windowDay = new Set(windowDays)
    taken = taken
      .reverse()
      .filter((unit) => {
        if (toGive <= 0 || (unit.tool === null && windowDay.has(unit.day))) return true
        toGive -= 1
        return false
      })
      .reverse()
  }
  const leavesSlices = !isBackfill && units.length > taken.length
  if (isBackfill && units.length > taken.length) {
    backfillHasRemainder = true
  }
  const daysByTool = new Map<string | null, string[]>()
  for (const unit of taken) {
    const days = daysByTool.get(unit.tool)
    if (days) days.push(unit.day)
    else daysByTool.set(unit.tool, [unit.day])
  }
  const ran: Array<{ days: string[]; tool: string | null }> = [...daysByTool.entries()].flatMap(([tool, days]) =>
    chunksOf(days).map((chunk) => ({ days: chunk, tool })),
  )

  let cells = 0
  let cellsChanged = 0
  let daysRecomputed = 0
  let slicesRecomputed = 0
  for (const unit of ran) {
    const res = await rebuildChunk(db, unit.days, unit.tool)
    cells += res.cells
    cellsChanged += res.changed
    if (unit.tool === null) daysRecomputed += unit.days.length
    else slicesRecomputed += unit.days.length
  }

  await registerTools(db, [...new Set(taken.map((unit) => unit.day))])

  if (wide && todayUtc != null) {
    const ranWhole = new Set(ran.filter((u) => u.tool === null).flatMap((u) => u.days))
    if (windowDays.every((d) => ranWhole.has(d))) {
      await db.execute(sql`
        INSERT INTO kv_store (mount, key, value)
        VALUES ('usage-rollup', 'wide-through', ${todayUtc}), ('usage-rollup', ${WIDE_DAYS_KEY}, ${String(REFRESH_DAYS)})
        ON CONFLICT (mount, key)
        DO UPDATE SET value = EXCLUDED.value, updated_at = now()
      `)
    }
  }

  let analyzedLanes = false
  if (wide) {
    try {
      await db.execute(sql`SELECT analyze_partitioned_lanes()`)
      analyzedLanes = true
    } catch (err) {
      console.warn('[usage-rollup] analyze_partitioned_lanes failed:', err instanceof Error ? err.message : String(err))
    }
  }

  const refreshedTeammates = isBackfill ? 0 : await drainRefreshQueue(db)
  const rebuilds = isBackfill
    ? { drained: 0, cells: 0, changed: 0 }
    :
      await drainRebuildRequests(db, { chunks: Math.max(0, maxChunks - Math.ceil(taken.length / CHUNK_DAYS)) })
  cells += rebuilds.cells
  cellsChanged += rebuilds.changed

  const unitPlacementMoves = await markPlacementMoves(db)
  const unit = await drainUnitDirty(db, { deadline: startedAt + UNIT_DRAIN_DEADLINE_MS })
  // why(invariant): billed months stay marked dirty when this fails and the next run retries them, so it must not stop the usage cells
  let billed: BilledUnitRollupResult = { placementMoves: 0, microsoftMarked: 0, coverageDaysRecorded: 0, rebuilt: [], remaining: true }
  let billedFailure: string | undefined
  try {
    billed = await runBilledUnitRollup(db, { now: new Date(startedAt), deadline: startedAt + BILLED_DRAIN_DEADLINE_MS })
  } catch (err) {
    billedFailure = `Business Unit totals of the bills: ${failureClass(err)}`
    console.warn('[usage-rollup] billed unit rollup failed:', err instanceof Error ? err.message : String(err))
  }
  // why(invariant): alerts never fire on incomplete inputs; a failed billed rebuild or months still queued mean the stored amounts are stale
  if (!billed.remaining) await evaluateBudgetAlerts(db as never, new Date(startedAt))

  if (!isBackfill) {
    await (leavesSlices
      ? db.execute(sql`
          INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${SLICES_DEFERRED_KEY}, now()::text)
          ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`)
      : db.execute(sql`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = ${SLICES_DEFERRED_KEY}`))
  }

  const backfillComplete = !(isBackfill && backfillHasRemainder)
  if (isBackfill && backfillComplete) {
    await db.execute(sql`
      INSERT INTO kv_store (mount, key, value)
      VALUES ('usage-rollup', 'backfill-complete', now()::text)
      ON CONFLICT (mount, key) DO NOTHING
    `)
  }

  return {
    mode: isBackfill ? 'backfill' : 'incremental',
    daysRecomputed,
    slicesRecomputed,
    cells,
    cellsChanged,
    refreshedTeammates,
    rebuildsDrained: rebuilds.drained,
    unitPlacementMoves,
    unitSlicesSummed: unit.slices,
    unitSlicesRemaining: unit.remaining,
    billedMonthsRebuilt: billed.rebuilt.length,
    billedMonthsRemaining: billed.remaining,
    backfillComplete,
    slicesDeferred: units.length > taken.length,
    wide,
    ...partitionsResult,
    analyzedLanes,
    partsFailed: billedFailure ? 1 : 0,
    firstPartFailure: billedFailure,
  }
}
