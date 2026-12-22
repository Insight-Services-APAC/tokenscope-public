import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { completeProjectSpend } from '../usage/complete-spend'
import { fetchAgentTotalsForProjects } from '../agent-cost/project-agent-totals'
import { agentCostOn } from '../agent-cost/config'
import { shiftUtcDay } from '../../shared/reports/clock'
import { projectLastDaySql } from './end-date'

type Tx = PostgresJsDatabase<typeof schema>

export const SUGGESTION_MIN_PROJECTS = 3
// why(perf): the most recently ended projects stand for the type; one spend read covers all of them, so its cost is bounded.
export const SUGGESTION_MAX_PROJECTS = 60
export const SUGGESTION_MIN_SPAN_DAYS = 28
const DAYS_PER_MONTH = 30.4375

export interface BudgetSuggestion {
  count: number
  median_usd: string
  min_usd: string
  max_usd: string
}

export function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

// why(invariant): the whole-dollar rounding is the field's own format, so "Use this" fills a value the budget field accepts.
const usd = (n: number): string => Math.round(n).toFixed(2)

export function suggestionFromMonthly(monthly: readonly number[]): BudgetSuggestion | null {
  if (monthly.length < SUGGESTION_MIN_PROJECTS) return null
  const sorted = [...monthly].sort((a, b) => a - b)
  // why(invariant): a median that rounds to $0 would show "about $0 a month" and fill a budget the form refuses, so no hint is better than that one.
  if (Math.round(median(sorted)) <= 0) return null
  return {
    count: sorted.length,
    median_usd: usd(median(sorted)),
    min_usd: usd(sorted[0]!),
    max_usd: usd(sorted[sorted.length - 1]!),
  }
}

interface EndedProject extends Record<string, unknown> {
  id: string
  created_day: string
  end_day: string
  first_spend_day: string | null
  first_agent_day: string | null
}

const earlier = (a: string, b: string | null): string => (b !== null && b < a ? b : a)

// why(rls): RLS does not execute for the app connection, so the type and region are predicates here.
// why(security): no restriction to the caller's own region is applied on purpose: the result is an aggregate (median, minimum, maximum) of three or more ended projects, which is low-rated rollup data, and the request form already lets anyone pick any region.
export async function suggestMonthlyBudget(
  tx: Tx,
  scope: { type: string; regionId: string },
  settledThrough: string,
): Promise<BudgetSuggestion | null> {
  // why(invariant): only a project whose last day has settled counts, so a day still filling is never counted as a whole day of its span; end_date is exclusive (the project has ended from that instant), so its last day is the day before, as the outlook frame and budget-end.ts read it.
  // why(invariant): the minimum life is measured on the same inclusive UTC-day life the average divides by (from the earliest of creation, first spend and first agent cost), and before the sample is limited.
  const ended = [
    ...(await tx.execute<EndedProject>(sql`
      SELECT x.id, x.created_day, x.end_day, x.first_spend_day, x.first_agent_day
        FROM (
      SELECT p.id::text AS id,
             p.end_date AS end_ts,
             (p.created_at AT TIME ZONE 'UTC')::date::text AS created_day,
             ${projectLastDaySql(sql`p.end_date`)}::text AS end_day,
             (SELECT MIN(r.day)::text FROM usage_rollup_daily r WHERE r.project_id = p.id) AS first_spend_day,
             ${
               agentCostOn()
                 ? sql`(SELECT min(c.day)::text
                          FROM agent_project_link l
                          JOIN agent_cost_day c ON c.agent_id = l.agent_id
                           AND c.day BETWEEN l.from_day AND least(coalesce(l.to_day, ${settledThrough}::date), ${settledThrough}::date)
                         WHERE l.project_id = p.id)`
                 : sql`NULL::text`
             } AS first_agent_day
        FROM project p
       WHERE p.region_id = ${scope.regionId}::uuid
         AND p.type = ${scope.type}
         AND p.end_date IS NOT NULL
         AND ${projectLastDaySql(sql`p.end_date`)} <= ${settledThrough}::date
        ) x
       WHERE x.end_day::date
             - LEAST(x.created_day::date,
                     COALESCE(x.first_spend_day::date, x.created_day::date),
                     COALESCE(x.first_agent_day::date, x.created_day::date))
             + 1 >= ${SUGGESTION_MIN_SPAN_DAYS}
       ORDER BY x.end_ts DESC
       LIMIT ${SUGGESTION_MAX_PROJECTS}
    `)),
  ]
  if (ended.length < SUGGESTION_MIN_PROJECTS) return null

  // why(invariant): the life of a project is the close-out's own: the earliest of its creation, first spend and first agent cost day, through its end day (the frame resolveOutlookFrame builds), so the span a project's spend is counted in is the span it is divided by.
  const spans = ended.map((p) => {
    const from = earlier(earlier(p.created_day, p.first_spend_day), p.first_agent_day)
    return { id: p.id, from, to: p.end_day < from ? from : p.end_day }
  })
  const startDay = spans.reduce((m, x) => (x.from < m ? x.from : m), spans[0]!.from)
  const endDay = spans.reduce((m, x) => (x.to > m ? x.to : m), spans[0]!.to)
  const [people, agents] = await Promise.all([
    completeProjectSpend(
      tx,
      { startIso: `${startDay}T00:00:00.000Z`, endIso: `${shiftUtcDay(endDay, 1)}T00:00:00.000Z` },
      {
        projectIds: spans.map((x) => x.id),
        spans: spans.map((x) => ({ projectId: x.id, startIso: `${x.from}T00:00:00.000Z`, endIso: `${shiftUtcDay(x.to, 1)}T00:00:00.000Z` })),
      },
    ),
    // why(invariant): the budget is compared against people plus agents' run cost, so the suggestion counts both; the agent read is one statement pair over the union window and each project keeps only the days inside its own span.
    fetchAgentTotalsForProjects(tx, spans.map((x) => x.id), startDay, endDay, settledThrough),
  ])

  const monthly: number[] = []
  for (const x of spans) {
    let agentUsd = 0
    for (const [day, usdDay] of agents.get(x.id)?.daily ?? []) if (day >= x.from && day <= x.to) agentUsd += usdDay
    const total = (people.get(x.id)?.costUsd ?? 0) + agentUsd
    // why(invariant): a project that never spent says nothing about what a budget should be, so it does not count towards the three or drag the median down.
    if (total <= 0) continue
    const days = (Date.parse(`${x.to}T00:00:00Z`) - Date.parse(`${x.from}T00:00:00Z`)) / 86_400_000 + 1
    monthly.push(total / (days / DAYS_PER_MONTH))
  }
  return suggestionFromMonthly(monthly)
}
