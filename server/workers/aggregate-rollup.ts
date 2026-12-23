import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { advanceCopilotInputHandoff, finishCopilotInputStretch } from '../usage/copilot-fresh-input'

type Db = PostgresJsDatabase<typeof schema>

const DEFAULT_LOOKBACK_DAYS = 2
export const DEFAULT_BACKFILL_DAYS = 90
const CHUNK_DAYS = 10

export interface AggregateRollupResult {
  mode: 'incremental' | 'backfill'
  daysRecomputed: number
  teammateCells: number
  projectCells: number
  rollupCells: number
  sessionCells: number
  backfillComplete: boolean
}

interface DayRow extends Record<string, unknown> {
  day: string
}

// why(invariant): the totals come first, in a rollup of their own, so a run cut off at its time limit has always worked out its own days. A correction step that fails, or a corrected stretch that cannot be recomputed, is logged and tried again on the next run.
export async function runScheduledAggregateRollup(
  db: Db,
  steps: { advance: typeof advanceCopilotInputHandoff; rollup: typeof runAggregateRollup } = { advance: advanceCopilotInputHandoff, rollup: runAggregateRollup },
): Promise<AggregateRollupResult> {
  const result = await steps.rollup(db)
  try {
    const { recompute } = await steps.advance(db)
    if (recompute) {
      await steps.rollup(db, { onlyDays: recompute })
      await finishCopilotInputStretch(db, recompute)
    }
  } catch (err) {
    console.error('[aggregate-rollup] the Copilot input correction failed', { error: err instanceof Error ? err.message : String(err) })
  }
  return result
}

export async function runAggregateRollup(
  db: Db,
  opts: {
    lookbackDays?: number
    backfillDays?: number
    freezeFloorDays?: number | null
    onlyDays?: { from: string; before: string }
  } = {},
): Promise<AggregateRollupResult> {
  const lookbackDays = opts.lookbackDays ?? DEFAULT_LOOKBACK_DAYS
  const backfillDays = opts.backfillDays ?? DEFAULT_BACKFILL_DAYS

  const freezeFloorDays =
    opts.freezeFloorDays ??
    (process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS ? Number(process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS) : null)
  const floorPredicate =
    freezeFloorDays != null && Number.isFinite(freezeFloorDays)
      ? sql`AND (ar.ts_event AT TIME ZONE 'UTC')::date > ((now() AT TIME ZONE 'UTC')::date - ${freezeFloorDays}::int)`
      : sql``

  const priorComplete = await db.execute<{ ok: number }>(sql`
    SELECT 1 AS ok FROM worker_run
    WHERE worker_name = 'aggregate-rollup' AND status = 'success'
      AND (result->>'backfillComplete') = 'true'
    LIMIT 1
  `)
  const isBackfill = [...priorComplete].length === 0

  let windowDays = backfillDays
  if (!isBackfill) {
    const [last] = await db.execute<{ days: string | null }>(sql`
      SELECT (EXTRACT(EPOCH FROM (now() - MAX(started_at))) / 86400.0)::text AS days
      FROM worker_run WHERE worker_name = 'aggregate-rollup' AND status = 'success'
    `)
    const sinceDays = last?.days != null ? Math.ceil(Number(last.days)) + 1 : lookbackDays
    windowDays = Math.max(lookbackDays, sinceDays)
  }

  const dayRows = opts.onlyDays
    ? await db.execute<DayRow>(sql`
        SELECT DISTINCT ((ar.ts_event AT TIME ZONE 'UTC')::date)::text AS day
        FROM attribution_record ar
        WHERE ar.ts_event >= (${opts.onlyDays.from}::timestamp AT TIME ZONE 'UTC')
          AND ar.ts_event < (${opts.onlyDays.before}::timestamp AT TIME ZONE 'UTC')
        ${floorPredicate}
      `)
    : isBackfill
    ? await db.execute<DayRow>(sql`
        SELECT DISTINCT ((ar.ts_event AT TIME ZONE 'UTC')::date)::text AS day
        FROM attribution_record ar
        WHERE ar.ts_event >= now() - make_interval(days => ${windowDays})
        ${floorPredicate}
      `)
    : await db.execute<DayRow>(sql`
        SELECT DISTINCT ((ar.ts_event AT TIME ZONE 'UTC')::date)::text AS day
        FROM attribution_record ar
        WHERE ar.ts_recorded >= now() - make_interval(days => ${windowDays})
        ${floorPredicate}
      `)
  const days = [...dayRows].map((r) => r.day).sort()
  if (days.length === 0) {
    return {
      mode: isBackfill ? 'backfill' : 'incremental',
      daysRecomputed: 0,
      teammateCells: 0,
      projectCells: 0,
      rollupCells: 0,
      sessionCells: 0,
      backfillComplete: true,
    }
  }

  const recomputeChunk = async (
    scope: 'teammate' | 'project',
    chunk: string[],
  ): Promise<number> => {
    const dayList = sql.join(
      chunk.map((d) => sql`${d}::date`),
      sql`, `,
    )
    // why(perf): sargable ts_event range over the chunk's day-span so the scan uses the ts_event index, not the ::date expression.
    const minDay = chunk[0]!
    const maxDay = chunk[chunk.length - 1]!
    const scopeId = scope === 'teammate' ? sql`ar.teammate_id` : sql`ar.project_id`
    const scopeFilter = scope === 'project' ? sql`AND ar.project_id IS NOT NULL` : sql``
    let written = 0
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        DELETE FROM attribution_aggregate
        WHERE scope_type = ${scope}
          AND period_kind = 'day'
          AND period_start IN (
            SELECT (d::timestamp AT TIME ZONE 'UTC') FROM unnest(ARRAY[${dayList}]) AS d
          )
      `)
      const ins = await tx.execute<{ n: string }>(sql`
        WITH cells AS (
          SELECT
            ${scopeId} AS scope_id,
            (ar.ts_event AT TIME ZONE 'UTC')::date AS day,
            ar.tool,
            ar.model,
            ar.token_type,
            ar.query_source,
            SUM(ar.tokens) AS total_tokens,
            SUM(ar.cost_usd) AS total_cost_usd,
            COALESCE(SUM(ar.cost_usd) FILTER (WHERE ar.fidelity_tier = 'tier-2'), 0) AS advisory_cost_usd,
            COUNT(*) AS record_count
          FROM attribution_record ar
          WHERE ar.ts_event >= (${minDay}::timestamp AT TIME ZONE 'UTC')
            AND ar.ts_event < ((${maxDay}::date + 1)::timestamp AT TIME ZONE 'UTC')
            AND (ar.ts_event AT TIME ZONE 'UTC')::date IN (
              SELECT d FROM unnest(ARRAY[${dayList}]) AS d
            )
            ${scopeFilter}
          GROUP BY ${scopeId}, (ar.ts_event AT TIME ZONE 'UTC')::date,
                   ar.tool, ar.model, ar.token_type, ar.query_source
        ), inserted AS (
          INSERT INTO attribution_aggregate
            (scope_type, scope_id, period_start, period_end, period_kind,
             tool, model, token_type, query_source,
             total_tokens, total_cost_usd, advisory_cost_usd, record_count, refresh_at)
          SELECT ${scope}, scope_id,
                 (day::timestamp AT TIME ZONE 'UTC'),
                 ((day + 1)::timestamp AT TIME ZONE 'UTC'),
                 'day', tool, model, token_type, query_source,
                 total_tokens, total_cost_usd, advisory_cost_usd, record_count, now()
          FROM cells
          ON CONFLICT (scope_type, scope_id, period_start, period_end, tool, model, token_type,
                       COALESCE(query_source, ''))
          DO UPDATE SET
            total_tokens = EXCLUDED.total_tokens,
            total_cost_usd = EXCLUDED.total_cost_usd,
            advisory_cost_usd = EXCLUDED.advisory_cost_usd,
            record_count = EXCLUDED.record_count,
            refresh_at = now()
          RETURNING 1
        )
        SELECT COUNT(*)::text AS n FROM inserted
      `)
      written = Number([...ins][0]?.n ?? 0)
    })
    return written
  }

  const SENTINEL = '00000000-0000-0000-0000-000000000000'
  const recomputeRollupChunk = async (chunk: string[]): Promise<{ rollup: number; session: number }> => {
    const dayList = sql.join(
      chunk.map((d) => sql`${d}::date`),
      sql`, `,
    )
    const minDay = chunk[0]!
    const maxDay = chunk[chunk.length - 1]!
    const tsRange = (alias: string): ReturnType<typeof sql> => sql`
      ${sql.raw(alias)}.ts_event >= (${minDay}::timestamp AT TIME ZONE 'UTC')
        AND ${sql.raw(alias)}.ts_event < ((${maxDay}::date + 1)::timestamp AT TIME ZONE 'UTC')
        AND (${sql.raw(alias)}.ts_event AT TIME ZONE 'UTC')::date IN (SELECT d FROM unnest(ARRAY[${dayList}]) AS d)`
    const dayPredicate = sql`period_start IN (SELECT (d::timestamp AT TIME ZONE 'UTC') FROM unnest(ARRAY[${dayList}]) AS d)`
    let rollup = 0
    let session = 0
    await db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM spend_rollup_daily WHERE ${dayPredicate}`)
      const insR = await tx.execute<{ n: string }>(sql`
        WITH cells AS (
          SELECT (ar.ts_event AT TIME ZONE 'UTC')::date AS day,
                 ar.project_id, ar.teammate_id, ar.region_id, ar.org_unit_id, ar.cost_owning_unit_id,
                 ar.tool, ar.model, ar.token_type, ar.activity, ar.query_source,
                 SUM(ar.tokens) AS total_tokens,
                 SUM(ar.cost_usd) AS total_cost_usd,
                 COALESCE(SUM(ar.cost_usd) FILTER (WHERE ar.cost_basis = 'telemetry-only'), 0) AS indicative_cost_usd,
                 COUNT(*) AS record_count
          FROM attribution_record ar
          WHERE ${tsRange('ar')}
          GROUP BY day, ar.project_id, ar.teammate_id, ar.region_id, ar.org_unit_id,
                   ar.cost_owning_unit_id, ar.tool, ar.model, ar.token_type, ar.activity, ar.query_source
        ), inserted AS (
          INSERT INTO spend_rollup_daily
            (period_start, project_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
             tool, model, token_type, activity, query_source,
             total_tokens, total_cost_usd, indicative_cost_usd, record_count, refresh_at)
          SELECT (day::timestamp AT TIME ZONE 'UTC'), project_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id,
                 tool, model, token_type, activity, query_source,
                 total_tokens, total_cost_usd, indicative_cost_usd, record_count, now()
          FROM cells
          ON CONFLICT (period_start, COALESCE(project_id, ${SENTINEL}::uuid), teammate_id, region_id, org_unit_id,
                       COALESCE(cost_owning_unit_id, ${SENTINEL}::uuid), tool, model, token_type,
                       COALESCE(activity, ''), COALESCE(query_source, ''))
          DO UPDATE SET total_tokens = EXCLUDED.total_tokens, total_cost_usd = EXCLUDED.total_cost_usd,
                        indicative_cost_usd = EXCLUDED.indicative_cost_usd, record_count = EXCLUDED.record_count,
                        refresh_at = now()
          RETURNING 1
        )
        SELECT COUNT(*)::text AS n FROM inserted
      `)
      rollup = Number([...insR][0]?.n ?? 0)

      await tx.execute(sql`DELETE FROM spend_session_daily WHERE ${dayPredicate}`)
      const insS = await tx.execute<{ n: string }>(sql`
        WITH cells AS (
          SELECT (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.teammate_id, ar.project_id,
                 COUNT(DISTINCT COALESCE(ar.claude_session_id, ar.instance_id::text)) AS distinct_session_count
          FROM attribution_record ar
          WHERE ${tsRange('ar')}
          GROUP BY day, ar.teammate_id, ar.project_id
        ), inserted AS (
          INSERT INTO spend_session_daily (period_start, teammate_id, project_id, distinct_session_count, refresh_at)
          SELECT (day::timestamp AT TIME ZONE 'UTC'), teammate_id, project_id, distinct_session_count, now()
          FROM cells
          ON CONFLICT (period_start, teammate_id, COALESCE(project_id, ${SENTINEL}::uuid))
          DO UPDATE SET distinct_session_count = EXCLUDED.distinct_session_count, refresh_at = now()
          RETURNING 1
        )
        SELECT COUNT(*)::text AS n FROM inserted
      `)
      session = Number([...insS][0]?.n ?? 0)
    })
    return { rollup, session }
  }

  const chunks: string[][] = []
  for (let i = 0; i < days.length; i += CHUNK_DAYS) {
    chunks.push(days.slice(i, i + CHUNK_DAYS))
  }
  let teammateCells = 0
  let projectCells = 0
  let rollupCells = 0
  let sessionCells = 0
  for (const chunk of chunks) {
    teammateCells += await recomputeChunk('teammate', chunk)
    projectCells += await recomputeChunk('project', chunk)
    const r = await recomputeRollupChunk(chunk)
    rollupCells += r.rollup
    sessionCells += r.session
  }

  return {
    mode: isBackfill ? 'backfill' : 'incremental',
    daysRecomputed: days.length,
    teammateCells,
    projectCells,
    rollupCells,
    sessionCells,
    backfillComplete: true,
  }
}
