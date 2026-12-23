import { sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { UsageWindow } from './params'
import { TEAMMATE_DRILL_FACTS_AGG } from './teammate-drill-facts'
import { liveOf } from '../usage/m365-lane'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import { billRowsSql, spendBilled } from '../usage/spend/billed'
import { addCharges, chargeOf, type Charge } from '../usage/spend/charge'
import { openaiChargedUnread } from '../usage/spend/openai-unread'

type Tx = PostgresJsDatabase<Record<string, unknown>>

function windowDates(win: UsageWindow): { start: string; end: string } {
  return { start: win.startIso.slice(0, 10), end: win.endIso.slice(0, 10) }
}

// why(perf): filtering on teammate_id lets the planner push the bound into the overlay bill side.
function weightedTeammates(projectId: string, start: string, end: string): SQL {
  return sql`(
    SELECT cu.teammate_id FROM ${liveOf('v_complete_usage')} cu
     WHERE cu.project_id = ${projectId}::uuid
       AND cu.ts_event >= (${start}::date::timestamp AT TIME ZONE 'UTC')
       AND cu.ts_event <  (${end}::date::timestamp AT TIME ZONE 'UTC')
    UNION
    SELECT srd.teammate_id FROM spend_rollup_daily srd
     WHERE srd.project_id = ${projectId}::uuid
       AND srd.period_start >= (${start}::date::timestamp AT TIME ZONE 'UTC')
       AND srd.period_start <  (${end}::date::timestamp AT TIME ZONE 'UTC'))`
}

export interface ProjectChargebackSeries {
  totalUsd: number
  series: { date: string; usd: number }[]
}

export async function fetchProjectChargebackSeries(
  tx: Tx,
  projectId: string,
  win: UsageWindow,
): Promise<ProjectChargebackSeries> {
  const { start, end } = windowDates(win)
  const rows = await tx.execute<{ date: string; usd: string }>(sql`
    SELECT o.period_date::text AS date, SUM(o.charge_usd)::text AS usd
      FROM v_finance_project_overlay o
     WHERE o.project_id = ${projectId}::uuid
       AND o.teammate_id IN ${weightedTeammates(projectId, start, end)}
       AND o.period_date >= ${start}::date
       AND o.period_date <  ${end}::date
     GROUP BY o.period_date
    HAVING SUM(o.charge_usd) <> 0
     ORDER BY o.period_date`)
  const series = [...rows].map((r) => ({ date: r.date, usd: Number(r.usd) }))
  return { totalUsd: series.reduce((a, r) => a + r.usd, 0), series }
}

export interface ProjectChargebackContributor extends Record<string, unknown> {
  teammate_id: string
  display_name: string | null
  email: string
  label: string
  usd: string
  drill_is_active: boolean | null
  drill_is_provisional: boolean | null
  in_scope: boolean
}

export async function fetchProjectChargebackContributors(
  tx: Tx,
  projectId: string,
  win: UsageWindow,
  inScope: SQL = sql`TRUE`,
): Promise<ProjectChargebackContributor[]> {
  const { start, end } = windowDates(win)
  const rows = await tx.execute<ProjectChargebackContributor>(sql`
    SELECT o.teammate_id::text AS teammate_id,
           t.display_name, t.email,
           COALESCE(NULLIF(t.display_name, ''), t.email) AS label,
           SUM(o.charge_usd)::text AS usd,
           ${TEAMMATE_DRILL_FACTS_AGG},
           bool_or(${inScope}) AS in_scope
      FROM v_finance_project_overlay o
      JOIN teammate t ON t.id = o.teammate_id
     WHERE o.project_id = ${projectId}::uuid
       AND o.teammate_id IN ${weightedTeammates(projectId, start, end)}
       AND o.period_date >= ${start}::date
       AND o.period_date <  ${end}::date
     GROUP BY o.teammate_id, t.display_name, t.email
    HAVING SUM(o.charge_usd) <> 0
     ORDER BY SUM(o.charge_usd) DESC, COALESCE(NULLIF(t.display_name, ''), t.email) ASC`)
  return [...rows]
}

// why(perf): the same prefilter as weightedTeammates, for a set of projects, so the bill side is bounded by the projects' own people.
function weightedTeammatesOfProjects(projectIds: readonly string[], start: string, end: string): SQL {
  const ids = sql`${sql.param([...projectIds])}::uuid[]`
  return sql`(
    SELECT cu.teammate_id FROM ${liveOf('v_complete_usage')} cu
     WHERE cu.project_id = ANY(${ids})
       AND cu.ts_event >= (${start}::date::timestamp AT TIME ZONE 'UTC')
       AND cu.ts_event <  (${end}::date::timestamp AT TIME ZONE 'UTC')
    UNION
    SELECT srd.teammate_id FROM spend_rollup_daily srd
     WHERE srd.project_id = ANY(${ids})
       AND srd.period_start >= (${start}::date::timestamp AT TIME ZONE 'UTC')
       AND srd.period_start <  (${end}::date::timestamp AT TIME ZONE 'UTC'))`
}

export interface ProjectChargebackCell {
  projectId: string
  day: string
  tool: string | null
  usd: number
}

export async function fetchProjectChargebackCells(
  tx: Tx,
  projectIds: readonly string[],
  win: UsageWindow,
): Promise<ProjectChargebackCell[]> {
  if (projectIds.length === 0) return []
  const { start, end } = windowDates(win)
  const rows = await tx.execute<{ project_id: string; day: string; tool: string | null; usd: string }>(sql`
    SELECT o.project_id::text AS project_id, o.period_date::text AS day, o.tool AS tool,
           SUM(o.charge_usd)::text AS usd
      FROM v_finance_project_overlay o
     WHERE o.project_id = ANY(${sql.param([...projectIds])}::uuid[])
       AND o.teammate_id IN ${weightedTeammatesOfProjects(projectIds, start, end)}
       AND o.period_date >= ${start}::date
       AND o.period_date <  ${end}::date
     GROUP BY o.project_id, o.period_date, o.tool
    HAVING SUM(o.charge_usd) <> 0
     ORDER BY o.project_id, o.period_date, o.tool`)
  return [...rows].map((r) => ({ projectId: r.project_id, day: r.day, tool: r.tool, usd: Number(r.usd) }))
}

export interface BilledNotOnAProject {
  anthropicUsd: number
  githubUsd: number
  githubChargebackEnabled: boolean
  githubPartialMonths: string[]
  // why(provider): OpenAI's charge has no project split, so all of it is here; undefined when nothing of it is charged in the window. A charged day whose bill was not read is a charge of unknown size, for every region, because an unread day names no person.
  openai?: Charge
}

// why(provider): the bill no project took, never spread over projects; GitHub's pool is a per-Business-Unit monthly charge, counted only for months wholly inside the window, and its unclassified lane is never chargeable.
export async function fetchBilledNotOnAProject(
  tx: Tx,
  regionIds: readonly string[],
  win: UsageWindow,
  opts: { githubChargeback: boolean; today: string },
): Promise<BilledNotOnAProject> {
  const { start, end } = windowDates(win)
  const regions = sql`${sql.param([...regionIds])}::uuid[]`
  const [anthropic] = [
    ...(await tx.execute<{ usd: string }>(sql`
      SELECT COALESCE(SUM(o.charge_usd), 0)::text AS usd
        FROM v_finance_project_overlay o
       WHERE o.project_id IS NULL
         AND o.region_id = ANY(${regions})
         AND o.period_date >= ${start}::date AND o.period_date < ${end}::date`)),
  ]
  const months = await tx.execute<{ month: string; whole: boolean }>(sql`
    SELECT to_char(m, 'YYYY-MM') AS month,
           (m >= ${start}::date AND (m + interval '1 month')::date <= ${end}::date) AS whole
      FROM generate_series(date_trunc('month', ${start}::date), date_trunc('month', (${end}::date - 1)), interval '1 month') m`)
  const monthRows = [...months]
  const githubPartialMonths = monthRows.filter((m) => !m.whole).map((m) => m.month)
  let githubUsd = 0
  if (opts.githubChargeback) {
    const [gh] = [
      ...(await tx.execute<{ usd: string }>(sql`
        SELECT COALESCE(SUM(c.usd), 0)::text AS usd
          FROM (${billRowsSql({ basis: 'charged', held: 'pool', chargeable: true, window: { from: start, to: end, months: true }, scope: { where: sql`u.region_id = ANY(${regions})` }, groupBy: ['month'] })}) c
         WHERE (c.month + interval '1 month')::date <= ${end}::date`)),
    ]
    githubUsd = Number(gh?.usd ?? 0)
  }
  const [openai] = await spendBilled(tx, {
    basis: 'charged', provider: OPENAI_BILL_PROVIDER, window: { from: start, to: end }, scope: { where: sql`u.region_id = ANY(${regions})` }, groupBy: ['provider'],
  })
  const unread = await openaiChargedUnread(tx, { from: start, to: end, today: opts.today })
  const openaiCharge = openai || unread
    ? addCharges(openai && chargeOf(openai.usd, openai.priced, openai.unpriced), unread ? { usd: null, complete: false } : undefined)
    : undefined
  return {
    anthropicUsd: Number(anthropic?.usd ?? 0),
    githubUsd,
    githubChargebackEnabled: opts.githubChargeback,
    githubPartialMonths,
    ...(openaiCharge ? { openai: openaiCharge } : {}),
  }
}
