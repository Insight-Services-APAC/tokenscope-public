import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import type { KindOfWork } from '../../shared/ai-budget/types'
import { usageOfFamily } from '../../shared/usage/provider-capabilities'
import { rollupLive } from '../usage/m365-lane'
import { ACTIVITY_ROLLUP_JOIN, activityKey, activityLabel, activityRollupText } from '../usage/activity-key'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const USAGE_NOTE =
  'This is usage (what people did, priced at the usage rate), not the bill. It will not equal the billed total.'

export const TOP_PEOPLE_DEFAULT = 25
export const UNTAGGED_LABEL = 'Untagged'

const nextMonth = (month: string): string => {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1))
  return d.toISOString().slice(0, 10)
}

export const monthWindow = (month: string): { from: string; to: string } => ({ from: `${month}-01`, to: nextMonth(month) })

// why(rbac): company-wide, for the platform audience only; Microsoft usage is left out so no usage total includes it.
export async function kindOfWork(tx: Tx, month: string): Promise<KindOfWork> {
  const w = monthWindow(month)
  const rows = await tx.execute<{ activity: string | null; usd: string }>(sql`
    SELECT ${activityLabel(sql`g.k`)} AS activity, g.usd
      FROM (SELECT ${activityKey(activityRollupText)} AS k, SUM(u.cost_usd)::text AS usd, SUM(u.cost_usd) AS ord
              FROM ${rollupLive} u
              ${ACTIVITY_ROLLUP_JOIN}
             WHERE u.day >= ${w.from}::date AND u.day < ${w.to}::date AND u.tool <> ${M365_COPILOT_TOOL}
             GROUP BY 1) g
     ORDER BY g.ord DESC, g.k NULLS LAST`)
  const out = [...rows].map((r) => ({ activity: r.activity, label: r.activity ?? UNTAGGED_LABEL, usd: Number(r.usd) }))
  return { month, lens: 'usage', note: USAGE_NOTE, total_usd: Math.round(out.reduce((a, r) => a + r.usd, 0) * 100) / 100, rows: out }
}

// why(rbac): the claim is read from the rollup, which holds a person; the count is a number, never names.
export async function claudePeopleActive(tx: Tx, month: string): Promise<number> {
  const w = monthWindow(month)
  const [row] = [
    ...(await tx.execute<{ n: number }>(sql`
      SELECT COUNT(DISTINCT r.teammate_id)::int AS n
        FROM ${rollupLive} r
       WHERE r.day >= ${w.from}::date AND r.day < ${w.to}::date
         AND ${usageOfFamily('claude', sql`r.tool`)} AND r.cost_usd > 0`)),
  ]
  return row?.n ?? 0
}

export const placedInUnit = (unitId: string) => sql`
  JOIN teammate t ON t.id = r.teammate_id
  JOIN v_org_unit_cost_owner c ON c.org_unit_id = t.org_unit_id AND c.cost_owning_unit_id = ${unitId}::uuid`

// why(invariant): work of people who have signed in, on no project and in no Business Unit (not provider-reported, which counts in the person's unit): the opening's no-project line is these rows, and the path chart adds them to the unit's own project-less rows; use after placedInUnit.
export const unitPeopleNoProject = sql`r.tool <> ${M365_COPILOT_TOOL} AND r.project_id IS NULL AND r.cost_owning_unit_id IS NULL
         AND r.usage_provenance <> 'provider-usage' AND t.signed_in_at IS NOT NULL AND t.is_active`

// why(rbac): one unit by id, written into the SQL; the caller has already clamped the id to the viewer's units.
export async function unitTopProjects(tx: Tx, unitId: string, window: { from: string; to: string }, limit = TOP_PEOPLE_DEFAULT) {
  const rows = await tx.execute<{ project_id: string | null; code: string | null; name: string | null; usd: string; total: string; n: number }>(sql`
    WITH g AS (
      SELECT r.project_id, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date AND r.tool <> ${M365_COPILOT_TOOL}
       GROUP BY r.project_id
    )
    SELECT g.project_id::text AS project_id, p.code, p.display_name AS name, g.usd::text AS usd,
           (SELECT COALESCE(SUM(usd), 0) FROM g)::text AS total, (SELECT COUNT(*) FROM g)::int AS n
      FROM g LEFT JOIN project p ON p.id = g.project_id
     ORDER BY g.usd DESC, g.project_id NULLS LAST
     LIMIT ${limit}`)
  const list = [...rows]
  return {
    rows: list.map((r) => ({ project_id: r.project_id, code: r.code, name: r.name ?? UNTAGGED_LABEL, usd: Number(r.usd) })),
    total: list[0]?.n ?? 0,
    totalUsd: Number(list[0]?.total ?? 0),
  }
}

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`)

// why(rbac): one unit by id; the caller checks the report-visibility grant and writes the audit row before returning names.
export async function unitTopPeople(
  tx: Tx,
  unitId: string,
  window: { from: string; to: string },
  page: { limit: number; cursor: string | null; q: string | null },
) {
  const cursor = page.cursor ? page.cursor.split('|') : null
  const rows = await tx.execute<{ teammate_id: string; name: string; usd: string; total: number }>(sql`
    WITH per_person AS (
      SELECT t.id AS teammate_id, COALESCE(t.display_name, t.email) AS name, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date AND r.tool <> ${M365_COPILOT_TOOL}
         ${page.q ? sql`AND COALESCE(t.display_name, t.email) ILIKE ${`%${escapeLike(page.q)}%`}` : sql``}
       GROUP BY t.id, COALESCE(t.display_name, t.email)
       HAVING SUM(r.cost_usd) > 0
    )
    SELECT teammate_id::text AS teammate_id, name, usd::text AS usd, (SELECT COUNT(*) FROM per_person)::int AS total
      FROM per_person
     WHERE ${cursor && cursor.length === 2 ? sql`(usd, teammate_id) < (${cursor[0]}::numeric, ${cursor[1]}::uuid)` : sql`TRUE`}
     ORDER BY usd DESC, teammate_id DESC
     LIMIT ${page.limit + 1}`)
  const list = [...rows]
  const shown = list.slice(0, page.limit)
  const last = shown.at(-1)
  return {
    rows: shown.map((r) => ({ teammate_id: r.teammate_id, name: r.name, usd: Number(r.usd) })),
    total: list[0]?.total ?? 0,
    nextCursor: list.length > page.limit && last ? `${last.usd}|${last.teammate_id}` : null,
  }
}
