import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { utcDayOfMonth, utcDaysInMonth } from '../../shared/reports/clock'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import type {
  AiBudgetClock,
  AiBudgetSummary,
  BudgetStatus,
  ForecastNoneReason,
  ToolStatus,
} from '../../shared/ai-budget/types'
import { readCompanyBudgets, sumBudget } from './budget-reader'
import { buildChart, loadForecastContext, type ForecastContext, type ToolRun } from './forecast-loader'
import { kindOfWork } from './usage-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const CONSUMPTION_NOTE =
  'Budgets count consumption (credits used at the set price), not cash: buying a prepaid pool is not spend.'

export const SETTLE_RULE =
  "A day is settled when two full UTC days have passed since it ended (day + 3 <= today) and that tool's pull covered it. Unsettled days are drawn as such and left out of the forecast. Days are UTC."

export const round2 = (n: number): number => Math.round(n * 100) / 100

// why(invariant): settled_through is the latest day every connected tool has settled (age and pull coverage), never "yesterday"; null when a view has not loaded the forecast context or a tool has no settled day.
export function clockOf(now: Date, settledThrough: string | null = null): AiBudgetClock {
  return { now: now.toISOString(), today: now.toISOString().slice(0, 10), settled_through: settledThrough }
}

export function statusOf(a: {
  budget: number | null
  forecast: number | null
  incomplete: boolean
}): { status: BudgetStatus; over_by_usd: number | null } {
  if (a.budget === null) return { status: 'no-budget', over_by_usd: null }
  if (a.incomplete) return { status: 'incomplete', over_by_usd: null }
  if (a.forecast === null) return { status: 'no-forecast', over_by_usd: null }
  return a.forecast > a.budget
    ? { status: 'over', over_by_usd: round2(a.forecast - a.budget) }
    : { status: 'on-track', over_by_usd: null }
}

const noMonths = (): (number | null)[] => Array.from({ length: 12 }, () => null)

export function toolStatuses(ctx: ForecastContext, toolBudgets: Record<string, (number | null)[]>): ToolStatus[] {
  return ctx.runs.map((r) => {
    const budget = sumBudget(toolBudgets[r.tool] ?? noMonths())
    const st = statusOf({ budget, forecast: r.forecast.year_usd, incomplete: r.incomplete.length > 0 })
    return {
      tool: r.tool,
      label: r.label,
      estimated: r.estimated,
      budget_year_usd: budget,
      spent_usd: r.spentUsd,
      no_bill: r.noBill,
      forecast_year_usd: r.forecast.year_usd,
      status: st.status,
      over_by_usd: st.over_by_usd,
      settled_through: r.forecast.settled_through,
    }
  })
}

export function monthTotal(run: ToolRun, month: string): number {
  const b = run.monthBills.get(month)
  return b ? b.meteredUsd + b.seatUsd + b.otherUsd : 0
}

export async function buildSummary(
  tx: Tx,
  args: { now: Date; year: number; microsoftOn: boolean; selectedTool: BudgetToolKey | null },
): Promise<AiBudgetSummary> {
  const [budgets, ctx] = await Promise.all([
    readCompanyBudgets(tx, args.year),
    loadForecastContext(tx, { now: args.now, year: args.year, microsoftOn: args.microsoftOn }),
  ])
  const clock = clockOf(args.now, ctx.settledThrough)
  const companyBudget = sumBudget(budgets.company)
  const tools = toolStatuses(ctx, budgets.tools)
  const billed = ctx.runs.filter((r) => !r.estimated).reduce((a, r) => a + r.spentUsd, 0)
  const ms = ctx.runs.find((r) => r.tool === 'microsoft')
  const incomplete = [...new Set(ctx.runs.flatMap((r) => r.incomplete))]
  const cur = clock.today.slice(0, 7)
  const inYear = cur.startsWith(`${args.year}-`)
  const monthIdx = Number(cur.slice(5, 7)) - 1
  const monthForecast =
    inYear && ctx.company.included.length > 0
      ? round2(
          ctx.runs
            .filter((r) => ctx.company.included.includes(r.tool))
            .reduce((a, r) => a + (r.forecast.months[monthIdx]?.total_usd ?? 0), 0),
        )
      : null
  const companyStatus = statusOf({
    budget: companyBudget,
    forecast: ctx.company.year_usd,
    incomplete: incomplete.length > 0 || ctx.company.excluded.length > 0,
  })
  const kindMonth = inYear ? cur : `${args.year}-12`

  return {
    view: 'overview',
    year: args.year,
    clock,
    lens: 'billed',
    consumption_note: CONSUMPTION_NOTE,
    settle_rule: SETTLE_RULE,
    budget: { set: companyBudget !== null, year_usd: companyBudget, months_usd: budgets.company },
    spent: {
      billed_usd: round2(billed),
      microsoft_estimated_usd: ms ? ms.spentUsd : null,
      total_usd: round2(billed + (ms?.spentUsd ?? 0)),
      includes_estimate: ms !== undefined,
      by_tool: ctx.runs.map((r) => ({ tool: r.tool, label: r.label, usd: r.spentUsd, estimated: r.estimated })),
    },
    month: {
      month: kindMonth,
      budget_usd: budgets.company[Number(kindMonth.slice(5, 7)) - 1] ?? null,
      spent_usd: round2(ctx.runs.reduce((a, r) => a + monthTotal(r, kindMonth), 0)),
      forecast_usd: monthForecast,
      days_left: inYear ? utcDaysInMonth(`${cur}-01`) - utcDayOfMonth(clock.today) + 1 : 0,
    },
    months: Array.from({ length: 12 }, (_, i) => {
      const m = `${args.year}-${String(i + 1).padStart(2, '0')}`
      const of = (t: BudgetToolKey) => {
        const r = ctx.runs.find((x) => x.tool === t)
        return r && !r.noBill ? round2(monthTotal(r, m)) : null
      }
      const spent = round2(ctx.runs.reduce((a, r) => a + monthTotal(r, m), 0))
      return {
        month: m,
        state: m < cur ? ('billed' as const) : m === cur ? ('current' as const) : ('projected' as const),
        budget_usd: budgets.company[i] ?? null,
        anthropic_usd: of('anthropic'),
        github_usd: of('github'),
        microsoft_usd: of('microsoft'),
        spent_usd: spent,
        forecast_usd: m < cur ? spent : (ctx.company.months[i]?.total_usd ?? null),
      }
    }),
    chart: { ...buildChart(ctx, budgets.company), notes: [...new Set(ctx.runs.flatMap((r) => r.shapeNotes))] },
    forecast: ctx.company,
    tools,
    company_status: companyStatus,
    drivers: ctx.drivers,
    drivers_unchecked: ctx.driversUnchecked,
    unsettled_days: ctx.runs.map((r) => ({ tool: r.tool, days: r.unsettledDays.filter((d) => d.startsWith(`${args.year}-`)) })),
    incomplete,
    kind_of_work: await kindOfWork(tx, kindMonth),
    selected_tool: args.selectedTool,
  }
}

export const NO_FORECAST_WORDS: Record<ForecastNoneReason, string> = {
  'fewer-than-14-settled-days': 'Too little history: fewer than 14 settled, complete days.',
  'no-settled-days-in-window': 'No settled, complete days yet.',
  'year-not-started': 'This year has not started: there is nothing to forecast from.',
  'no-bill': 'No bill received yet for this year.',
}

export const toolLabelOf = (k: BudgetToolKey): string => BUDGET_TOOLS.find((t) => t.key === k)!.label
