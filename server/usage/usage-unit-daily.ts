import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import { m365Aggregates, rollupLive, unitDailyLive } from './m365-lane'

type Db = PostgresJsDatabase<typeof schema>

export const BEFORE_BASIS = 'before-basis'

export const MAX_UNIT_SLICES_PER_RUN = 400

const SLICES_PER_TRANSACTION = 40

export async function markPlacementMoves(db: Db): Promise<number> {
  const [row] = await db.execute<{ moved: string }>(sql`
    WITH placed AS (
      SELECT t.id AS teammate_id, t.region_id, c.cost_owning_unit_id
        FROM teammate t
        LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
    ),
    changed AS (
      SELECT p.teammate_id, p.region_id, p.cost_owning_unit_id, (s.teammate_id IS NOT NULL) AS known
        FROM placed p
        LEFT JOIN usage_unit_placement s ON s.teammate_id = p.teammate_id
       WHERE s.teammate_id IS NULL
          OR (s.region_id, s.cost_owning_unit_id) IS DISTINCT FROM (p.region_id, p.cost_owning_unit_id)
    ),
    marked AS (
      INSERT INTO usage_unit_dirty (day, tool)
      SELECT DISTINCT r.day, r.tool
        FROM usage_rollup_daily r
        JOIN changed c ON c.teammate_id = r.teammate_id AND c.known
      ON CONFLICT (day, tool) DO UPDATE SET marked_at = statement_timestamp()
      RETURNING 1
    ),
    recorded AS (
      INSERT INTO usage_unit_placement (teammate_id, region_id, cost_owning_unit_id)
      SELECT teammate_id, region_id, cost_owning_unit_id FROM changed
      ON CONFLICT (teammate_id) DO UPDATE
        SET region_id = EXCLUDED.region_id, cost_owning_unit_id = EXCLUDED.cost_owning_unit_id
      RETURNING 1
    )
    SELECT (SELECT COUNT(*) FROM changed WHERE known)::text AS moved,
           (SELECT COUNT(*) FROM marked)::text AS marked,
           (SELECT COUNT(*) FROM recorded)::text AS recorded`)
  return Number(row?.moved ?? 0)
}

interface Slice extends Record<string, unknown> {
  day: string
  tool: string
}

// why(perf): slices are summed newest first so recent days are right after a bulk move while the backlog drains
export async function drainUnitDirty(
  db: Db,
  opts: { maxSlices?: number; deadline?: number } = {},
): Promise<{ slices: number; remaining: boolean }> {
  const maxSlices = opts.maxSlices ?? MAX_UNIT_SLICES_PER_RUN
  let done = 0
  while (done < maxSlices && (opts.deadline === undefined || Date.now() < opts.deadline)) {
    const take = Math.min(SLICES_PER_TRANSACTION, maxSlices - done)
    const n = await db.transaction(async (tx) => {
      const picked = [
        ...(await tx.execute<Slice>(sql`
          DELETE FROM usage_unit_dirty
           WHERE (day, tool) IN (
             SELECT day, tool FROM usage_unit_dirty ORDER BY day DESC, tool LIMIT ${take} FOR UPDATE SKIP LOCKED)
          RETURNING day::text AS day, tool`)),
      ]
      if (picked.length === 0) return 0
      const days = sql.param(picked.map((s) => s.day))
      const tools = sql.param(picked.map((s) => s.tool))
      await tx.execute(sql`
        WITH s AS (SELECT * FROM unnest(${days}::text[], ${tools}::text[]) AS s(day, tool))
        DELETE FROM usage_unit_daily a
         USING s
         WHERE a.day = s.day::date AND a.tool = s.tool`)
      await tx.execute(sql`
        WITH s AS (SELECT * FROM unnest(${days}::text[], ${tools}::text[]) AS s(day, tool))
        INSERT INTO usage_unit_placement (teammate_id, region_id, cost_owning_unit_id)
        SELECT t.id, t.region_id, c.cost_owning_unit_id
          FROM teammate t
          LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
         WHERE t.id IN (SELECT r.teammate_id FROM usage_rollup_daily r JOIN s ON r.day = s.day::date AND r.tool = s.tool)
        ON CONFLICT (teammate_id) DO NOTHING`)
      await tx.execute(sql`
        WITH s AS (SELECT * FROM unnest(${days}::text[], ${tools}::text[]) AS s(day, tool))
        INSERT INTO usage_unit_daily
          (day, tool, region_id, cost_owning_unit_id, usage_provenance, basis, cost_usd, tokens, credits, record_count)
        SELECT u.day, u.tool, u.region_id, u.cost_owning_unit_id, u.usage_provenance, u.basis,
               SUM(u.cost_usd), SUM(u.tokens), SUM(u.credits), SUM(u.record_count)
          FROM (${snapshotLensRows(sql`JOIN s ON r.day = s.day::date AND r.tool = s.tool`)}) u
         GROUP BY u.day, u.tool, u.region_id, u.cost_owning_unit_id, u.usage_provenance, u.basis`)
      return picked.length
    })
    done += n
    if (n < take) break
  }
  const [left] = [...(await db.execute<{ any: boolean }>(sql`SELECT EXISTS (SELECT 1 FROM usage_unit_dirty) AS any`))]
  return { slices: done, remaining: left?.any === true }
}

export function snapshotLensRows(join: SQL): SQL {
  return sql`
    SELECT r.day, r.tool, r.usage_provenance, r.basis, r.cost_usd, r.tokens, r.credits, r.record_count,
           CASE WHEN p.teammate_id IS NULL THEN t.region_id ELSE p.region_id END AS region_id,
           CASE WHEN r.usage_provenance <> 'provider-usage' THEN r.cost_owning_unit_id
                WHEN p.teammate_id IS NULL THEN c.cost_owning_unit_id
                ELSE p.cost_owning_unit_id END AS cost_owning_unit_id
      FROM usage_rollup_daily r
      ${join}
      LEFT JOIN usage_unit_placement p ON p.teammate_id = r.teammate_id
      LEFT JOIN teammate t ON t.id = r.teammate_id
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id`
}

function placementMovers(): SQL {
  return sql`
    SELECT p.teammate_id,
           p.region_id AS was_region, t.region_id AS now_region,
           p.cost_owning_unit_id AS was_unit, c.cost_owning_unit_id AS now_unit
      FROM usage_unit_placement p
      JOIN teammate t ON t.id = p.teammate_id
      LEFT JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id
     WHERE (p.region_id, p.cost_owning_unit_id) IS DISTINCT FROM (t.region_id, c.cost_owning_unit_id)`
}

const notWaiting = sql`AND NOT EXISTS (
  SELECT 1 FROM usage_unit_dirty d WHERE d.day = r.day AND d.tool = r.tool)`

export interface UnitDays {
  from: string
  to: string
}

export function unitUsageByUnit(units: SQL, days: UnitDays): SQL {
  return sql`
    WITH movers AS MATERIALIZED (${placementMovers()}),
    moved AS (
      SELECT m.was_unit, m.now_unit, r.day, r.cost_usd, r.record_count
        FROM movers m
        JOIN ${rollupLive} r ON r.teammate_id = m.teammate_id
       WHERE m.was_unit IS DISTINCT FROM m.now_unit
         AND r.usage_provenance = 'provider-usage'
         AND r.day >= ${days.from}::date AND r.day < ${days.to}::date
         ${notWaiting}
    ),
    per_day AS (
      SELECT unit, day, SUM(usd) AS usd, SUM(records) AS records
        FROM (
          SELECT a.cost_owning_unit_id AS unit, a.day, a.cost_usd AS usd, a.record_count AS records
            FROM ${unitDailyLive} a
           WHERE a.cost_owning_unit_id = ANY(${units})
             AND a.day >= ${days.from}::date AND a.day < ${days.to}::date
          UNION ALL
          SELECT now_unit, day, cost_usd, record_count FROM moved WHERE now_unit = ANY(${units})
          UNION ALL
          SELECT was_unit, day, -cost_usd, -record_count FROM moved WHERE was_unit = ANY(${units})
        ) x
       GROUP BY unit, day
    )
    SELECT unit::text AS unit_id,
           COALESCE(SUM(usd), 0)::text AS usd,
           to_char(MAX(day) FILTER (WHERE records > 0), 'YYYY-MM-DD') AS as_of
      FROM per_day
     GROUP BY unit`
}

export function unitUsageFloor(units: SQL): SQL {
  return sql`
    WITH movers AS MATERIALIZED (${placementMovers()})
    SELECT to_char(LEAST(
             (SELECT MIN(a.day) FROM usage_unit_daily a WHERE a.cost_owning_unit_id = ANY(${units})),
             (SELECT MIN(f.day) FROM movers m
                CROSS JOIN LATERAL (
                  SELECT r.day FROM usage_rollup_daily r
                   WHERE r.teammate_id = m.teammate_id AND r.usage_provenance = 'provider-usage'
                   ORDER BY r.day
                   LIMIT 1) f
               WHERE m.now_unit = ANY(${units})
                 AND m.was_unit IS DISTINCT FROM m.now_unit),
             (SELECT MIN(d.day) FROM usage_unit_dirty d)
           ), 'YYYY-MM') AS floor_month`
}

export function unitUsageTotal(region: string | null, days: UnitDays): SQL {
  if (region === null) {
    return sql`
      SELECT COALESCE(SUM(a.cost_usd), 0)::text AS usd
        FROM ${unitDailyLive} a
       WHERE a.day >= ${days.from}::date AND a.day < ${days.to}::date`
  }
  return sql`
    WITH movers AS MATERIALIZED (${placementMovers()}),
    moved AS (
      SELECT m.was_region, m.now_region, r.cost_usd
        FROM movers m
        JOIN ${rollupLive} r ON r.teammate_id = m.teammate_id
       WHERE m.was_region IS DISTINCT FROM m.now_region
         AND r.day >= ${days.from}::date AND r.day < ${days.to}::date
         ${notWaiting}
    )
    SELECT COALESCE(SUM(usd), 0)::text AS usd
      FROM (
        SELECT a.cost_usd AS usd FROM ${unitDailyLive} a
         WHERE a.region_id = ${region}::uuid
           AND a.day >= ${days.from}::date AND a.day < ${days.to}::date
        UNION ALL
        SELECT cost_usd FROM moved WHERE now_region = ${region}::uuid
        UNION ALL
        SELECT -cost_usd FROM moved WHERE was_region = ${region}::uuid
      ) x`
}

// why(invariant): Microsoft completeness is read from the same rows as unitUsageByUnit's dollars (the aggregate plus the people who moved since it was refreshed), so a stale aggregate row under the old unit cannot move the warning away from the dollars.
export function unitM365ByUnit(units: SQL, days: UnitDays): SQL {
  return sql`
    WITH movers AS MATERIALIZED (${placementMovers()}),
    moved AS (
      SELECT m.was_unit, m.now_unit, r.day, r.cost_usd, r.credits
        FROM movers m
        JOIN ${rollupLive} r ON r.teammate_id = m.teammate_id
       WHERE m.was_unit IS DISTINCT FROM m.now_unit
         AND r.tool = ${M365_COPILOT_TOOL}
         AND r.usage_provenance = 'provider-usage'
         AND r.day >= ${days.from}::date AND r.day < ${days.to}::date
         ${notWaiting}
    ),
    per_day AS (
      SELECT unit, day, SUM(usd) AS usd, SUM(credits) AS credits
        FROM (
          SELECT a.cost_owning_unit_id AS unit, a.day, a.cost_usd AS usd, a.credits
            FROM ${unitDailyLive} a
           WHERE a.tool = ${M365_COPILOT_TOOL}
             AND a.cost_owning_unit_id = ANY(${units})
             AND a.day >= ${days.from}::date AND a.day < ${days.to}::date
          UNION ALL
          SELECT now_unit, day, cost_usd, credits FROM moved WHERE now_unit = ANY(${units})
          UNION ALL
          SELECT was_unit, day, -cost_usd, -credits FROM moved WHERE was_unit = ANY(${units})
        ) x
       GROUP BY unit, day
    )
    SELECT d.unit::text AS unit_id,
           COALESCE(SUM(d.usd), 0)::text AS usd,
           ${m365Aggregates(sql`d.day`, sql`d.credits`)}
      FROM per_day d
     GROUP BY d.unit
    HAVING COALESCE(SUM(d.credits), 0) > 0`
}
