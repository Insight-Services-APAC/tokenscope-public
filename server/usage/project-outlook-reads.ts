import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { m365Aggregates, m365DisclosureOf, rollupLive, type M365AggregateRow } from './m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { oneProjectRowsSql, type OneProjectReadOptions, type SpendWindow } from './complete-spend'

type AnyDb = PostgresJsDatabase<typeof schema> | PostgresJsDatabase<Record<string, unknown>>

export interface ProjectOutlookFactsRow {
  createdDay: string
  endDay: string | null
  firstSpendDay: string | null
  ended: boolean
}

export async function fetchProjectOutlookFacts(db: AnyDb, projectId: string, nowIso: string): Promise<ProjectOutlookFactsRow> {
  const [row] = await db.execute<{ created_day: string; end_day: string | null; first_spend_day: string | null; ended: boolean }>(sql`
    SELECT (p.created_at AT TIME ZONE 'UTC')::date::text AS created_day,
           (p.end_date AT TIME ZONE 'UTC')::date::text AS end_day,
           (SELECT MIN(r.day)::text FROM usage_rollup_daily r WHERE r.project_id = p.id) AS first_spend_day,
           (p.end_date IS NOT NULL AND p.end_date <= ${nowIso}::timestamptz) AS ended
      FROM project p
     WHERE p.id = ${projectId}::uuid
  `)
  return { createdDay: row!.created_day, endDay: row!.end_day, firstSpendDay: row!.first_spend_day, ended: row!.ended }
}

// why(invariant): a budget is a period total, so each baseline or top-up that overlaps the frame counts once, however many months the frame spans.
export async function fetchProjectFrameBudget(
  db: AnyDb,
  projectId: string,
  span: { fromDay: string; toDay: string } | { at: string },
): Promise<number> {
  const range =
    'at' in span
      ? sql`tstzrange(${span.at}::timestamptz, ${span.at}::timestamptz, '[]')`
      : sql`tstzrange(${span.fromDay}::date::timestamptz, (${span.toDay}::date + 1)::timestamptz, '[)')`
  const [row] = await db.execute<{ usd: string }>(sql`
    SELECT COALESCE(SUM(a.budget_usd), 0)::text AS usd
      FROM allocation a
     WHERE a.scope_type = 'project' AND a.scope_id = ${projectId}::uuid
       AND a.allocation_kind IN ('baseline', 'top-up')
       AND a.teammate_id IS NULL
       AND a.effective && ${range}
  `)
  return Number(row?.usd ?? 0)
}

export async function completeProjectSpendByDay(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<Map<string, number>> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<{ day: string; cost_usd: string }>(sql`
    SELECT (u.ts_event AT TIME ZONE 'UTC')::date::text AS day,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY 1
  `)
  return new Map([...rows].map((r) => [r.day, Number(r.cost_usd)]))
}

export interface ProjectToolBasisRead {
  rows: { tool: string; basis: string; costUsd: number }[]
  dollarsIncomplete: string | null
  unpricedMonths: string[]
}

export async function completeProjectSpendByToolBasis(
  db: AnyDb,
  projectId: string,
  window: SpendWindow,
  opts: OneProjectReadOptions = {},
): Promise<ProjectToolBasisRead> {
  const src = oneProjectRowsSql(projectId, window, opts.assigned, opts.own)
  const rows = await db.execute<M365AggregateRow & { tool: string; basis: string; cost_usd: string }>(sql`
    SELECT u.tool, u.basis,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${m365Aggregates(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}
      FROM ${src.rows} u
     WHERE ${src.where}
     GROUP BY u.tool, u.basis
  `)
  const list = [...rows]
  const months = new Set<string>()
  for (const r of list) for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  return {
    rows: list.map((r) => ({ tool: r.tool, basis: r.basis, costUsd: Number(r.cost_usd) })),
    dollarsIncomplete: m365IncompleteNote([...months].sort()),
    unpricedMonths: [...months].sort(),
  }
}

export interface OlderProjectSpend {
  daily: Map<string, number>
  tools: { tool: string; basis: string; costUsd: number }[]
  kinds: { activity: string | null; costUsd: number }[]
  dollarsIncomplete: string | null
  unpricedMonths: string[]
}

// why(perf): days before the refresh horizon come from the daily rollup in one statement, and days before denseFrom collapse to one row per month so a long project stays bounded.
export async function fetchProjectOlderSpend(
  db: AnyDb,
  projectId: string,
  fromDay: string,
  beforeDay: string,
  denseFrom: string,
): Promise<OlderProjectSpend> {
  const rows = await db.execute<M365AggregateRow & { day: string; tool: string; basis: string; activity: string | null; cost_usd: string }>(sql`
    SELECT (CASE WHEN u.day >= ${denseFrom}::date THEN u.day ELSE GREATEST(date_trunc('month', u.day::timestamp)::date, ${fromDay}::date) END)::text AS day, u.tool, u.basis, NULLIF(u.activity, '') AS activity,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           ${m365Aggregates(sql`u.day`)}
      FROM ${rollupLive} u
     WHERE u.project_id = ${projectId}::uuid
       AND u.day >= ${fromDay}::date AND u.day < ${beforeDay}::date
     GROUP BY 1, u.tool, u.basis, NULLIF(u.activity, '')
  `)
  const list = [...rows]
  const daily = new Map<string, number>()
  const tools = new Map<string, { tool: string; basis: string; costUsd: number }>()
  const kinds = new Map<string, { activity: string | null; costUsd: number }>()
  const months = new Set<string>()
  for (const r of list) {
    const usd = Number(r.cost_usd)
    daily.set(r.day, (daily.get(r.day) ?? 0) + usd)
    const t = tools.get(`${r.tool}|${r.basis}`) ?? { tool: r.tool, basis: r.basis, costUsd: 0 }
    t.costUsd += usd
    tools.set(`${r.tool}|${r.basis}`, t)
    const k = kinds.get(r.activity ?? '') ?? { activity: r.activity, costUsd: 0 }
    k.costUsd += usd
    kinds.set(r.activity ?? '', k)
    for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  }
  return { daily, tools: [...tools.values()], kinds: [...kinds.values()], dollarsIncomplete: m365IncompleteNote([...months].sort()), unpricedMonths: [...months].sort() }
}
