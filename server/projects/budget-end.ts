import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { activeProjectPredicate } from '../db/project-predicates'
import { projectLastDaySql } from './end-date'
import { clearCondition } from '../alerts'
import { carriedOnBy, MAX_CARRY_STEPS } from '../allocations/carried-budget'
import { budgetEndsWithNothingAfter, coverEndOf, renewalTerms, renewalUntilDay, BUDGET_END_WARN_DAYS, type BudgetEndState } from '../../shared/projects/budget-end'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { rollupUnpriced } from '../usage/spend/unpriced'
import { lastDayOf } from '../../shared/budgets/period-words'
import type { BudgetEndAlert, BudgetEndRenewal } from '../../shared/projects/setup'

type Tx = PostgresJsDatabase<typeof schema>

export interface BudgetEndRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  type: string
  region_id: string
  ended: boolean
  project_last_day: string | null
  project_end_ts: string | null
  open_ended: boolean
  last_budget_day: string | null
  last_budget_ts: string | null
  ack_day: string | null
}

export const budgetEndKey = (projectId: string, lastBudgetDay: string): string => `project:${projectId}:${lastBudgetDay}`

const ISO = (col: string) => sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`)

// why(invariant): a budget is in force in full in every UTC calendar month its range touches, so its last day is the last day of the last month its exclusive end touches (a range ending exactly at a month start: the month before), the same day coverEndOf gives; a baseline or top-up with no end is open-ended and never runs out, and a top-up that runs past the baseline is coverage like any other budget.
// why(invariant): an answer stored under an earlier day of the same final month (the day before the exclusive end) answers this same end, so it still stands.
const SELECT_ROWS = (clock: ServerClock) => sql`
  SELECT p.id::text AS id, p.code, p.display_name, p.type, p.region_id::text AS region_id,
         (NOT ${activeProjectPredicate('p', clock.now)}) AS ended,
         ${projectLastDaySql(sql`p.end_date`)}::text AS project_last_day,
         CASE WHEN p.end_date IS NULL THEN NULL ELSE ${ISO('p.end_date')} END AS project_end_ts,
         COALESCE(b.open_ended, false) AS open_ended,
         b.last_day::text AS last_budget_day,
         CASE WHEN b.last_upper IS NULL THEN NULL ELSE ${ISO('b.last_upper')} END AS last_budget_ts,
         CASE WHEN EXISTS (SELECT 1 FROM project_budget_end_ack a
                            WHERE a.project_id = p.id
                              AND a.budget_end_day BETWEEN date_trunc('month', b.last_day)::date AND b.last_day)
              THEN b.last_day::text END AS ack_day
    FROM project p
    LEFT JOIN LATERAL (
      SELECT bool_or(upper_inf(al.effective)) AS open_ended,
             max(CASE WHEN upper_inf(al.effective) THEN NULL ELSE upper(al.effective) END) AS last_upper,
             max(CASE WHEN upper_inf(al.effective) THEN NULL
                      ELSE (date_trunc('month', (upper(al.effective) - interval '1 microsecond') AT TIME ZONE 'UTC') + interval '1 month' - interval '1 day')::date END) AS last_day
        FROM allocation al
       WHERE al.scope_type = 'project' AND al.scope_id = p.id
         AND al.teammate_id IS NULL AND al.allocation_kind IN ('baseline', 'top-up')
      HAVING bool_or(al.allocation_kind = 'baseline')
    ) b ON true`

export function stateOfRow(r: BudgetEndRow, today: string): BudgetEndState | null {
  return budgetEndsWithNothingAfter({
    today,
    lastBudgetDay: r.last_budget_day,
    openEnded: r.open_ended,
    projectLastDay: r.project_last_day,
    projectEnded: r.ended,
    acknowledgedDay: r.ack_day,
  })
}

export async function loadBudgetEndRow(tx: Tx, projectId: string, clock: ServerClock): Promise<BudgetEndRow | null> {
  const rows = await tx.execute<BudgetEndRow>(sql`${SELECT_ROWS(clock)} WHERE p.id = ${projectId}::uuid`)
  return [...rows][0] ?? null
}

// why(perf): only projects whose last budget day is inside the warning window are read, so the scan is bounded by the budgets about to run out.
export async function loadBudgetEndCandidates(tx: Tx, clock: ServerClock): Promise<BudgetEndRow[]> {
  const horizon = shiftUtcDay(clock.today, BUDGET_END_WARN_DAYS)
  const rows = await tx.execute<BudgetEndRow>(sql`
    ${SELECT_ROWS(clock)}
    WHERE b.last_day IS NOT NULL AND NOT COALESCE(b.open_ended, false)
      AND b.last_day <= ${horizon}::date
      AND ${activeProjectPredicate('p', clock.now)}`)
  return [...rows]
}

export const RECENT_MONTHS = 3

// why(invariant): with an end date the renewal runs to that end exactly as stored and counts the project's last day in full; with none it runs for as long again as the last budget (until it covers today), from and to a UTC month start or day.
function renewalUntil(
  row: Pick<BudgetEndRow, 'project_end_ts'>,
  fromTs: string,
  state: BudgetEndState,
  last: { fromDay: string; untilDay: string },
  today: string,
): { untilDay: string; until: string } | null {
  if (state.projectLastDay !== null) {
    return row.project_end_ts ? { untilDay: shiftUtcDay(state.projectLastDay, 1), until: row.project_end_ts } : null
  }
  const untilDay = renewalUntilDay(last, fromTs.slice(0, 10), today)
  return untilDay ? { untilDay, until: `${untilDay}${fromTs.slice(10)}` } : null
}

// why(invariant): renewing means the current budget again, so the amount is the last baseline budget's own monthly amount (one-off top-ups beside it are not carried); the project's recent spend is context beside it, never the amount.
// why(invariant): the last budget already holds its whole final month, so the renewal starts at the month start its cover ends at; a renewal that would start at or after its own end is not offered.
export function renewalFrom(
  row: Pick<BudgetEndRow, 'last_budget_ts' | 'project_end_ts'>,
  state: BudgetEndState,
  last: { monthlyUsd: number; fromDay: string; untilDay: string },
  recent: BudgetEndRenewal['recent'],
  today: string,
): BudgetEndRenewal | null {
  if (!row.last_budget_ts) return null
  const from = coverEndOf(row.last_budget_ts)
  const firstDay = from.slice(0, 10)
  const end = renewalUntil(row, from, state, last, today)
  const lastDay = end ? lastDayOf(end.until) : null
  if (!end || !lastDay || !(Date.parse(end.until) > Date.parse(from))) return null
  const terms = renewalTerms(last.monthlyUsd, { fromDay: firstDay, untilDay: end.untilDay })
  if (!terms) return null
  return {
    monthly_usd: terms.monthlyUsd.toFixed(2),
    total_usd: terms.totalUsd.toFixed(2),
    months: Math.round(terms.months * 100) / 100,
    from,
    until: end.until,
    first_day: firstDay,
    last_day: lastDay,
    recent,
  }
}

export function averageOfMonths(monthlyUsd: readonly number[]): BudgetEndRenewal['recent'] {
  if (monthlyUsd.length === 0) return null
  const mean = monthlyUsd.reduce((a, b) => a + b, 0) / monthlyUsd.length
  return { months: monthlyUsd.length, average_usd: Math.round(mean).toFixed(2) }
}

// why(invariant): only whole UTC months that have settled count, from the daily rollup, so a month still filling is never averaged in as a low one; months with no spend are not months of spend, and when one of those counted holds usage with no price there is no average, as skipping it or counting it as complete would both misstate one.
async function recentAverage(tx: Tx, projectId: string, settledThrough: string): Promise<BudgetEndRenewal['recent']> {
  const rows = await tx.execute<{ usd: string; unpriced: boolean }>(sql`
    SELECT sum(r.cost_usd)::text AS usd, bool_or(${rollupUnpriced('r')} > 0) AS unpriced
      FROM usage_rollup_daily r
     WHERE r.project_id = ${projectId}::uuid
       AND (date_trunc('month', r.day::timestamp) + interval '1 month' - interval '1 day')::date <= ${settledThrough}::date
     GROUP BY date_trunc('month', r.day::timestamp)
    HAVING sum(r.cost_usd) > 0 OR bool_or(${rollupUnpriced('r')} > 0)
     ORDER BY date_trunc('month', r.day::timestamp) DESC
     LIMIT ${RECENT_MONTHS}`)
  if ([...rows].some((r) => r.unpriced)) return null
  return averageOfMonths([...rows].map((r) => Number(r.usd)))
}

export async function loadBudgetEndAlert(tx: Tx, projectId: string, clock: ServerClock): Promise<BudgetEndAlert | null> {
  const row = await loadBudgetEndRow(tx, projectId, clock)
  if (!row) return null
  const state = stateOfRow(row, clock.today)
  if (!state) return null
  // why(invariant): the last budget is the baseline that ends last; its amount is its own monthly budget, and its months run from the start of the row it was first carried on from when its amount was changed along the way, else its own start (or the project's creation when it has none), to the UTC day of its exact end (at least one day), so a period that starts and ends at noon is as many months as one at midnight and one inside a single day still renews.
  const last = [
    ...(await tx.execute<{ monthly: string; from_day: string; until_day: string }>(sql`
      WITH RECURSIVE last AS (
        SELECT b.id, b.budget_usd, b.effective
          FROM allocation b
         WHERE b.scope_type = 'project' AND b.scope_id = ${projectId}::uuid
           AND b.teammate_id IS NULL AND b.allocation_kind = 'baseline' AND NOT upper_inf(b.effective)
         ORDER BY upper(b.effective) DESC
         LIMIT 1
      ), walk AS (
        SELECT l.id, l.effective, 0 AS step FROM last l
        UNION ALL
        SELECT prev.id, prev.effective, w.step + 1
          FROM walk w
          JOIN allocation next ON next.id = w.id AND next.scope_type = 'project'
          JOIN audit_event e ON e.id = next.created_event_id
          JOIN allocation prev ON ${carriedOnBy('prev', 'next', 'e')}
         WHERE w.step < ${MAX_CARRY_STEPS}
      )
      SELECT l.budget_usd::text AS monthly,
             (COALESCE(lower(f.effective), p.created_at) AT TIME ZONE 'UTC')::date::text AS from_day,
             (upper(l.effective) AT TIME ZONE 'UTC')::date::text AS until_day
        FROM last l
        CROSS JOIN LATERAL (SELECT w.effective FROM walk w ORDER BY w.step DESC LIMIT 1) f
        JOIN project p ON p.id = ${projectId}::uuid`)),
  ][0]
  if (!last) return null
  const recent = await recentAverage(tx, projectId, clock.settledThrough)
  // why(invariant): the alert stands whenever the worker would raise its Inbox item, renewal or not, so a $0 budget still offers "It is meant to end".
  const renewal = renewalFrom(row, state, { monthlyUsd: Number(last.monthly), fromDay: last.from_day, untilDay: last.until_day === last.from_day ? shiftUtcDay(last.from_day, 1) : last.until_day }, recent, clock.today)
  return {
    last_budget_day: state.lastBudgetDay,
    project_last_day: state.projectLastDay,
    days_left: state.daysLeft,
    renewal,
  }
}

// why(invariant): the choice is stored against one budget end; asking again for the same end changes nothing, and a budget that ends on another day is a new end that can warn again.
export async function acknowledgeBudgetEnd(
  tx: Tx,
  args: { projectId: string; budgetEndDay: string; actorTeammateId: string; clock: ServerClock; ipAddress: string | null; userAgent: string | null },
): Promise<{ acknowledged: boolean }> {
  const row = await loadBudgetEndRow(tx, args.projectId, args.clock)
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
  if (row.last_budget_day !== args.budgetEndDay || row.open_ended) {
    throw createError({ statusCode: 409, statusMessage: 'That is no longer this project\'s last budget day. Reload the page.' })
  }
  if (row.ack_day === args.budgetEndDay) return { acknowledged: false }
  const evt = await recordAuditEvent(tx, {
    eventType: 'project-budget-end-acknowledged',
    actorTeammateId: args.actorTeammateId,
    subjectKind: 'project',
    subjectId: args.projectId,
    payload: { budget_end_day: args.budgetEndDay, project_last_day: row.project_last_day },
    ipAddress: args.ipAddress,
    userAgent: args.userAgent,
  })
  const inserted = await tx.execute<{ project_id: string }>(sql`
    INSERT INTO project_budget_end_ack (project_id, budget_end_day, acknowledged_by, audit_event_id)
    VALUES (${args.projectId}::uuid, ${args.budgetEndDay}::date, ${args.actorTeammateId}::uuid, ${evt.id}::uuid)
    ON CONFLICT (project_id, budget_end_day) DO NOTHING
    RETURNING project_id::text AS project_id`)
  // why(invariant): the Inbox line closes now rather than at the next worker run, so a manager who has answered is not left looking at it.
  await clearCondition(tx, 'budget-ending', budgetEndKey(args.projectId, args.budgetEndDay))
  return { acknowledged: [...inserted].length > 0 }
}
