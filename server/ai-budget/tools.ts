import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { utcDayOfMonth, utcDaysInMonth, shiftUtcDay } from '../../shared/reports/clock'
import type { BudgetToolKey } from '../../shared/schemas/ai-budget'
import type {
  AiBudgetTools,
  ClaudePanel,
  CodexPanel,
  GithubPanel,
  MicrosoftPanel,
  ToolPanelBase,
} from '../../shared/ai-budget/types'
import { OPENAI_BILL_PROVIDER } from '../../shared/usage/provider-capabilities'
import { readCompanyBudgets, sumBudget } from './budget-reader'
import { GITHUB_IDLE_DAYS, MICROSOFT_IDLE_DAYS, loadForecastContext, openaiRunOf, type ForecastContext, type ToolRun } from './forecast-loader'
import { clockOf, codexMonth, codexOf, codexStatus, monthSpend, round2, runIncompleteness, spendFlag, statusOf, toolMonthUsd, yearSpend, NO_FORECAST_WORDS } from './summary'
import { claudePeopleActive } from './usage-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const UNUSED_LIST_CAP = 200

function base(
  run: ToolRun,
  shape: ToolPanelBase['shape'],
  budgets: (number | null)[],
  today: string,
  year: number,
): ToolPanelBase {
  const cur = today.slice(0, 7)
  const inYear = cur.startsWith(`${year}-`)
  const mi = Number(cur.slice(5, 7)) - 1
  const budget = sumBudget(budgets)
  const st = statusOf({ budget, forecast: run.forecast.year_usd, incomplete: runIncompleteness(run) })
  const monthRows = run.forecast.months
  return {
    tool: run.tool,
    label: run.label,
    shape,
    budget_year_usd: budget,
    spent_year_usd: yearSpend([run], year).usd,
    ...spendFlag(yearSpend([run], year)),
    no_bill: run.noBill,
    not_chargeable_note: run.notChargeable,
    forecast_year_usd: run.forecast.year_usd,
    status: st.status,
    over_by_usd: st.over_by_usd,
    forecast: run.forecast,
    month: {
      month: inYear ? cur : `${year}-12`,
      budget_usd: budgets[inYear ? mi : 11] ?? null,
      spent_usd: run.noBill ? null : toolMonthUsd(run, inYear ? cur : `${year}-12`),
      ...spendFlag(monthSpend([run], inYear ? cur : `${year}-12`)),
      days_left: inYear ? utcDaysInMonth(`${cur}-01`) - utcDayOfMonth(today) + 1 : 0,
    },
    chart: monthRows.map((m, i) => ({
      month: m.month,
      spent_usd: run.noBill ? null : toolMonthUsd(run, m.month),
      ...spendFlag(monthSpend([run], m.month)),
      budget_usd: budgets[i] ?? null,
    })),
  }
}

function codexPanel(ctx: ForecastContext, budgets: (number | null)[], year: number): CodexPanel {
  const cur = ctx.today.slice(0, 7)
  const inYear = cur.startsWith(`${year}-`)
  const month = inYear ? cur : `${year}-12`
  const budget = sumBudget(budgets)
  const codex = codexOf(ctx)
  return {
    tool: 'openai',
    label: 'OpenAI Codex',
    shape: 'indicative-usage',
    indicative: true,
    codex,
    budget_year_usd: budget,
    spent_year_usd: ctx.codex.yearUsd,
    no_bill: false,
    forecast_year_usd: null,
    ...codexStatus(budget, ctx.codex.yearUsd),
    forecast: {
      tool: 'openai', label: 'OpenAI Codex', estimated: true, status: 'none', reason: 'indicative-only',
      settled_day_count: 0, settled_through: null, daily_mean_usd: null, months: [], year_usd: null,
      basis_current: NO_FORECAST_WORDS['indicative-only'], basis_later: '', incomplete: [],
    },
    month: {
      month,
      budget_usd: budgets[inYear ? Number(cur.slice(5, 7)) - 1 : 11] ?? null,
      spent_usd: codexMonth(ctx, month),
      days_left: inYear ? utcDaysInMonth(`${cur}-01`) - utcDayOfMonth(ctx.today) + 1 : 0,
    },
    chart: Array.from({ length: 12 }, (_, i) => {
      const m = `${year}-${String(i + 1).padStart(2, '0')}`
      return { month: m, spent_usd: codexMonth(ctx, m), budget_usd: budgets[i] ?? null }
    }),
  }
}

export async function buildTools(
  tx: Tx,
  args: { now: Date; year: number; microsoftOn: boolean; selectedTool: BudgetToolKey | null; namesVisible: boolean },
): Promise<AiBudgetTools> {
  const [budgets, ctx] = await Promise.all([
    readCompanyBudgets(tx, args.year),
    loadForecastContext(tx, { now: args.now, year: args.year, microsoftOn: args.microsoftOn, withDrivers: false }),
  ])
  const clock = clockOf(args.now, ctx.settledThrough)
  const none: (number | null)[] = Array.from({ length: 12 }, () => null)
  const panels: AiBudgetTools['panels'] = []

  for (const run of ctx.runs) {
    const b = base(run, 'metered', budgets.tools[run.tool] ?? none, ctx.today, args.year)
    if (run.tool === 'anthropic') {
      const claude: ClaudePanel = {
        ...b,
        shape: 'metered',
        people_active_month: await claudePeopleActive(tx, ctx.today.slice(0, 7)),
        seats_entered: null,
      }
      panels.push(claude)
    } else if (run.tool === 'github' && ctx.github) {
      const u = ctx.github.unused
      const seats = ctx.github.seats
      const rows = u.unused
        .slice(0, UNUSED_LIST_CAP)
        .map((s) => ({ person: s.person, teammate_id: s.teammateId, last_activity_at: s.lastActivityAt, monthly_cost_usd: s.monthlyCostUsd }))
      const gh: GithubPanel = {
        ...b,
        shape: 'seats-plus-credits',
        seats: {
          paid: u.seatsTotal,
          active: u.seatsTotal - u.unusedCount - u.ageUnknownCount,
          unused: u.unusedCount,
          age_unknown: u.ageUnknownCount,
          price_usd: seats?.priceUsd ?? null,
          monthly_base_usd: seats && seats.priceUsd !== null ? round2(seats.count * seats.priceUsd) : null,
          unused_monthly_usd: u.unusedMonthlyCostUsd,
          window_days: GITHUB_IDLE_DAYS,
        },
        seats_usd_year: round2([...run.monthBills].filter(([m]) => m.startsWith(`${args.year}-`)).reduce((a, [, v]) => a + v.seatUsd, 0)),
        credits_usd_year: round2([...run.monthBills].filter(([m]) => m.startsWith(`${args.year}-`)).reduce((a, [, v]) => a + v.meteredUsd, 0)),
        unused_list: args.namesVisible ? { rows, total: u.unusedCount, shown: rows.length } : null,
      }
      panels.push(gh)
    } else if (run.tool === OPENAI_BILL_PROVIDER) {
      panels.push({ ...b, shape: 'metered' })
    } else if (run.tool === 'microsoft' && ctx.microsoft) {
      const m = ctx.microsoft.month
      const ro = m.runout
      const seats = m.seats
      const ms: MicrosoftPanel = {
        ...b,
        shape: 'prepaid-then-payg',
        estimated: true,
        month_funding: {
          month: m.month,
          credits: m.funding.reduce((a, f) => a + f.credits, 0),
          charged_usd: m.chargeback.usd,
          split: m.funding.map((f) => ({ funding_class: f.fundingClass, credits: f.credits, charged: f.charged })),
        },
        pool: {
          prepaid_remaining: m.balance.prepaidRemaining,
          balance_day: m.balance.day,
          burn_per_day: ro?.kind === 'projection' ? ro.dailyBurn : null,
          run_out_in_days: ro?.kind === 'projection' ? ro.days : null,
          run_out_day: ro?.kind === 'projection' ? shiftUtcDay(ctx.today, Math.round(ro.days)) : null,
          runout_kind: ro === null ? 'not-current-month' : ro.kind === 'projection' ? 'projection' : ro.reason,
        },
        services: m.services.map((s) => ({ service_id: s.serviceId, credits: s.credits })),
        idle: seats
          ? { window_days: MICROSOFT_IDLE_DAYS, seats: seats.seats, idle: seats.idle, is_estimate: seats.idleIsEstimate, idle_monthly_usd: seats.idleMonthlyUsd }
          : null,
        missing_days: m.missingDays,
      }
      panels.push(ms)
    }
  }

  const billedOpenai = openaiRunOf(ctx.runs) !== undefined
  if (!billedOpenai) panels.push(codexPanel(ctx, budgets.tools.openai ?? none, args.year))

  const companyBudget = sumBudget(budgets.company)
  const toolBudgets = [...ctx.runs, ...(billedOpenai ? [] : [{ tool: 'openai' as const, label: 'OpenAI Codex' }])].map((r) => ({ tool: r.tool, label: r.label, budget_usd: sumBudget(budgets.tools[r.tool] ?? none) }))
  const toolSum = round2(toolBudgets.reduce((a, t) => a + (t.budget_usd ?? 0), 0))
  const diff = companyBudget === null ? null : round2(companyBudget - toolSum)
  const companyForecast = ctx.company.year_usd
  const spent = yearSpend(ctx.runs, args.year)
  return {
    view: 'by-tool',
    year: args.year,
    clock,
    selected_tool: args.selectedTool,
    panels,
    footer: {
      company_budget_usd: companyBudget,
      tool_budgets_usd: toolSum,
      tools: toolBudgets,
      difference_usd: diff === null ? null : Math.abs(diff),
      direction: diff === null ? 'not-comparable' : diff === 0 ? 'equal' : diff > 0 ? 'company-not-given-to-tools' : 'tools-exceed-company',
      spent_usd: spent.usd,
      ...spendFlag(spent),
      forecast_usd: companyForecast,
      left_out: ctx.runs.filter((r) => r.noBill && !r.notChargeable).map((r) => r.label),
      not_chargeable: ctx.runs.flatMap((r) => (r.notChargeable ? [{ tool: r.tool, label: r.label, note: r.notChargeable }] : [])),
      over_by_usd: companyBudget !== null && companyForecast !== null && companyForecast > companyBudget && ctx.company.excluded.length === 0
        ? round2(companyForecast - companyBudget)
        : null,
    },
  }
}
