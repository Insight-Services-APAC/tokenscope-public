import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { m365Aggregates, m365DisclosureOf, rollupLive, type M365AggregateRow } from './m365-lane'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { buildBudgetHistory, type BudgetState, type BudgetWho, type PoolAllocationHistory } from '../projects/budget-replay'
import { activityKey, activityLabel } from './activity-key'
import { poolRowsOfMonth, utcMonthsOfDays } from '../projects/pool-month'
import { projectLastDaySql } from '../projects/end-date'
import { utcMonthStartInstant } from '../../shared/reports/clock'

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
           ${projectLastDaySql(sql`p.end_date`)}::text AS end_day,
           (SELECT MIN(r.day)::text FROM usage_rollup_daily r WHERE r.project_id = p.id) AS first_spend_day,
           (p.end_date IS NOT NULL AND p.end_date <= ${nowIso}::timestamptz) AS ended
      FROM project p
     WHERE p.id = ${projectId}::uuid
  `)
  return { createdDay: row!.created_day, endDay: row!.end_day, firstSpendDay: row!.first_spend_day, ended: row!.ended }
}

export interface ProjectFrameBudget {
  budgetUsd: number
  approvalMonths: number
}

// why(invariant): a budget is an amount a month: the frame's budget adds each UTC calendar month's (poolRowsOfMonth: the baseline set last touching that month plus its top-ups), so a one-month top-up counts only in its month and a month frame is the one-month case.
// why(invariant): approvalMonths is how many of those months, from the UTC month of approvalAt on, the baseline in force at approvalAt overlaps, read with the predicate and month start approval uses (budget-requests.ts), because an approved request becomes a top-up from that month to that baseline's end.
// why(perf): one statement for both figures, so the outlook's batched read gains no read.
export async function fetchProjectFrameBudget(db: AnyDb, projectId: string, span: { fromDay: string; toDay: string }, approvalAt: string): Promise<ProjectFrameBudget> {
  const approvalFrom = utcMonthStartInstant(approvalAt.slice(0, 10))
  const [row] = await db.execute<{ usd: string; approval_months: number }>(sql`
    WITH m AS (
      SELECT ms, tstzrange(ms AT TIME ZONE 'UTC', (ms + interval '1 month') AT TIME ZONE 'UTC', '[)') AS r
        FROM ${utcMonthsOfDays(span.fromDay, span.toDay)} AS g(ms)
    )
    SELECT (SELECT COALESCE(SUM(c.budget_usd), 0) FROM m CROSS JOIN LATERAL (${poolRowsOfMonth(sql`${projectId}::uuid`, sql`m.ms`)}) c)::text AS usd,
           (SELECT count(*) FROM m
              JOIN (SELECT b.effective FROM allocation b
                     WHERE b.scope_type = 'project' AND b.scope_id = ${projectId}::uuid
                       AND b.teammate_id IS NULL AND b.allocation_kind = 'baseline'
                       AND b.effective @> ${approvalAt}::timestamptz
                     LIMIT 1) base ON base.effective && m.r
             WHERE m.ms >= (${approvalFrom}::timestamptz AT TIME ZONE 'UTC'))::int AS approval_months
  `)
  return { budgetUsd: Number(row?.usd ?? 0), approvalMonths: Number(row?.approval_months ?? 0) }
}

const isoSql = (expr: ReturnType<typeof sql>) =>
  sql`CASE WHEN isfinite(${expr}) THEN to_char(${expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`

const stateOf = (usd: string | null, from: string | null, to: string | null): BudgetState => ({ amountUsd: Number(usd ?? 0), from, to })

// why(perf): bounded to this project's pool allocations whose current or earlier range overlaps the frame's UTC months, their update events recorded before the end of the frame's last month plus each one's first (its "before" is the state at creation), and the creating events those rows name; every read is by id or by the (subject_kind, subject_id, ts_recorded) index.
// why(invariant): the bounds are the whole UTC months the frame touches, as fetchProjectFrameBudget reads the budget, so a top-up ending 10 Jun counts in June's history for a frame starting 16 Jun as it counts in June's budget, and the month rule can be rebuilt from the history.
// why(invariant): each allocation is replayed from created_at and its own audit events; the asker and approver come from its creating event, and no state is matched across rows.
export async function fetchProjectBudgetHistory(db: AnyDb, projectId: string, frame: { from: string; to: string }): Promise<PoolAllocationHistory[]> {
  const frameStart = sql`(date_trunc('month', ${frame.from}::date::timestamp) AT TIME ZONE 'UTC')`
  const frameEnd = sql`((date_trunc('month', ${frame.to}::date::timestamp) + interval '1 month') AT TIME ZONE 'UTC')`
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

export interface OlderProjectSpend {
  daily: Map<string, number>
  tools: { tool: string; basis: string; costUsd: number; unpriced?: boolean }[]
  kinds: { activity: string | null; costUsd: number; unpriced?: boolean }[]
  dollarsIncomplete: string | null
  unpricedMonths: string[]
  lowerBound: boolean
}

// why(perf): days before the refresh horizon come from the daily rollup in one statement, and days before denseFrom collapse to one row per month so a long project stays bounded.
export async function fetchProjectOlderSpend(
  db: AnyDb,
  projectId: string,
  fromDay: string,
  beforeDay: string,
  denseFrom: string,
): Promise<OlderProjectSpend> {
  const rows = await db.execute<M365AggregateRow & { day: string; tool: string; basis: string; activity: string | null; cost_usd: string; unpriced: string }>(sql`
    SELECT g.*, ${activityLabel(sql`g.k`)} AS activity FROM (
    SELECT (CASE WHEN u.day >= ${denseFrom}::date THEN u.day ELSE GREATEST(date_trunc('month', u.day::timestamp)::date, ${fromDay}::date) END)::text AS day, u.tool, u.basis, ${activityKey(sql`u.activity`)} AS k,
           COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
           (COALESCE(SUM(u.unpriced_tokens), 0) + COALESCE(SUM(u.unpriced_records), 0))::text AS unpriced,
           ${m365Aggregates(sql`u.day`)}
      FROM ${rollupLive} u
     WHERE u.project_id = ${projectId}::uuid
       AND u.day >= ${fromDay}::date AND u.day < ${beforeDay}::date
     GROUP BY 1, u.tool, u.basis, ${activityKey(sql`u.activity`)}
    ) g
  `)
  const list = [...rows]
  const daily = new Map<string, number>()
  const tools = new Map<string, { tool: string; basis: string; costUsd: number; unpriced?: boolean }>()
  const kinds = new Map<string, { activity: string | null; costUsd: number; unpriced?: boolean }>()
  const months = new Set<string>()
  let lowerBound = false
  for (const r of list) {
    if (Number(r.unpriced) > 0) lowerBound = true
    const usd = Number(r.cost_usd)
    daily.set(r.day, (daily.get(r.day) ?? 0) + usd)
    const t = tools.get(`${r.tool}|${r.basis}`) ?? { tool: r.tool, basis: r.basis, costUsd: 0 }
    t.costUsd += usd
    const unpriced = Number(r.unpriced) > 0 || Number(r.m365_unpriced_credits) > 0
    if (unpriced) t.unpriced = true
    tools.set(`${r.tool}|${r.basis}`, t)
    const k = kinds.get(r.activity ?? '') ?? { activity: r.activity, costUsd: 0 }
    k.costUsd += usd
    if (unpriced) k.unpriced = true
    kinds.set(r.activity ?? '', k)
    for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  }
  return { daily, tools: [...tools.values()], kinds: [...kinds.values()], dollarsIncomplete: m365IncompleteNote([...months].sort()), unpricedMonths: [...months].sort(), lowerBound }
}
