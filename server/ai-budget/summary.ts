import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { utcDayOfMonth, utcDaysInMonth } from '../../shared/reports/clock'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import { codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import type {
  AiBudgetClock,
  AiBudgetSummary,
  BudgetStatus,
  CodexIndicative,
  ForecastNoneReason,
  ToolStatus,
} from '../../shared/ai-budget/types'
import { readCompanyBudgets, sumBudget } from './budget-reader'
import { buildChart, loadForecastContext, openaiBilledMonth, openaiRunOf, type ForecastContext, type ToolRun } from './forecast-loader'
import { kindOfWork } from './usage-lane'
import { addCharges, chargeGap, chargeOf, type Charge } from '../usage/spend/charge'
import type { ChargeGap } from '../../shared/usage/charge-gap'
import { BILL_PROVIDERS, OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const CONSUMPTION_NOTE =
  'Budgets count consumption (credits used at the set price), not cash: buying a prepaid pool is not spend.'

export const SETTLE_RULE =
  "A day is settled when two full UTC days have passed since it ended (day + 3 <= today) and that tool's pull covered it. Unsettled days are drawn as such and left out of the forecast. Days are UTC."

export const round2 = (n: number): number => Math.round(n * 100) / 100

// why(invariant): settled_through is the latest day every connected tool has settled (age and pull coverage), never "yesterday"; null when a view has not loaded the forecast context or a tool has no settled day. An OpenAI bill with no settled day is left out (ToolRun.settledApart) and says so on its own row.
export function clockOf(now: Date, settledThrough: string | null = null): AiBudgetClock {
  return { now: now.toISOString(), today: now.toISOString().slice(0, 10), settled_through: settledThrough }
}

export type Incompleteness = boolean | 'only-adds'

// why(invariant): one entry per gap, true when it can only add to the amount. Then an amount that already passes a budget still does; any other gap can go either way.
export function incompletenessOf(gapsOnlyAdd: readonly boolean[]): Incompleteness {
  return gapsOnlyAdd.length === 0 ? false : gapsOnlyAdd.every(Boolean) ? 'only-adds' : true
}

export const runIncompleteness = (r: Pick<ToolRun, 'incomplete' | 'gapsOnlyAdd'>): Incompleteness =>
  incompletenessOf(r.incomplete.length > 0 ? [r.gapsOnlyAdd === true] : [])

// why(invariant): over on an amount that can only grow says over without an amount, because by how much is not known.
export function statusOf(a: {
  budget: number | null
  forecast: number | null
  incomplete: Incompleteness
}): { status: BudgetStatus; over_by_usd: number | null } {
  if (a.budget === null) return { status: 'no-budget', over_by_usd: null }
  if (a.incomplete === 'only-adds' && a.forecast !== null && a.forecast > a.budget) return { status: 'over', over_by_usd: null }
  if (a.incomplete) return { status: 'incomplete', over_by_usd: null }
  if (a.forecast === null) return { status: 'no-forecast', over_by_usd: null }
  return a.forecast > a.budget
    ? { status: 'over', over_by_usd: round2(a.forecast - a.budget) }
    : { status: 'on-track', over_by_usd: null }
}

const CODEX_IS = 'This is the Codex usage TokenScope attributed to people, priced at its own rates: indicative, not a bill, and left out of the billed total and the forecast. Usage TokenScope could not price is not in it.'

export const CODEX_NOTE = `No OpenAI bill is connected. ${CODEX_IS}`

export const CODEX_BILL_UNPRICED_NOTE = `OpenAI's bill is read, but it has no prices yet. ${CODEX_IS}`

export const CODEX_UNPRICED_NOTE = 'Some Codex usage has no price yet, so the amount is a lower bound: the rest is unknown, not $0.'

const lowerBoundOrUnknown = (usd: number): number | null => {
  const floor = codexLowerBoundUsd(usd)
  return floor === 0 ? null : floor
}

export function codexOf(ctx: ForecastContext): CodexIndicative {
  const unpriced = ctx.codex.unpricedMonths.filter((m) => m.startsWith(`${ctx.year}-`))
  const note = ctx.openaiBillUnpriced ? CODEX_BILL_UNPRICED_NOTE : CODEX_NOTE
  const priced = [...ctx.codex.monthUsd].filter(([m]) => m.startsWith(`${ctx.year}-`)).reduce((a, [, v]) => a + v, 0)
  return {
    indicative_usd: unpriced.length > 0 ? lowerBoundOrUnknown(priced) : ctx.codex.yearUsd,
    unpriced_months: unpriced,
    ...(ctx.openaiBillUnpriced ? { bill_unpriced: true as const } : {}),
    note: unpriced.length > 0 ? `${note} ${CODEX_UNPRICED_NOTE}` : note,
  }
}

// why(invariant): a month with only unpriced Codex usage is unknown (null), never $0, and so is a month not started; one with some priced usage shows that part rounded down to the cent (a lower bound, flagged by codex.unpriced_months).
export function codexMonth(ctx: ForecastContext, month: string): number | null {
  if (month > ctx.today.slice(0, 7)) return null
  const usd = ctx.codex.monthUsd.get(month) ?? 0
  return ctx.codex.unpricedMonths.includes(month) ? lowerBoundOrUnknown(usd) : round2(usd)
}

const noMonths = (): (number | null)[] => Array.from({ length: 12 }, () => null)

// why(invariant): Codex has no forecast, so its budget is judged on indicative usage so far: over once that passes the budget, otherwise the usual no-forecast state.
export function codexStatus(budget: number | null, spentUsd: number): { status: BudgetStatus; over_by_usd: number | null } {
  if (budget !== null && spentUsd > budget) return { status: 'over', over_by_usd: round2(spentUsd - budget) }
  return { status: statusOf({ budget, forecast: null, incomplete: false }).status, over_by_usd: null }
}

export function toolStatuses(ctx: ForecastContext, toolBudgets: Record<string, (number | null)[]>): ToolStatus[] {
  const codexBudget = sumBudget(toolBudgets.openai ?? noMonths())
  const codex: ToolStatus = {
    tool: 'openai',
    label: toolLabelOf('openai'),
    estimated: true,
    indicative: true,
    budget_year_usd: codexBudget,
    spent_usd: ctx.codex.yearUsd,
    no_bill: false,
    forecast_year_usd: null,
    ...codexStatus(codexBudget, ctx.codex.yearUsd),
    settled_through: null,
  }
  const billed = openaiRunOf(ctx.runs) !== undefined
  return [...ctx.runs.map((r) => {
    const budget = sumBudget(toolBudgets[r.tool] ?? noMonths())
    const st = statusOf({ budget, forecast: r.forecast.year_usd, incomplete: runIncompleteness(r) })
    return {
      tool: r.tool,
      label: r.label,
      estimated: r.estimated,
      budget_year_usd: budget,
      spent_usd: yearSpend([r], ctx.year).usd,
      ...spendFlag(yearSpend([r], ctx.year)),
      no_bill: r.noBill,
      not_chargeable_note: r.notChargeable,
      forecast_year_usd: r.forecast.year_usd,
      status: st.status,
      over_by_usd: st.over_by_usd,
      settled_through: r.forecast.settled_through,
    }
  }), ...(billed ? [] : [codex])]
}

export function monthTotal(run: ToolRun, month: string): number {
  const b = run.monthBills.get(month)
  return b ? b.meteredUsd + b.seatUsd + b.otherUsd : 0
}

// why(invariant): spend over tools and months: null when nothing in it has a price, and not complete when it is only the priced part.
export function monthSpend(runs: readonly ToolRun[], month: string): Charge {
  return rounded(addCharges(...runs.map((r) => chargeOf(monthTotal(r, month), !r.unpricedMonths?.has(month), 0))))
}

export function yearSpend(runs: readonly ToolRun[], year: number): Charge {
  return rounded(addCharges(...runs.map((r) => chargeOf(r.spentUsd, ![...(r.unpricedMonths ?? [])].some((m) => m.startsWith(`${year}-`)), 0))))
}

const rounded = (c: Charge): Charge => ({ ...c, usd: c.usd === null ? null : round2(c.usd) })

export function spendFlag(c: Charge): { spend_incomplete?: ChargeGap } {
  const gap = chargeGap(c)
  return gap ? { spend_incomplete: gap } : {}
}

// why(invariant): one tool's month; a month OpenAI has no bill line for is unknown, never $0.
export function toolMonthUsd(run: ToolRun, month: string): number | null {
  return run.tool === OPENAI_BILL_PROVIDER ? openaiBilledMonth(run, month) : round2(monthTotal(run, month))
}

// why(invariant): a tool left out of the company forecast is missing from it as a whole, whatever its own gaps are.
export function companyIncompleteness(ctx: Pick<ForecastContext, 'runs' | 'company'>): Incompleteness {
  const left = ctx.company.excluded.map((e) => e.tool)
  return incompletenessOf([
    ...ctx.runs.filter((r) => r.incomplete.length > 0 && !left.includes(r.tool)).map((r) => r.gapsOnlyAdd === true),
    ...left.map((t) => BILL_PROVIDERS[t].unpricedLines),
  ])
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
  const billed = yearSpend(ctx.runs.filter((r) => !r.estimated), args.year)
  const total = yearSpend(ctx.runs, args.year)
  const ms = ctx.runs.find((r) => r.tool === 'microsoft')
  const openai = openaiRunOf(ctx.runs)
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
    incomplete: companyIncompleteness(ctx),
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
      billed_usd: billed.usd,
      microsoft_estimated_usd: ms ? ms.spentUsd : null,
      total_usd: total.usd,
      ...spendFlag(total),
      includes_estimate: ms !== undefined,
      codex_indicative_usd: openai ? null : codexOf(ctx).indicative_usd,
      by_tool: [
        ...ctx.runs.map((r) => {
          const c = yearSpend([r], args.year)
          return { tool: r.tool, label: r.label, usd: c.usd, ...spendFlag(c), estimated: r.estimated }
        }),
        ...(openai ? [] : [{ tool: 'openai' as const, label: toolLabelOf('openai'), usd: round2(ctx.codex.yearUsd), estimated: true }]),
      ],
    },
    month: {
      month: kindMonth,
      budget_usd: budgets.company[Number(kindMonth.slice(5, 7)) - 1] ?? null,
      spent_usd: monthSpend(ctx.runs, kindMonth).usd,
      ...spendFlag(monthSpend(ctx.runs, kindMonth)),
      forecast_usd: monthForecast,
      days_left: inYear ? utcDaysInMonth(`${cur}-01`) - utcDayOfMonth(clock.today) + 1 : 0,
    },
    months: Array.from({ length: 12 }, (_, i) => {
      const m = `${args.year}-${String(i + 1).padStart(2, '0')}`
      const of = (t: BudgetToolKey) => {
        const r = ctx.runs.find((x) => x.tool === t)
        return r && !r.noBill ? round2(monthTotal(r, m)) : null
      }
      const spent = monthSpend(ctx.runs, m)
      return {
        month: m,
        state: m < cur ? ('billed' as const) : m === cur ? ('current' as const) : ('projected' as const),
        budget_usd: budgets.company[i] ?? null,
        anthropic_usd: of('anthropic'),
        github_usd: of('github'),
        microsoft_usd: of('microsoft'),
        openai_usd: openai ? openaiBilledMonth(openai, m) : codexMonth(ctx, m),
        spent_usd: spent.usd,
        ...spendFlag(spent),
        forecast_usd: m < cur ? spent.usd : (ctx.company.months[i]?.total_usd ?? null),
      }
    }),
    chart: { ...buildChart(ctx, budgets.company), notes: [...new Set(ctx.runs.flatMap((r) => r.shapeNotes))] },
    forecast: ctx.company,
    tools,
    codex: openai ? null : codexOf(ctx),
    ...(openai?.unread?.readFrom ? { openai_bill_from: openai.unread.readFrom } : {}),
    ...(openai?.unread?.missedDays.length ? { openai_missed_months: [...new Set(openai.unread.missedDays.map((d) => d.slice(0, 7)))] } : {}),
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
  'indicative-only': 'Indicative usage is not forecast: it is not a bill.',
}

export const toolLabelOf = (k: BudgetToolKey): string => BUDGET_TOOLS.find((t) => t.key === k)!.label
