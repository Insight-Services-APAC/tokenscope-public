import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { consola } from 'consola'
import { isPreviewOn } from '../db/preview-features'
import { syncBudgetAlerts, type BudgetAlertFacts, type BudgetAlertResult } from '../alerts/budget-alerts'
import { copilotFinanceMode } from '../reports/copilot-mode'
import { sumBudget, readCompanyBudgets } from './budget-reader'
import { loadForecastContext } from './forecast-loader'
import { buildUnits } from './units'
import type { ForecastContext } from './forecast-loader'
import type { BudgetToolKey } from '../../shared/schemas/ai-budget'
import type { UnitRow } from '../../shared/ai-budget/types'
import { connectedTenant } from '../m365/tenant'
import { round2 } from './summary'

type Db = PostgresJsDatabase<Record<string, unknown>>

const cents = (usd: number): number => Math.round(usd * 100)

export async function computeBudgetAlertFacts(db: Db, now: Date): Promise<BudgetAlertFacts> {
  const year = now.getUTCFullYear()
  const month = now.toISOString().slice(0, 7)
  const microsoftOn = (await isPreviewOn(db as never, 'm365-copilot')) && (await connectedTenant(db)) !== null
  const [budgets, ctx] = await Promise.all([
    readCompanyBudgets(db, year),
    loadForecastContext(db, { now, year, microsoftOn, withDrivers: false }),
  ])
  const units = await buildUnits(db, {
    now,
    year,
    month,
    unit: null,
    audience: { kind: 'all', grants: {} as never },
    copilotMode: copilotFinanceMode(),
    microsoftOn,
    people: { limit: 1, cursor: null, q: null },
  })
  const companyBudget = sumBudget(budgets.company)
  return budgetAlertFactsOf({ ctx, units: units.body.units, companyBudget, toolBudgetOf: (tool) => sumBudget(budgets.tools[tool] ?? []) })
}

// why(invariant): the unused-seat fact sums GitHub (30 days) and Microsoft (28 days, R7) idle seats. A tool whose switch is off contributes nothing; a tool whose idle count or seat price is unknown withholds the whole fact (undefined; null means no seat tool is on), so a missing price is never read as $0. Withheld means the unusedSeats key is absent from the alert facts (not evaluated, open alert left alone); null means evaluated and none (cleared). An estimated Microsoft idle count is flagged so the alert says about N.
export function unusedSeatsFactOf(ctx: Pick<ForecastContext, 'github'> & Partial<Pick<ForecastContext, 'microsoft'>>): { count: number; monthlyCostCents: number; estimated?: boolean } | null | undefined {
  let count = 0
  let usd = 0
  let estimated = false
  if (ctx.github) {
    if (ctx.github.unused.unused.some((s) => s.monthlyCostUsd === null)) return undefined
    count += ctx.github.unused.unusedCount
    usd += ctx.github.unused.unusedMonthlyCostUsd ?? 0
  }
  if (ctx.microsoft) {
    const seats = ctx.microsoft.month.seats
    if (!seats || seats.idle === null) return undefined
    if (seats.idle > 0 && seats.idleMonthlyUsd === null) return undefined
    count += seats.idle
    usd += seats.idleMonthlyUsd ?? 0
    estimated = seats.idleIsEstimate === true
  }
  return ctx.github || ctx.microsoft ? { count, monthlyCostCents: cents(round2(usd)), ...(estimated ? { estimated: true } : {}) } : null
}

// why(invariant): an unknown seat input leaves the unusedSeats key out, so syncBudgetAlerts neither raises nor clears the alert.
const unusedSeatsEntry = (f: ReturnType<typeof unusedSeatsFactOf>): Pick<BudgetAlertFacts, 'unusedSeats'> => (f === undefined ? {} : { unusedSeats: f })

// why(invariant): an alert is built only on complete inputs. A tool whose forecast has an incomplete input, a company forecast that leaves a tool out or rests on one, and a unit with an incomplete figure raise nothing, and an open alert of that kind closes.
export function budgetAlertFactsOf(a: {
  ctx: Pick<ForecastContext, 'runs' | 'company' | 'github'> & Partial<Pick<ForecastContext, 'microsoft'>>
  units: readonly UnitRow[]
  companyBudget: number | null
  toolBudgetOf: (tool: BudgetToolKey) => number | null
}): BudgetAlertFacts {
  const { ctx } = a
  const companyComplete = ctx.company.excluded.length === 0 && ctx.company.incomplete.length === 0 && ctx.runs.every((r) => r.incomplete.length === 0)
  return {
    tools: ctx.runs.flatMap((r) =>
      r.forecast.year_usd === null || r.incomplete.length > 0
        ? []
        : [{ tool: r.tool, forecastYearCents: cents(r.forecast.year_usd), budgetYearCents: ((b) => (b === null ? null : cents(b)))(a.toolBudgetOf(r.tool)) }],
    ),
    company:
      ctx.company.year_usd === null || !companyComplete
        ? null
        : { forecastYearCents: cents(ctx.company.year_usd), budgetYearCents: a.companyBudget === null ? null : cents(a.companyBudget) },
    units: a.units
      .filter((u) => u.own_budget_usd !== null && u.status !== 'incomplete')
      .map((u) => ({ unitId: u.unit_id, unitName: u.name, spendMonthCents: cents(u.spent_usd), budgetMonthCents: cents(u.own_budget_usd as number) })),
    ...unusedSeatsEntry(unusedSeatsFactOf(ctx)),
  }
}

// why(invariant): a failure is logged and swallowed, so the usage rollup that calls this does not fail on an alert it could not evaluate.
export async function evaluateBudgetAlerts(db: Db, now: Date): Promise<BudgetAlertResult | null> {
  try {
    if (!(await isPreviewOn(db as never, 'ai-budget'))) return null
    return await syncBudgetAlerts(db, { now, facts: await computeBudgetAlertFacts(db, now) })
  } catch (err) {
    consola.error('[ai-budget] alert evaluation failed; the rollup carries on', err instanceof Error ? err.message : String(err))
    return null
  }
}
