import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { m365Aggregates, m365DisclosureOf, rollupLive, type M365AggregateRow } from './m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { buildBudgetHistory, type BudgetState, type BudgetWho, type PoolAllocationHistory } from '../projects/budget-replay'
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

type BudgetSpan = { fromDay: string; toDay: string } | { at: string }

const spanRangeSql = (span: BudgetSpan) =>
  'at' in span
    ? sql`tstzrange(${span.at}::timestamptz, ${span.at}::timestamptz, '[]')`
    : sql`tstzrange(${span.fromDay}::date::timestamptz, (${span.toDay}::date + 1)::timestamptz, '[)')`

// why(invariant): a budget is a period total, so each baseline or top-up that overlaps the frame counts once, however many months the frame spans.
export async function fetchProjectFrameBudget(db: AnyDb, projectId: string, span: BudgetSpan): Promise<number> {
  const [row] = await db.execute<{ usd: string }>(sql`
    SELECT COALESCE(SUM(a.budget_usd), 0)::text AS usd
      FROM allocation a
     WHERE a.scope_type = 'project' AND a.scope_id = ${projectId}::uuid
       AND a.allocation_kind IN ('baseline', 'top-up')
       AND a.teammate_id IS NULL
       AND a.effective && ${spanRangeSql(span)}
  `)
  return Number(row?.usd ?? 0)
}

const isoSql = (expr: ReturnType<typeof sql>) =>
  sql`CASE WHEN isfinite(${expr}) THEN to_char(${expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`

const stateOf = (usd: string | null, from: string | null, to: string | null): BudgetState => ({ amountUsd: Number(usd ?? 0), from, to })

// why(perf): bounded to this project's pool allocations whose current or earlier range overlaps the frame, their update events recorded before the frame end plus each one's first (its "before" is the state at creation), and the creating events those rows name; every read is by id or by the (subject_kind, subject_id, ts_recorded) index.
// why(invariant): each allocation is replayed from created_at and its own audit events; the asker and approver come from its creating event, and no state is matched across rows.
export async function fetchProjectBudgetHistory(db: AnyDb, projectId: string, frame: { from: string; to: string }): Promise<PoolAllocationHistory[]> {
  const frameStart = sql`(${frame.from}::date::timestamp AT TIME ZONE 'UTC')`
  const frameEnd = sql`((${frame.to}::date + 1)::timestamp AT TIME ZONE 'UTC')`
  const frameRange = sql`tstzrange(${frameStart}, ${frameEnd}, '[)')`
  const rows = await db.execute<{ id: string; kind: string; usd: string; from_at: string | null; to_at: string | null; created_at: string; created_event_id: string | null }>(sql`
    SELECT a.id::text AS id, a.allocation_kind AS kind, a.budget_usd::text AS usd,
           ${isoSql(sql`lower(a.effective)`)} AS from_at, ${isoSql(sql`upper(a.effective)`)} AS to_at,
           ${isoSql(sql`a.created_at`)} AS created_at, a.created_event_id::text AS created_event_id
      FROM allocation a
     WHERE a.scope_type = 'project' AND a.scope_id = ${projectId}::uuid AND a.teammate_id IS NULL
       AND a.allocation_kind IN ('baseline', 'top-up')
       AND (a.effective && ${frameRange}
            OR EXISTS (SELECT 1 FROM audit_event u
                        WHERE u.subject_kind = 'allocation' AND u.subject_id = a.id AND u.event_type = 'allocation-updated'
                          AND (u.payload->'before'->>'effective')::tstzrange && ${frameRange}))
  `)
  const list = [...rows]
  if (list.length === 0) return []
  const ids = list.map((r) => r.id)
  const updated = await db.execute<{ allocation_id: string; at: string; approved_by: string | null; b_usd: string | null; b_from: string | null; b_to: string | null; a_usd: string | null; a_from: string | null; a_to: string | null }>(sql`
    SELECT ae.subject_id::text AS allocation_id, ${isoSql(sql`ae.ts_recorded`)} AS at,
           COALESCE(act.display_name, act.email) AS approved_by,
           ae.payload->'before'->>'budget_usd' AS b_usd, ${isoSql(sql`lower((ae.payload->'before'->>'effective')::tstzrange)`)} AS b_from, ${isoSql(sql`upper((ae.payload->'before'->>'effective')::tstzrange)`)} AS b_to,
           ae.payload->'after'->>'budget_usd' AS a_usd, ${isoSql(sql`lower((ae.payload->'after'->>'effective')::tstzrange)`)} AS a_from, ${isoSql(sql`upper((ae.payload->'after'->>'effective')::tstzrange)`)} AS a_to
      FROM audit_event ae
      LEFT JOIN teammate act ON act.id = ae.actor_teammate_id
     WHERE ae.subject_kind = 'allocation' AND ae.event_type = 'allocation-updated'
       AND ae.subject_id = ANY(${sql.param(ids)}::uuid[])
       AND (ae.ts_recorded < ${frameEnd}
            OR ae.id = (SELECT p.id FROM audit_event p
                         WHERE p.subject_kind = 'allocation' AND p.subject_id = ae.subject_id AND p.event_type = 'allocation-updated'
                         ORDER BY p.ts_recorded, p.id LIMIT 1))
     ORDER BY ae.ts_recorded, ae.id
  `)
  const linked = list.flatMap((r) => (r.created_event_id ? [r.created_event_id] : []))
  const creators = new Map<string, BudgetWho>()
  if (linked.length > 0) {
    const made = await db.execute<{ id: string; via_request: boolean; asked_by: string | null; approved_by: string | null }>(sql`
      SELECT ae.id::text AS id,
             (q.id IS NOT NULL) AS via_request,
             COALESCE(rt.display_name, rt.email) AS asked_by,
             COALESCE(dt.display_name, dt.email, act.display_name, act.email) AS approved_by
        FROM audit_event ae
        LEFT JOIN quota_request q ON q.id = NULLIF(ae.payload->'context'->>'quota_request_id', '')::uuid
                                 AND q.project_id = ${projectId}::uuid AND q.status = 'approved'
        LEFT JOIN teammate rt ON rt.id = q.requester_teammate_id
        LEFT JOIN teammate dt ON dt.id = q.decided_by
        LEFT JOIN teammate act ON act.id = ae.actor_teammate_id
       WHERE ae.id = ANY(${sql.param(linked)}::uuid[])
    `)
    for (const e of made) creators.set(e.id, { viaRequest: e.via_request, askedBy: e.asked_by, approvedBy: e.approved_by })
  }
  return buildBudgetHistory(
    list.map((r) => ({ id: r.id, kind: r.kind === 'top-up' ? ('top-up' as const) : ('baseline' as const), amountUsd: Number(r.usd), from: r.from_at, to: r.to_at, createdAt: r.created_at, createdEventId: r.created_event_id })),
    [...updated].map((u) => ({ allocationId: u.allocation_id, at: u.at, approvedBy: u.approved_by, before: stateOf(u.b_usd, u.b_from, u.b_to), after: stateOf(u.a_usd, u.a_from, u.a_to) })),
    creators,
  )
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
