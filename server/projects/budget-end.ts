import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { recordAuditEvent } from '../db/audit'
import { clearCondition } from '../alerts'
import { budgetEndsWithNothingAfter, renewalTerms, BUDGET_END_WARN_DAYS, type BudgetEndState } from '../../shared/projects/budget-end'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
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

// why(invariant): a budget's last day is the UTC day before its exclusive end; a baseline or top-up with no end is open-ended and never runs out, and a top-up that runs past the baseline is coverage like any other budget.
const SELECT_ROWS = (clock: ServerClock) => sql`
  SELECT p.id::text AS id, p.code, p.display_name, p.type, p.region_id::text AS region_id,
         (p.end_date IS NOT NULL AND p.end_date <= ${clock.now}::timestamptz) AS ended,
         CASE WHEN p.end_date IS NULL THEN NULL
              ELSE ((p.end_date - interval '1 microsecond') AT TIME ZONE 'UTC')::date::text END AS project_last_day,
         CASE WHEN p.end_date IS NULL THEN NULL ELSE ${ISO('p.end_date')} END AS project_end_ts,
         COALESCE(b.open_ended, false) AS open_ended,
         b.last_day::text AS last_budget_day,
         CASE WHEN b.last_upper IS NULL THEN NULL ELSE ${ISO('b.last_upper')} END AS last_budget_ts,
         a.budget_end_day::text AS ack_day
    FROM project p
    LEFT JOIN LATERAL (
      SELECT bool_or(upper_inf(al.effective)) AS open_ended,
             max(CASE WHEN upper_inf(al.effective) THEN NULL ELSE upper(al.effective) END) AS last_upper,
             max(CASE WHEN upper_inf(al.effective) THEN NULL
                      ELSE ((upper(al.effective) - interval '1 microsecond') AT TIME ZONE 'UTC')::date END) AS last_day
        FROM allocation al
       WHERE al.scope_type = 'project' AND al.scope_id = p.id
         AND al.teammate_id IS NULL AND al.allocation_kind IN ('baseline', 'top-up')
      HAVING bool_or(al.allocation_kind = 'baseline')
    ) b ON true
    LEFT JOIN project_budget_end_ack a ON a.project_id = p.id AND a.budget_end_day = b.last_day`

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
      AND p.end_date IS NOT NULL
      AND NOT (p.end_date IS NOT NULL AND p.end_date <= ${clock.now}::timestamptz)`)
  return [...rows]
}

export const RECENT_MONTHS = 3

// why(invariant): renewing means the current budget again, so the amount is the last baseline budget's own monthly amount; the project's recent spend is context beside it, never the amount.
export function renewalFrom(
  row: Pick<BudgetEndRow, 'last_budget_ts' | 'project_end_ts'>,
  state: BudgetEndState,
  last: { totalUsd: number; fromDay: string; untilDay: string },
  recent: BudgetEndRenewal['recent'],
): BudgetEndRenewal | null {
  if (!row.last_budget_ts || !row.project_end_ts) return null
  const firstDay = row.last_budget_ts.slice(0, 10)
  const terms = renewalTerms(last, { fromDay: firstDay, untilDay: shiftUtcDay(state.projectLastDay, 1) })
  if (!terms) return null
  return {
    monthly_usd: terms.monthlyUsd.toFixed(2),
    total_usd: terms.totalUsd.toFixed(2),
    months: Math.round(terms.months * 100) / 100,
    from: row.last_budget_ts,
    until: row.project_end_ts,
    first_day: firstDay,
    last_day: state.projectLastDay,
    recent,
  }
}

export function averageOfMonths(monthlyUsd: readonly number[]): BudgetEndRenewal['recent'] {
  if (monthlyUsd.length === 0) return null
  const mean = monthlyUsd.reduce((a, b) => a + b, 0) / monthlyUsd.length
  return { months: monthlyUsd.length, average_usd: Math.round(mean).toFixed(2) }
}

// why(invariant): only whole UTC months that have settled count, from the daily rollup, so a month still filling is never averaged in as a low one; months with no spend are not months of spend.
async function recentAverage(tx: Tx, projectId: string, settledThrough: string): Promise<BudgetEndRenewal['recent']> {
  const rows = await tx.execute<{ usd: string }>(sql`
    SELECT sum(r.cost_usd)::text AS usd
      FROM usage_rollup_daily r
     WHERE r.project_id = ${projectId}::uuid
       AND (date_trunc('month', r.day::timestamp) + interval '1 month' - interval '1 day')::date <= ${settledThrough}::date
     GROUP BY date_trunc('month', r.day::timestamp)
    HAVING sum(r.cost_usd) > 0
     ORDER BY date_trunc('month', r.day::timestamp) DESC
     LIMIT ${RECENT_MONTHS}`)
  return averageOfMonths([...rows].map((r) => Number(r.usd)))
}

export async function loadBudgetEndAlert(tx: Tx, projectId: string, clock: ServerClock): Promise<BudgetEndAlert | null> {
  const row = await loadBudgetEndRow(tx, projectId, clock)
  if (!row) return null
  const state = stateOfRow(row, clock.today)
  if (!state) return null
  // why(invariant): the last budget is the baseline that ends last; its total counts the top-ups that overlap it, and its months run from its own start (or the project's creation when it has none) to its end.
  const last = [
    ...(await tx.execute<{ total: string; from_day: string; last_day: string }>(sql`
      SELECT (b.budget_usd + COALESCE((
                SELECT sum(t.budget_usd) FROM allocation t
                 WHERE t.scope_type = 'project' AND t.scope_id = b.scope_id AND t.teammate_id IS NULL
                   AND t.allocation_kind = 'top-up' AND t.effective && b.effective), 0))::text AS total,
             (COALESCE(lower(b.effective), p.created_at) AT TIME ZONE 'UTC')::date::text AS from_day,
             ((upper(b.effective) - interval '1 microsecond') AT TIME ZONE 'UTC')::date::text AS last_day
        FROM allocation b
        JOIN project p ON p.id = b.scope_id
       WHERE b.scope_type = 'project' AND b.scope_id = ${projectId}::uuid
         AND b.teammate_id IS NULL AND b.allocation_kind = 'baseline' AND NOT upper_inf(b.effective)
       ORDER BY upper(b.effective) DESC
       LIMIT 1`)),
  ][0]
  if (!last) return null
  const recent = await recentAverage(tx, projectId, clock.settledThrough)
  const renewal = renewalFrom(row, state, { totalUsd: Number(last.total), fromDay: last.from_day, untilDay: shiftUtcDay(last.last_day, 1) }, recent)
  if (!renewal) return null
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
