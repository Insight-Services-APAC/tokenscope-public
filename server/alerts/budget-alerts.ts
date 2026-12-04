import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import { aiBudgetHref } from '../../shared/alerts/budget-links'
import { previewSwitches } from '../db/preview-features'
import { clearUnseen, reportCondition, startRun } from './engine'
import type { ConditionKindName } from './kinds'

type Db = PostgresJsDatabase<Record<string, unknown>>

export interface ToolForecastFact {
  tool: BudgetToolKey
  forecastYearCents: number
  budgetYearCents: number | null
}

export interface CompanyForecastFact {
  forecastYearCents: number
  budgetYearCents: number | null
}

export interface UnitMonthFact {
  unitId: string
  unitName: string
  regionId?: string | null
  spendMonthCents: number
  budgetMonthCents: number | null
}

export interface UnusedSeatsFact {
  count: number
  monthlyCostCents: number
  estimated?: boolean
}

// why(invariant): an omitted section is not evaluated this run and leaves its open alerts alone; a present one is the whole truth, so alerts missing from it are cleared.
export interface BudgetAlertFacts {
  tools?: readonly ToolForecastFact[]
  company?: CompanyForecastFact | null
  units?: readonly UnitMonthFact[]
  unusedSeats?: UnusedSeatsFact | null
}

export interface BudgetAlertResult {
  raised: number
  cleared: number
  switchedOff: boolean
}

export const BUDGET_ALERT_KINDS = [
  'ai-budget-tool-forecast',
  'ai-budget-company-forecast',
  'ai-budget-unit-over',
  'ai-budget-unit-over-owner',
  'ai-budget-unused-seats',
] as const satisfies readonly ConditionKindName[]

export function budgetAlertMonth(now: Date): string {
  return now.toISOString().slice(0, 7)
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

function monthName(month: string): string {
  return `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`
}

function usd(cents: number): string {
  return `$${Math.round(cents / 100).toLocaleString('en-US')}`
}

function toolLabel(tool: BudgetToolKey): string {
  return BUDGET_TOOLS.find((t) => t.key === tool)?.label ?? tool
}

// why(rls): the app role cannot read alert_condition, so alert_key_closed (SECURITY DEFINER) answers it;
// keys carry the month, so a key closed this month is not raised again until the next.
async function raiseOnce(
  db: Db,
  kind: ConditionKindName,
  subject: Parameters<typeof reportCondition>[2],
  facts: Parameters<typeof reportCondition>[3],
): Promise<void> {
  const [row] = [
    ...(await db.execute<{ closed: boolean }>(
      sql`SELECT alert_key_closed(${kind}, ${subject.key}) AS closed`,
    )),
  ]
  if (row?.closed) return
  await reportCondition(db, kind, subject, facts)
}

export async function syncBudgetAlerts(
  db: Db,
  input: { now: Date; facts: BudgetAlertFacts },
): Promise<BudgetAlertResult> {
  const { now, facts } = input
  if (!(await previewSwitches(db))['ai-budget']) {
    return { raised: 0, cleared: await closeBudgetAlerts(db), switchedOff: true }
  }
  const month = budgetAlertMonth(now)
  const monthLabel = monthName(month)
  const runStartedAt = await startRun(db)
  let raised = 0

  if (facts.tools) {
    for (const f of facts.tools) {
      if (f.budgetYearCents === null || f.forecastYearCents <= f.budgetYearCents) continue
      const over = f.forecastYearCents - f.budgetYearCents
      await raiseOnce(
        db,
        'ai-budget-tool-forecast',
        { key: `ai-budget-tool-forecast:${f.tool}:${month}` },
        {
          line: `${toolLabel(f.tool)} is forecast to end the year ${usd(over)} over its ${usd(f.budgetYearCents)} budget (${monthLabel}).`,
          href: aiBudgetHref('by-tool', { tool: f.tool }),
          tool: f.tool,
          month,
          forecastYearCents: f.forecastYearCents,
          budgetYearCents: f.budgetYearCents,
        },
      )
      raised++
    }
  }

  const c = facts.company
  if (c && c.budgetYearCents !== null && c.forecastYearCents > c.budgetYearCents) {
    await raiseOnce(
      db,
      'ai-budget-company-forecast',
      { key: `ai-budget-company-forecast:${month}` },
      {
        line: `AI spend is forecast to end the year ${usd(c.forecastYearCents - c.budgetYearCents)} over the company budget of ${usd(c.budgetYearCents)} (${monthLabel}).`,
        href: aiBudgetHref('overview'),
        month,
        forecastYearCents: c.forecastYearCents,
        budgetYearCents: c.budgetYearCents,
      },
    )
    raised++
  }

  if (facts.units) {
    for (const u of facts.units) {
      if (u.budgetMonthCents === null || u.spendMonthCents <= u.budgetMonthCents) continue
      const subject = { key: `ai-budget-unit-over:${u.unitId}:${month}`, orgUnitId: u.unitId, regionId: u.regionId ?? null }
      const common = {
        href: aiBudgetHref('by-unit', { unit: u.unitId }),
        month,
        unitId: u.unitId,
        spendMonthCents: u.spendMonthCents,
        budgetMonthCents: u.budgetMonthCents,
      }
      const spent = `${usd(u.spendMonthCents)} of its ${usd(u.budgetMonthCents)} month budget`
      await raiseOnce(db, 'ai-budget-unit-over', subject, {
        ...common,
        line: `Business Unit ${u.unitName} has used ${spent} (${monthLabel}).`,
      })
      await raiseOnce(db, 'ai-budget-unit-over-owner', subject, {
        ...common,
        line: `Your Business Unit ${u.unitName} has used ${spent} (${monthLabel}).`,
      })
      raised++
    }
  }

  const s = facts.unusedSeats
  if (s && s.count > 0) {
    await raiseOnce(
      db,
      'ai-budget-unused-seats',
      { key: `ai-budget-unused-seats:${month}` },
      {
        line: `${s.estimated ? 'About ' + s.count : s.count} paid ${s.count === 1 ? 'seat is' : 'seats are'} not in use, costing ${s.estimated ? 'about ' : ''}${usd(s.monthlyCostCents)} a month (${monthLabel}).`,
        href: aiBudgetHref('by-tool'),
        month,
        count: s.count,
        monthlyCostCents: s.monthlyCostCents,
        estimated: s.estimated === true,
      },
    )
    raised++
  }

  let cleared = 0
  const evaluated: ReadonlyArray<[ConditionKindName, boolean]> = [
    ['ai-budget-tool-forecast', facts.tools !== undefined],
    ['ai-budget-company-forecast', facts.company !== undefined],
    ['ai-budget-unit-over', facts.units !== undefined],
    ['ai-budget-unit-over-owner', facts.units !== undefined],
    ['ai-budget-unused-seats', facts.unusedSeats !== undefined],
  ]
  for (const [kind, ran] of evaluated) {
    if (ran) cleared += await clearUnseen(db, kind, runStartedAt)
  }
  return { raised, cleared, switchedOff: false }
}

const EVERY_OPEN_ONE = new Date('9999-01-01T00:00:00Z')

export async function closeBudgetAlerts(db: Db): Promise<number> {
  let n = 0
  for (const kind of BUDGET_ALERT_KINDS) n += await clearUnseen(db, kind, EVERY_OPEN_ONE)
  return n
}
