import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import type * as schema from '../../drizzle/schema'
import { INGEST_ONLY_USAGE_TOOLS } from '../../shared/usage/surface'
import { laneListSql } from '../../shared/usage/vendor'
import { corroboratedOtelDaily } from './corroborated-otel'
import { breaksUsageDownSql } from '../db/person-facts'
import { sweepStaleDismissals } from '../utils/stale-dismissals'
import { M365_TOOL } from '../m365/people'
import { PROVIDER_ARCHIVE_FLOOR_SQL } from './provider-retention'

type Db = PostgresJsDatabase<typeof schema>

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
    const [floorRow] = [...(await tx.execute<{ floor: string | null }>(sql`SELECT (${PROVIDER_ARCHIVE_FLOOR_SQL})::text AS floor`))]
    const floor = floorRow?.floor && floorRow.floor !== '-infinity' ? floorRow.floor : null
    opts = floor !== null && requested.startDate < floor ? { ...requested, startDate: floor } : requested
    if (opts.startDate > opts.endDate) return null
    teammateFilter = opts.teammateId ? sql`AND teammate_id = ${opts.teammateId}::uuid` : sql``
    teammateFilterOtel = opts.teammateId ? sql`AND ar.teammate_id = ${opts.teammateId}::uuid` : sql``
    const upserted = await tx.execute<{ id: string }>(sql`
      WITH api AS (
        SELECT teammate_id, day, tool, usage_usd AS api_usd, COALESCE(tokens, 0) AS api_tokens
        FROM v_teammate_usage_daily
        WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
          AND tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})
          ${teammateFilter}
      ),
      otel AS (${corroboratedOtelDaily({
        startExpr: sql`${opts.startDate}::date::timestamptz`,
        endExpr: sql`(${opts.endDate}::date + 1)::timestamptz`,
        extra: teammateFilterOtel,
        withTool: true,
        withTokens: true,
      })})
      INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, computed_at)
      SELECT api.teammate_id, t.region_id, t.org_unit_id, api.day, api.tool,
             GREATEST(0, api.api_usd - COALESCE(otel.otel_usd, 0))::numeric(14,6) AS cost_usd,
             GREATEST(0, api.api_tokens - COALESCE(otel.otel_tokens, 0))::bigint AS tokens,
             'api-reconciled', now()
      FROM api
      JOIN teammate t ON t.id = api.teammate_id
      LEFT JOIN otel ON otel.teammate_id = api.teammate_id AND otel.day = api.day AND otel.tool = api.tool
      WHERE ${breaksUsageDownSql(sql`t`)}
         OR EXISTS (
           SELECT 1 FROM unaccounted_usage kept
            WHERE kept.teammate_id = api.teammate_id AND kept.day = api.day AND kept.tool = api.tool
         )
      ON CONFLICT (teammate_id, day, tool) DO UPDATE SET
        cost_usd = EXCLUDED.cost_usd,
        tokens = EXCLUDED.tokens,
        computed_at = now()
      -- why(perf): write only when the amount changed: computed_at tells the rollup a day needs rebuilding, so an unchanged rewrite dirties the whole window
      WHERE (unaccounted_usage.cost_usd, unaccounted_usage.tokens)
        IS DISTINCT FROM (EXCLUDED.cost_usd, EXCLUDED.tokens)
      RETURNING id::text AS id
    `)

    // why(perf): state the window and the person on the provider view inside every probe: a condition tied only to the outer row cannot be pushed into the aggregate
    const viewWindow = sql`
            AND v.day >= ${opts.startDate}::date AND v.day <= ${opts.endDate}::date
            ${opts.teammateId ? sql`AND v.teammate_id = ${opts.teammateId}::uuid` : sql``}`
    const parentScope = sql`
      SELECT u.id, u.teammate_id, u.day, u.tool, u.cost_usd, u.tokens
      FROM unaccounted_usage u
      WHERE u.day >= ${opts.startDate}::date AND u.day <= ${opts.endDate}::date
        ${opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``}
        AND EXISTS (
          SELECT 1 FROM v_teammate_usage_daily v
          WHERE v.teammate_id = u.teammate_id AND v.day = u.day AND v.tool = u.tool
            AND v.tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})
            ${viewWindow}
        )`
    await tx.execute(sql`
      WITH parent AS (${parentScope}),
      -- why(perf): carries the parent row with it, so nothing joins parent back by id; the planner guesses a handful of rows on both sides and that join compared every pair
      api_model AS (
        SELECT p.id, p.teammate_id, p.day, p.tool, p.cost_usd AS r_usd, p.tokens AS r_tok,
               btrim(f.model) AS model,
               SUM(f.cost_usd) AS api_usd,
               SUM(COALESCE(f.input_tokens, 0) + COALESCE(f.output_tokens, 0))
                 FILTER (WHERE f.cost_type IS NULL) AS api_tokens
        FROM parent p
        JOIN provider_usage_fact f
          ON f.teammate_id = p.teammate_id AND f.date = p.day AND f.tool = p.tool
        WHERE f.model IS NOT NULL
        GROUP BY p.id, p.teammate_id, p.day, p.tool, p.cost_usd, p.tokens, btrim(f.model)
      ),
      otel_model AS (${corroboratedOtelDaily({
        startExpr: sql`${opts.startDate}::date::timestamptz`,
        endExpr: sql`(${opts.endDate}::date + 1)::timestamptz`,
        extra: teammateFilterOtel,
        withTool: true,
        withTokens: true,
        withModel: true,
      })}),
      floored AS (
        SELECT a.id, a.model,
               a.r_usd, a.r_tok,
               GREATEST(0, COALESCE(a.api_usd, 0) - COALESCE(o.otel_usd, 0)) AS f_usd,
               GREATEST(0, COALESCE(a.api_tokens, 0) - COALESCE(o.otel_tokens, 0)) AS f_tok
        FROM api_model a
        LEFT JOIN otel_model o
          ON o.teammate_id = a.teammate_id AND o.day = a.day AND o.tool = a.tool
         AND o.model = a.model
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
        DELETE FROM unaccounted_usage_model m
         USING parent p
         WHERE m.unaccounted_usage_id = p.id
           -- why(perf): NOT IN over a list the planner thinks is small is a hashed lookup; NOT EXISTS against the same misjudged list became a loop over every pair. Neither column is ever NULL, so the two mean the same
           AND (m.unaccounted_usage_id, m.model) NOT IN (SELECT w.id, w.model FROM wanted w)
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
    await tx.execute(sql`
      WITH parent AS (${parentScope}),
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

    const orphanScope = sql`
      u.day >= ${opts.startDate}::date AND u.day <= ${opts.endDate}::date
      ${opts.teammateId ? sql`AND u.teammate_id = ${opts.teammateId}::uuid` : sql``}
      AND u.tool <> ${M365_TOOL}
      AND NOT EXISTS (
        SELECT 1 FROM v_teammate_usage_daily v
        WHERE v.teammate_id = u.teammate_id AND v.day = u.day AND v.tool = u.tool
          AND v.tool NOT IN (${laneListSql(INGEST_ONLY_USAGE_TOOLS)})
          ${viewWindow}
      )`
    const decided = sql`(u.project_id IS NOT NULL OR u.activity IS NOT NULL OR u.dismissed_at IS NOT NULL)`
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
    await tx.execute(sql`
      UPDATE unaccounted_usage SET computed_at = (SELECT clock_timestamp())
       WHERE day >= ${opts.startDate}::date AND day <= ${opts.endDate}::date
         ${teammateFilter}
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
      consola.error('[unaccounted-reconciliation] stale-dismissal sweep failed; reconciled deltas are unaffected', e)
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
