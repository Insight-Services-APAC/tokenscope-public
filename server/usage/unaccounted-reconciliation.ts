import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { INGEST_ONLY_USAGE_TOOLS } from '../../shared/usage/surface'
import { laneListSql } from '../../shared/usage/vendor'
import { COPILOT_AGENT_TOOL, COPILOT_CLI_TOOL } from '../../shared/usage/github-surface'
import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { corroboratedOtelDaily } from './corroborated-otel'
import { breaksUsageDownSql } from '../db/person-facts'
import { sweepStaleDismissals } from '../utils/stale-dismissals'
import { M365_TOOL } from '../m365/people'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from './provider-retention'
import { autoClassificationOn } from './auto-placement'
import { rebuildSpanWhereAssigned } from './own-choice'
import { COPILOT_BILLING_COST_TYPE_PREFIX } from '../workers/copilot-model-money'

type Db = PostgresJsDatabase<typeof schema>

// why(provider): the GitHub tools reach this worker through v_copilot_surface_daily, one row per surface; every other tool is one interactive row from v_teammate_usage_daily.
const SURFACE_VIEW_TOOLS: readonly string[] = [COPILOT_CLI_TOOL, COPILOT_AGENT_TOOL]

// why(provider): Codex remainders are backed by workspace facts and maintained by OpenAI reconciliation.
const LEGACY_VIEW_EXCLUDED_TOOLS = [...INGEST_ONLY_USAGE_TOOLS, CODEX_TOOL]

// why(invariant): a stored row is backed by a provider day only for its own surface, so a code-review row survives its day's interactive row going away and the reverse.
// why(perf): the two views are never joined in one statement: a plain tool is checked against v_teammate_usage_daily alone (the shape that was fast before the split) and a Copilot tool against v_copilot_surface_daily alone, each as its own statement, so every anti-join is one simple hash over one view and no OR or UNION forces the planner to guess.
function providerDayBacks(alias: string, viewWindow: ReturnType<typeof sql>, copilot: boolean) {
  const row = sql.raw(alias)
  if (copilot) {
    return sql`EXISTS (
      SELECT 1 FROM v_copilot_surface_daily v
      WHERE v.teammate_id = ${row}.teammate_id AND v.day = ${row}.day AND v.tool = ${row}.tool AND v.surface = ${row}.surface
        AND v.tool NOT IN (${laneListSql(LEGACY_VIEW_EXCLUDED_TOOLS)})
        ${viewWindow}
    )`
  }
  return sql`EXISTS (
    SELECT 1 FROM v_teammate_usage_daily v
    WHERE v.teammate_id = ${row}.teammate_id AND v.day = ${row}.day AND v.tool = ${row}.tool
      AND v.tool NOT IN (${laneListSql(LEGACY_VIEW_EXCLUDED_TOOLS)})
      ${viewWindow}
  )`
}

export interface ReconcileUnaccountedOptions {
  startDate: string
  endDate: string
  teammateId?: string
  sweepDismissals?: boolean
}

export interface ReconcileUnaccountedResult {
  rowsUpserted: number
  recordsWithDelta: number
  totalUnaccountedUsd: number
  staleDismissalsReturned: number
  staleSessionDismissalsReturned: number
  staleDismissalsMissingSnapshot: number
}

interface DefaultPlacedRow extends Record<string, unknown> {
  teammate_id: string
  day: string
}

// why(invariant): Copilot's repo billing is per organisation, never per person, so a Copilot provider day nobody placed goes to the person's own default Copilot project, with basis default-project; only a person's own choice of default, only while the organisation switch is effective, only into a project they belong to, and never over a person's tag, a dismissal or a closed month.
export async function placeCopilotDaysInDefaultProject(
  tx: Db,
  opts: { startDate: string; endDate: string; teammateId?: string },
): Promise<void> {
  const teammateSql = opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``
  const openMonth = sql`NOT EXISTS (
           SELECT 1 FROM reporting_snapshot rs
            WHERE rs.period_month = date_trunc('month', u.day)::date AND rs.closed_at IS NOT NULL)`
  // why(invariant): a change of default, membership or switch is not tied to the source window, and months close in any order, so every open month is re-read: no day bound, each row checked against its own month (openMonth).
  const regions = await tx.execute<{ region_id: string }>(sql`
    SELECT DISTINCT u.region_id::text AS region_id
      FROM unaccounted_usage u
     WHERE u.tool IN (${laneListSql(SURFACE_VIEW_TOOLS)})
       ${teammateSql}
       AND (u.project_basis = 'default-project'
            OR (u.project_id IS NULL AND u.project_basis IS NULL AND u.dismissed_at IS NULL
                AND EXISTS (SELECT 1 FROM copilot_default_project d WHERE d.teammate_id = u.teammate_id)))`)
  if (regions.length === 0) return
  const [clock] = await tx.execute<{ now_s: string }>(sql`SELECT floor(extract(epoch FROM now()))::text AS now_s`)
  const nowSeconds = Number(clock?.now_s)
  for (const { region_id: regionId } of regions) {
    const on = await autoClassificationOn(tx as never, regionId, nowSeconds)
    // why(invariant): a default-project day follows the setting while its month is open: it goes back to waiting when the person changed or cleared their default, left the project, the project ended before the day, or the organisation switch is off; a person's tag or dismissal is never touched (only this basis is released), and the step below places it again on the current default. Membership is read now, not on the day, as a person's own tag is checked (own-choice), so leaving releases the open month's days.
    const released = await tx.execute<DefaultPlacedRow>(sql`
      UPDATE unaccounted_usage u
         SET project_id = NULL, project_basis = NULL, computed_at = now()
       WHERE u.project_basis = 'default-project'
         AND u.region_id = ${regionId}::uuid
         AND u.tool IN (${laneListSql(SURFACE_VIEW_TOOLS)})
         ${teammateSql}
         AND ${openMonth}
         AND (${!on}
              OR NOT EXISTS (
                SELECT 1 FROM copilot_default_project d
                  JOIN project p ON p.id = d.project_id
                 WHERE d.teammate_id = u.teammate_id AND d.project_id = u.project_id
                   AND (p.end_date IS NULL OR (u.day::timestamp AT TIME ZONE 'UTC') < p.end_date))
              OR NOT EXISTS (
                SELECT 1 FROM project_assignment pa
                 WHERE pa.project_id = u.project_id AND pa.teammate_id = u.teammate_id AND pa.effective @> now()))
      RETURNING u.teammate_id::text AS teammate_id, u.day::text AS day`)
    const placed = !on
      ? []
      : await tx.execute<DefaultPlacedRow>(sql`
      UPDATE unaccounted_usage u
         SET project_id = d.project_id, project_basis = 'default-project', computed_at = now()
        FROM copilot_default_project d
        JOIN project p ON p.id = d.project_id
       WHERE d.teammate_id = u.teammate_id
         AND u.region_id = ${regionId}::uuid
         AND u.tool IN (${laneListSql(SURFACE_VIEW_TOOLS)})
         ${teammateSql}
         AND u.project_id IS NULL AND u.project_basis IS NULL AND u.dismissed_at IS NULL
         AND (p.end_date IS NULL OR (u.day::timestamp AT TIME ZONE 'UTC') < p.end_date)
         AND EXISTS (
           SELECT 1 FROM project_assignment pa
            WHERE pa.project_id = d.project_id AND pa.teammate_id = d.teammate_id AND pa.effective @> now())
         AND ${openMonth}
      RETURNING u.teammate_id::text AS teammate_id, u.day::text AS day`)
    const byPerson = new Map<string, Set<string>>()
    for (const r of [...released, ...placed]) {
      byPerson.set(r.teammate_id, (byPerson.get(r.teammate_id) ?? new Set()).add(r.day))
    }
    for (const [teammateId, days] of byPerson) await rebuildSpanWhereAssigned(tx as never, teammateId, [...days])
  }
}

export async function reconcileUnaccountedUsage(
  db: Db,
  requested: ReconcileUnaccountedOptions,
): Promise<ReconcileUnaccountedResult> {
  const nothing: ReconcileUnaccountedResult = {
    rowsUpserted: 0,
    recordsWithDelta: 0,
    totalUnaccountedUsd: 0,
    staleDismissalsReturned: 0,
    staleSessionDismissalsReturned: 0,
    staleDismissalsMissingSnapshot: 0,
  }
  let opts: ReconcileUnaccountedOptions = requested
  let teammateFilter = sql``
  let teammateFilterOtel = sql``

  const rows = await db.transaction(async (tx) => {
    // why(invariant): the lock is taken before the floor is read, so a retirement either finished first (its floor is seen here) or waits for this run; every statement below uses this floor.
    await tx.execute(sql`LOCK TABLE unaccounted_usage IN ROW EXCLUSIVE MODE`)
    const [floorRow] = [
      ...(await tx.execute<{ floor: string | null }>(
        sql`SELECT (${PROVIDER_ARCHIVE_FLOOR_SQL})::text AS floor`,
      )),
    ]
    const floor = floorRow?.floor && floorRow.floor !== '-infinity' ? floorRow.floor : null
    opts =
      floor !== null && requested.startDate < floor ? { ...requested, startDate: floor } : requested
    if (opts.startDate > opts.endDate) return null
    teammateFilter = opts.teammateId ? sql`AND teammate_id = ${opts.teammateId}::uuid` : sql``
    teammateFilterOtel = opts.teammateId
      ? sql`AND ar.teammate_id = ${opts.teammateId}::uuid`
      : sql``
    const upserted = await tx.execute<{ id: string }>(sql`
      WITH api AS (
        SELECT teammate_id, day, tool, 'interactive'::text AS surface, NULL::text[] AS surfaces_used,
               usage_usd AS api_usd, COALESCE(tokens, 0) AS api_tokens
        FROM v_teammate_usage_daily
        WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
          AND tool NOT IN (${laneListSql([...LEGACY_VIEW_EXCLUDED_TOOLS, ...SURFACE_VIEW_TOOLS])})
          ${teammateFilter}
        UNION ALL
        SELECT teammate_id, day, tool, surface, surfaces_used, usage_usd AS api_usd, 0::bigint AS api_tokens
        FROM v_copilot_surface_daily
        WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
          AND tool NOT IN (${laneListSql(LEGACY_VIEW_EXCLUDED_TOOLS)})
          ${teammateFilter}
      ),
      otel AS (${corroboratedOtelDaily({
        startExpr: sql`${opts.startDate}::date::timestamptz`,
        endExpr: sql`(${opts.endDate}::date + 1)::timestamptz`,
        extra: teammateFilterOtel,
        withTool: true,
        withTokens: true,
      })})
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, surface, surfaces_used, cost_usd, tokens, source, computed_at,
                                     project_id, activity, project_basis, tagged_at, tagged_by, dismissed_at, dismissed_cost_usd)
      SELECT api.teammate_id, t.region_id, t.org_unit_id, api.day, api.tool, api.surface, api.surfaces_used,
             GREATEST(0, api.api_usd - COALESCE(otel.otel_usd, 0))::numeric(14,6) AS cost_usd,
             GREATEST(0, api.api_tokens - COALESCE(otel.otel_tokens, 0))::bigint AS tokens,
             'api-reconciled', now(),
             inh.project_id, inh.activity, inh.project_basis, inh.tagged_at, inh.tagged_by, inh.dismissed_at, inh.dismissed_cost_usd
      FROM api
      JOIN teammate t ON t.id = api.teammate_id
      -- why(provider): telemetry carries no surface, so it is subtracted from the interactive row only; code review and the coding agent are billed in full.
      LEFT JOIN otel ON otel.teammate_id = api.teammate_id AND otel.day = api.day AND otel.tool = api.tool
                    AND api.surface = 'interactive'
      -- why(invariant): a surface first written beside a day decided before the split inherits that decision once, on insert only, so tagged money does not fall back to untagged; the coding agent is another tool, so it reads the day's CLI / IDE row.
      LEFT JOIN LATERAL (
        SELECT s.project_id, s.activity, s.project_basis, s.tagged_at, s.tagged_by, s.dismissed_at, s.dismissed_cost_usd
          FROM unaccounted_usage s
         WHERE api.surface <> 'interactive'
           AND s.teammate_id = api.teammate_id AND s.day = api.day
           AND s.tool = CASE WHEN api.tool = ${COPILOT_AGENT_TOOL} THEN ${COPILOT_CLI_TOOL} ELSE api.tool END
           AND s.surface = 'interactive' AND s.pre_surface_split
           AND (s.project_id IS NOT NULL OR s.activity IS NOT NULL OR s.dismissed_at IS NOT NULL OR s.project_basis IS NOT DISTINCT FROM 'person-none')
         LIMIT 1
      ) inh ON TRUE
      -- why(invariant): coding-agent days of a closed month stay as they were, so no new row is made there; a row that already exists keeps updating.
      WHERE (${breaksUsageDownSql(sql`t`)}
             AND (api.tool <> ${COPILOT_AGENT_TOOL} OR NOT EXISTS (
               SELECT 1 FROM reporting_snapshot rs
                WHERE rs.period_month = date_trunc('month', api.day)::date AND rs.closed_at IS NOT NULL)))
         OR EXISTS (
           SELECT 1 FROM unaccounted_usage kept
            WHERE kept.teammate_id = api.teammate_id AND kept.day = api.day AND kept.tool = api.tool
         )
      ON CONFLICT (teammate_id, day, tool, surface) DO UPDATE SET
        cost_usd = EXCLUDED.cost_usd,
        tokens = EXCLUDED.tokens,
        surfaces_used = EXCLUDED.surfaces_used,
        computed_at = now()
      -- why(perf): write only when the amount changed: computed_at tells the rollup a day needs rebuilding, so an unchanged rewrite dirties the whole window
      WHERE (unaccounted_usage.cost_usd, unaccounted_usage.tokens, unaccounted_usage.surfaces_used)
        IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.tokens, EXCLUDED.surfaces_used)
      RETURNING id::text AS id
    `)

    // why(perf): state the window and the person on the provider view inside every probe: a condition tied only to the outer row cannot be pushed into the aggregate
    const viewWindow = sql`
            AND v.day >= ${opts.startDate}::date AND v.day <= ${opts.endDate}::date
            ${opts.teammateId ? sql`AND v.teammate_id = ${opts.teammateId}::uuid` : sql``}`
    const parentScope = sql`
      SELECT u.id, u.teammate_id, u.day, u.tool, u.surface, u.cost_usd, u.tokens
      FROM unaccounted_usage u
      WHERE u.day >= ${opts.startDate}::date AND u.day <= ${opts.endDate}::date
        ${opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``}
        -- why(perf): the interactive rows are checked against the day view alone, the shape that was fast before the split.
        AND u.surface = 'interactive'
        AND ${providerDayBacks('u', viewWindow, false)}`
    // why(provider): a code-review or coding-agent row has models too, from the billing items of its own surface, so it is checked against the surface view in its own statement, as its gap reason is.
    const surfaceScope = sql`
      SELECT u.id, u.teammate_id, u.day, u.tool, u.surface, u.cost_usd, u.tokens
      FROM unaccounted_usage u
      WHERE u.day >= ${opts.startDate}::date AND u.day <= ${opts.endDate}::date
        ${opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``}
        AND u.surface <> 'interactive'
        AND ${providerDayBacks('u', viewWindow, true)}`
    for (const scope of [parentScope, surfaceScope]) await tx.execute(sql`
      WITH parent AS (${scope}),
      -- why(perf): carries the parent row with it, so nothing joins parent back by id; the planner guesses a handful of rows on both sides and that join compared every pair
      api_model AS (
        SELECT p.id, p.teammate_id, p.day, p.tool, p.surface, p.cost_usd AS r_usd, p.tokens AS r_tok,
               btrim(f.model) AS model,
               SUM(f.cost_usd) AS api_usd,
               SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
                 FILTER (WHERE f.cost_type IS NULL) AS api_tokens
        FROM parent p
        JOIN provider_usage_fact f
          ON f.teammate_id = p.teammate_id AND f.date = p.day AND f.tool = p.tool
         -- why(provider): GitHub prices each model per surface, so a surface row takes its own surface's billed money and never another's; a costless row (requests, tokens) carries no surface and joins any.
         AND (f.provider <> 'github' OR f.cost_type IS NULL OR f.cost_type = ${COPILOT_BILLING_COST_TYPE_PREFIX} || p.surface)
        WHERE f.model IS NOT NULL
        GROUP BY p.id, p.teammate_id, p.day, p.tool, p.surface, p.cost_usd, p.tokens, btrim(f.model)
      ),
      -- why(provider): telemetry carries no surface, so it is subtracted from the interactive rows only; a surface row reads no telemetry, and scanning it for them timed out at volume.
      otel_model AS (${scope === parentScope ? corroboratedOtelDaily({
        startExpr: sql`${opts.startDate}::date::timestamptz`,
        endExpr: sql`(${opts.endDate}::date + 1)::timestamptz`,
        extra: teammateFilterOtel,
        withTool: true,
        withTokens: true,
        withModel: true,
      }) : sql`SELECT NULL::uuid AS teammate_id, NULL::date AS day, NULL::text AS tool, NULL::text AS model, 0::numeric AS otel_usd, 0::bigint AS otel_tokens WHERE FALSE`}),
      -- why(perf): the provider's and telemetry's cells are stacked and paired by a window, never joined: the planner puts api_model at 1 or 2 rows, and at 1 it chose a nested loop that aggregated the day's telemetry again for every provider row
      -- why(invariant): this is a left join from api_model: otel_model has at most one row a cell, so MAX reads that row, and the telemetry rows are dropped once they have been read
      paired AS (
        SELECT c.id, c.model, c.r_usd, c.r_tok, c.api_usd, c.api_tokens,
               MAX(c.otel_usd) OVER cell AS otel_usd,
               MAX(c.otel_tokens) OVER cell AS otel_tokens
        FROM (
          SELECT a.id, a.teammate_id, a.day, a.tool, a.model, a.r_usd, a.r_tok, a.api_usd, a.api_tokens,
                 NULL::numeric AS otel_usd, NULL::numeric AS otel_tokens
          FROM api_model a
          UNION ALL
          SELECT NULL::uuid, o.teammate_id, o.day, o.tool, o.model, NULL::numeric, NULL::bigint, NULL::numeric, NULL::numeric,
                 o.otel_usd, o.otel_tokens
          FROM otel_model o
        ) c
        WINDOW cell AS (PARTITION BY c.teammate_id, c.day, c.tool, c.model)
      ),
      floored AS (
        SELECT id, model,
               r_usd, r_tok,
               GREATEST(0, COALESCE(api_usd, 0) - COALESCE(otel_usd, 0)) AS f_usd,
               GREATEST(0, COALESCE(api_tokens, 0) - COALESCE(otel_tokens, 0)) AS f_tok
        FROM paired
        WHERE id IS NOT NULL
      ),
      alloc AS (
        SELECT id, model,
               LEAST(f_usd, GREATEST(0, r_usd - COALESCE(SUM(f_usd) OVER w_usd, 0)))::numeric(14, 6) AS cost_usd,
               LEAST(f_tok, GREATEST(0, r_tok - COALESCE(SUM(f_tok) OVER w_tok, 0)))::bigint AS tokens
        FROM floored
        WINDOW w_usd AS (PARTITION BY id ORDER BY f_usd DESC, model ASC
                         ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
               w_tok AS (PARTITION BY id ORDER BY f_tok DESC, model ASC
                         ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
      ),
      wanted AS (
        SELECT id, model, cost_usd, tokens FROM alloc WHERE cost_usd > 0 OR tokens > 0
      ),
      gone AS (
        -- why(perf): EXCEPT is one hash or one sort whatever the estimate; NOT EXISTS looped over every pair when wanted was guessed small, and NOT IN does when it is guessed too big to hash
        DELETE FROM unaccounted_usage_model m
         USING (
           SELECT s.unaccounted_usage_id, s.model
             FROM unaccounted_usage_model s
             JOIN parent p ON p.id = s.unaccounted_usage_id
           EXCEPT
           SELECT w.id, w.model FROM wanted w
         ) stale
         WHERE m.unaccounted_usage_id = stale.unaccounted_usage_id
           AND m.model = stale.model
        RETURNING m.unaccounted_usage_id AS id
      ),
      put AS (
        INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens)
        SELECT id, model, cost_usd, tokens FROM wanted
        ON CONFLICT (unaccounted_usage_id, model) DO UPDATE SET
          cost_usd = EXCLUDED.cost_usd,
          tokens = EXCLUDED.tokens
        WHERE (unaccounted_usage_model.cost_usd, unaccounted_usage_model.tokens)
          IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.tokens)
        RETURNING unaccounted_usage_id AS id
      )
      UPDATE unaccounted_usage u
         SET computed_at = now()
       WHERE u.id IN (SELECT id FROM gone UNION SELECT id FROM put)
         AND u.computed_at IS DISTINCT FROM now()
    `)
    for (const scope of [parentScope, surfaceScope]) {
      await tx.execute(sql`
      WITH parent AS (${scope}),
      reason AS (
        SELECT u.id, CASE
          WHEN EXISTS (SELECT 1 FROM unaccounted_usage_model m WHERE m.unaccounted_usage_id = u.id)
            THEN NULL
          WHEN NOT EXISTS (
            SELECT 1 FROM provider_usage_fact f
            WHERE f.teammate_id = u.teammate_id AND f.date = u.day AND f.tool = u.tool
              AND f.cost_usd IS NOT NULL
          ) THEN 'awaiting-provider-detail'
          WHEN NOT EXISTS (
            SELECT 1 FROM provider_usage_fact f
            WHERE f.teammate_id = u.teammate_id AND f.date = u.day AND f.tool = u.tool
              AND f.cost_usd IS NOT NULL AND f.provider <> 'github'
          ) THEN 'provider-day-grain'
          ELSE NULL
        END AS wanted
        FROM unaccounted_usage u
        JOIN parent p ON p.id = u.id
      )
      UPDATE unaccounted_usage u
         SET model_gap_reason = r.wanted, computed_at = now()
        FROM reason r
       WHERE u.id = r.id AND u.model_gap_reason IS DISTINCT FROM r.wanted
    `)
    }

    // why(invariant): "no project" (person-none) is a decision like a tag, the same predicate the inheritance above reads, so a residual carrying it is zeroed with it kept, not deleted.
    const decided = sql`(u.project_id IS NOT NULL OR u.activity IS NOT NULL OR u.dismissed_at IS NOT NULL OR u.project_basis IS NOT DISTINCT FROM 'person-none')`
    // why(perf): a plain tool and a Copilot tool are swept in separate passes, each against its own view, so neither statement carries a union or an OR of the two.
    const copilotTools = laneListSql(SURFACE_VIEW_TOOLS)
    for (const copilot of [false, true]) {
      const orphanScope = sql`
        u.day >= ${opts.startDate}::date AND u.day <= ${opts.endDate}::date
        ${opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``}
        AND u.tool NOT IN (${M365_TOOL}, ${CODEX_TOOL})
        AND ${copilot ? sql`u.tool IN (${copilotTools})` : sql`u.tool NOT IN (${copilotTools})`}
        AND NOT ${providerDayBacks('u', viewWindow, copilot)}`
      await tx.execute(sql`
        WITH deleted AS (
          DELETE FROM unaccounted_usage u
           WHERE u.cost_usd > 0 AND NOT ${decided} AND ${orphanScope}
          RETURNING u.teammate_id
        )
        INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
        SELECT DISTINCT teammate_id, statement_timestamp() FROM deleted
        ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp())`)
      await tx.execute(sql`
        WITH zeroed AS (
          UPDATE unaccounted_usage u
          SET cost_usd = 0, tokens = 0, model_gap_reason = NULL, computed_at = now()
          WHERE u.cost_usd > 0 AND ${decided} AND ${orphanScope}
          RETURNING u.id
        )
        DELETE FROM unaccounted_usage_model m USING zeroed z WHERE m.unaccounted_usage_id = z.id`)
    }
    await placeCopilotDaysInDefaultProject(tx as never, opts)
    await tx.execute(sql`
      UPDATE unaccounted_usage SET computed_at = (SELECT clock_timestamp())
       WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
         ${teammateFilter}
         AND tool <> ${CODEX_TOOL}
         AND computed_at = now()`)
    return upserted
  })
  if (rows === null) return nothing

  const [agg] = await db.execute<{ n: string; usd: string }>(sql`
    SELECT COUNT(*) FILTER (WHERE cost_usd > 0)::text AS n,
           COALESCE(SUM(cost_usd) FILTER (WHERE cost_usd > 0), 0)::text AS usd
    FROM unaccounted_usage
    WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
      ${teammateFilter}
  `)

  let staleDismissals = { sessions: 0, unaccounted: 0, missingSnapshots: 0 }
  if (opts.sweepDismissals !== false) {
    try {
      staleDismissals = await sweepStaleDismissals(db)
    } catch (e) {
      consola.error(
        '[unaccounted-reconciliation] stale-dismissal sweep failed; reconciled deltas are unaffected',
        e,
      )
    }
  }

  return {
    rowsUpserted: rows.length,
    recordsWithDelta: Number(agg?.n ?? 0),
    totalUnaccountedUsd: Number(agg?.usd ?? 0),
    staleDismissalsReturned: staleDismissals.unaccounted,
    staleSessionDismissalsReturned: staleDismissals.sessions,
    staleDismissalsMissingSnapshot: staleDismissals.missingSnapshots,
  }
}
