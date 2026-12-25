// why(invariant): the opening's month figures for ONE Business Unit are read from the same rows as that unit's burn (fetchCostCentreBurnDrill): ccRollupFrom and ccRollupClamp. The period is this month to the last settled day, always; the burn panel's window can differ (it can include today's still-filling day, or be another month), so the opening names its period.

// why(invariant): every day up to clock.settledThrough is settled and a day with no usage is a real zero. Per tool, forecast is the month's spend plus the mean of the 14 days ending at the settled day times the days after it; a still-filling day is drawn partial and never counted. No usage in the days read gives no forecast.

// why(invariant): usage with no price, on any tool, is found on the very rows the spend is summed from (ccRollupFrom and ccRollupClamp), so the head and the burn agree on which unit it belongs to. Completeness is judged apart: this month's actuals (an unpriced day makes the spend a lower bound: no forecast, no pass day), the 14 days the forecast reads (an unpriced day there gives no forecast, the spend stands), and last month's chart line (disclosed, and suppresses nothing of this month).

// why(rbac): scope is the one unit id written into the SQL by the burn's own helpers; the caller clamps the id to the viewer's units. The budget is the figure the burn panel compares to (fetchCostCentreAllocation).

// why(perf): two SQL statements, all aggregated in the database.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS } from '../../shared/schemas/ai-budget'
import { shiftUtcDay, utcDaysInMonth, type ServerClock } from '../../shared/reports/clock'
import { CODEX_LABEL, CODEX_TOOL, OPENAI_LANE, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import type { UnitForecastDay } from '../../shared/ai-budget/unit-forecast'
import type { UnitOpeningTool, UsageToolKey } from '../../shared/ai-budget/unit-opening'
import { ccRollupClamp, ccRollupFrom, fetchCostCentreAllocation } from '../reporting/cost-centres'
import { CLAUDE_TOOLS, GITHUB_TOOLS } from '../reporting/vendor-split'
import { m365UnpricedCreditsSql } from '../usage/m365-lane'
import { rollupUnpriced } from '../usage/spend/unpriced'
import { addMonths } from './forecast-loader'
import { calendarMonthWindow } from '../utils/period'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export const FORECAST_MEAN_DAYS = 14

export interface UsageDay {
  day: string
  tool: UsageToolKey
  usd: number
  unpricedCredits?: number
  // why(invariant): above 0 when the row holds usage with no price of any kind; credits or tokens, so only its being above 0 is read.
  unpriced?: number
}

export interface UsageMonth {
  month: string
  settledThrough: string | null
  spentUsd: number
  forecastUsd: number | null
  passesBudgetOn: string | null
  days: UnitForecastDay[]
  lastMonthCumulative: { dayOfMonth: number; cumulativeUsd: number }[]
  lastMonthLowerBound: boolean
  lastMonthThrough: string | null
  byTool: UnitOpeningTool[]
  incomplete: string[]
  notes: string[]
  m365Incomplete: string | null
}

const round2 = (n: number): number => Math.round(n * 100) / 100
const pad = (n: number): string => String(n).padStart(2, '0')
const dayNumber = (d: string): number => Number(d.slice(8, 10))

const TOOL_ORDER: readonly { key: UsageToolKey; label: string }[] = [...BUDGET_TOOLS.map((b) => ({ key: b.key, label: b.label })), { key: 'other', label: 'Other' }]

// why(invariant): Claude, GitHub Copilot and Codex are the burn panel's own vendor split (vendor-split.ts); Microsoft 365 Copilot is split out of the burn's "other"; every other tool is "other". Every dollar of the burn lands in exactly one tool.
export const usageToolCase = sql`CASE WHEN u.tool IN (${CLAUDE_TOOLS}) THEN 'anthropic' WHEN u.tool IN (${GITHUB_TOOLS}) THEN 'github' WHEN u.tool = ${M365_COPILOT_TOOL} THEN 'microsoft' WHEN u.tool = ${CODEX_TOOL} THEN ${OPENAI_LANE} ELSE 'other' END`

// why(rbac): one unit id, written into the SQL by the burn's own clamp.
export async function readUnitUsageDays(tx: Tx, unitId: string, w: { from: string; to: string }): Promise<UsageDay[]> {
  const rows = await tx.execute<{ day: string; tool: UsageToolKey; usd: string; credits_unpriced: string; unpriced: string }>(sql`
    SELECT u.day::text AS day, ${usageToolCase} AS tool, SUM(u.cost_usd)::text AS usd,
           COALESCE(SUM(${m365UnpricedCreditsSql(sql`u.day`)}), 0)::text AS credits_unpriced,
           COALESCE(SUM(${rollupUnpriced('u')}), 0)::text AS unpriced
      FROM ${ccRollupFrom(unitId)}
     WHERE ${ccRollupClamp(unitId)} AND u.day >= ${w.from}::date AND u.day < ${w.to}::date
     GROUP BY 1, 2
     ORDER BY 1, 2`)
  return [...rows].map((r) => ({ day: r.day, tool: r.tool, usd: Number(r.usd), unpricedCredits: Number(r.credits_unpriced), unpriced: Number(r.unpriced) }))
}

// why(invariant): only days up to the settled day are read as actual; the days left for the forecast are every day after it, so a still-filling day is forecast, never counted.
export function buildUsageMonth(a: { clock: ServerClock; rows: readonly UsageDay[]; budgetUsd: number | null }): UsageMonth {
  const { clock } = a
  const cur = clock.today.slice(0, 7)
  const firstOfCur = `${cur}-01`
  const nMonth = utcDaysInMonth(firstOfCur)
  const st = clock.settledThrough
  const sT = st >= firstOfCur ? dayNumber(st) : 0
  const prev = addMonths(cur, -1)
  const prevFirst = `${prev}-01`
  const rows = a.rows.filter((r) => r.day <= st)

  const byDay = new Map<string, number>()
  const tools = new Map<UsageToolKey, { spent: number; recent: number; inMonth: boolean; floor: boolean }>()
  const meanFrom = shiftUtcDay(st, -(FORECAST_MEAN_DAYS - 1))
  for (const r of rows) {
    byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.usd)
    const t = tools.get(r.tool) ?? { spent: 0, recent: 0, inMonth: false, floor: false }
    if (r.day >= firstOfCur) {
      t.spent += r.usd
      t.inMonth = true
      if ((r.unpricedCredits ?? 0) > 0 || (r.unpriced ?? 0) > 0) t.floor = true
    }
    if (r.day >= meanFrom) t.recent += r.usd
    tools.set(r.tool, t)
  }

  const noteOf = (inWindow: (d: string) => boolean): string | null => {
    const months = (of: (r: UsageDay) => boolean) => [...new Set(a.rows.filter((r) => r.day <= st && inWindow(r.day) && of(r)).map((r) => r.day.slice(0, 7)))].sort().join(', ')
    const credits = months((r) => (r.unpricedCredits ?? 0) > 0)
    const rates = months((r) => (r.unpriced ?? 0) > 0 && !((r.unpricedCredits ?? 0) > 0))
    const why = [credits && `no credit price for ${credits}`, rates && `no price for some ${CODEX_LABEL} usage in ${rates}`].filter(Boolean)
    return why.length > 0 ? `dollars incomplete: ${why.join(' and ')}` : null
  }
  const m365Incomplete = noteOf((d) => d >= firstOfCur)
  const forecastNote = m365Incomplete ?? noteOf((d) => d >= meanFrom)
  const lastMonthNote = noteOf((d) => d >= prevFirst && d < firstOfCur)
  const incomplete: string[] = forecastNote ? [forecastNote] : []
  const daysLeft = nMonth - sT
  const forecastParts = TOOL_ORDER.filter((t) => tools.has(t.key)).map((t) => tools.get(t.key)!.spent + (tools.get(t.key)!.recent / FORECAST_MEAN_DAYS) * daysLeft)
  const forecastUsd = !forecastNote && forecastParts.length > 0 ? round2(forecastParts.reduce((x, y) => x + y, 0)) : null

  // why(invariant): a month that leaves usage out is rounded down from the exact sum.
  const monthCents = (n: number) => (m365Incomplete ? codexLowerBoundUsd(n) : round2(n))
  let run = 0
  let actualAtSettled = 0
  const days: UnitForecastDay[] = []
  for (let n = 1; n <= nMonth; n++) {
    const d = `${cur}-${pad(n)}`
    if (n <= sT) run += byDay.get(d) ?? 0
    if (n === sT) actualAtSettled = run
    days.push({ day: d, cumulativeActualUsd: n <= sT ? monthCents(run) : null, cumulativeForecastUsd: null, partial: n > sT && d <= clock.today })
  }
  const spentUsd = monthCents(run)
  if (forecastUsd !== null) {
    const total = Math.max(forecastUsd, actualAtSettled)
    for (const day of days) {
      const n = dayNumber(day.day)
      if (n < sT) continue
      day.cumulativeForecastUsd = n === sT ? round2(actualAtSettled) : round2(actualAtSettled + ((total - actualAtSettled) * (n - sT)) / (nMonth - sT))
    }
  }

  let passesBudgetOn: string | null = null
  if (a.budgetUsd !== null && !m365Incomplete) {
    for (const day of days) {
      const v = day.cumulativeActualUsd ?? day.cumulativeForecastUsd
      if (v !== null && v > a.budgetUsd) {
        passesBudgetOn = day.day
        break
      }
    }
  }

  const prevLen = utcDaysInMonth(prevFirst)
  const prevLimit = st >= firstOfCur ? prevLen : st >= prevFirst ? dayNumber(st) : 0
  const lastMonthCumulative: UsageMonth['lastMonthCumulative'] = []
  let prevRun = 0
  for (let n = 1; n <= prevLimit; n++) {
    prevRun += byDay.get(`${prev}-${pad(n)}`) ?? 0
    lastMonthCumulative.push({ dayOfMonth: n, cumulativeUsd: lastMonthNote ? codexLowerBoundUsd(prevRun) : round2(prevRun) })
  }

  const byTool = TOOL_ORDER.filter((t) => tools.get(t.key)?.inMonth).map<UnitOpeningTool>((t) => ({
    tool: t.key,
    label: t.label,
    usd: (tools.get(t.key)!.floor ? codexLowerBoundUsd : round2)(tools.get(t.key)!.spent),
    estimated: t.key === 'microsoft',
    ...(t.key === OPENAI_LANE ? { basis: 'attributed' } : {}),
  }))

  return { month: cur, settledThrough: sT > 0 ? st : null, spentUsd, forecastUsd, passesBudgetOn, days, lastMonthCumulative, lastMonthLowerBound: lastMonthNote !== null, lastMonthThrough: prevLimit > 0 && prevLimit < prevLen ? `${prev}-${pad(prevLimit)}` : null, byTool, incomplete, notes: lastMonthNote ? [...incomplete, `The grey last-month line is a lower bound (${lastMonthNote}).`] : incomplete, m365Incomplete }
}

// why(invariant): the read starts at the earlier of last month's first day and the first of the 14 forecast days, so a forecast day before last month is read, not counted as zero.
export function usageReadFrom(clock: ServerClock): string {
  const lastMonthFirst = `${addMonths(clock.today.slice(0, 7), -1)}-01`
  const firstForecastDay = shiftUtcDay(clock.settledThrough, -(FORECAST_MEAN_DAYS - 1))
  return firstForecastDay < lastMonthFirst ? firstForecastDay : lastMonthFirst
}

// why(rbac): one unit by id; the budget is the burn panel's own allocation figure, null when the unit has none.
export async function loadUnitUsageMonth(tx: Tx, args: { unitId: string; clock: ServerClock }): Promise<UsageMonth & { budgetUsd: number | null }> {
  const { unitId, clock } = args
  const w = { from: usageReadFrom(clock), to: shiftUtcDay(clock.settledThrough, 1) }
  const [rows, allocation] = await Promise.all([readUnitUsageDays(tx, unitId, w), fetchCostCentreAllocation(tx, unitId, calendarMonthWindow(new Date(clock.now)))])
  const budgetUsd = allocation > 0 ? allocation : null
  return { ...buildUsageMonth({ clock, rows, budgetUsd }), budgetUsd }
}
