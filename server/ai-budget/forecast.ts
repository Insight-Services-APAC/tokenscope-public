import type { BudgetToolKey } from '../../shared/schemas/ai-budget'
import { utcDayOfMonth, utcDaysInMonth, shiftUtcDay } from '../../shared/reports/clock'
import { usd0 } from '../../shared/ai-budget/unit-opening'
import type {
  CompanyForecast,
  ForecastDriver,
  ForecastMonth,
  ToolForecast,
} from '../../shared/ai-budget/types'

export const FORECAST_MIN_SETTLED_DAYS = 14
export const FORECAST_LATER_MONTHS = 3
export const RATE_UP_THRESHOLD = 0.2
export const MAX_DRIVERS = 3
export const SETTLE_DAYS = 3

export interface MonthBill {
  meteredUsd: number
  seatUsd: number
  otherUsd: number
  // why(invariant): false when a bill row is flagged incomplete or the month's last day is inside the pull coverage and was not covered; only complete months feed the later-month basis.
  complete: boolean
}

export interface DayCoverage {
  settledDays: ReadonlySet<string>
  windowFrom: string
}

export interface ToolForecastInput {
  tool: BudgetToolKey
  label: string
  estimated: boolean
  year: number
  today: string
  settledDays: readonly string[]
  // why(provider): days that have no bill to wait for, because the tool was not billed in dollars then: neither a gap nor a day to forecast.
  noBillDays?: readonly string[]
  // why(provider): the tool's bill is not read any more, so what is billed so far is all there will be and no later day gets an average.
  ended?: boolean
  dailyMeteredUsd: ReadonlyMap<string, number>
  monthBills: ReadonlyMap<string, MonthBill>
  seats: { count: number; priceUsd: number | null } | null
  billReceived?: boolean
  // why(invariant): a unit forecast reads a rolling 14-day window that may start in the previous year; the company forecast stays inside its year.
  windowAcrossYear?: boolean
}

const round2 = (n: number): number => Math.round(n * 100) / 100

// why(invariant): a billed-lane tool with no bill row for the year so far has received no bill. That is a missing input, never a $0 spend (spec D11), and in January too: with no bill the spend is unknown, so it says "no bill yet" rather than $0 and is never forecast from the previous year's days. Microsoft is estimated from usage and credits, so it is never held to this.
export function billReceivedFor(a: {
  estimated: boolean
  year: number
  today: string
  monthBills: ReadonlyMap<string, MonthBill>
}): boolean {
  if (a.estimated) return true
  const thisYear = Number(a.today.slice(0, 4))
  if (a.year > thisYear) return true
  const upTo = a.year < thisYear ? `${a.year}-12` : a.today.slice(0, 7)
  return [...a.monthBills.keys()].some((m) => m.startsWith(`${a.year}-`) && m <= upTo)
}

export const isSettledDay = (day: string, today: string): boolean => shiftUtcDay(day, SETTLE_DAYS) <= today

// why(invariant): one notion of a settled day for the forecast, the chart and the alerts: old enough (day + 3 <= today) and covered by that tool's pull. Days before the per-day window predate coverage records and are settled by age alone.
export function daySettledForAll(day: string, today: string, tools: readonly DayCoverage[]): boolean {
  return isSettledDay(day, today) && tools.every((t) => day < t.windowFrom || t.settledDays.has(day))
}

function monthsOf(year: number): string[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`)
}

const daysIn = (month: string): number => utcDaysInMonth(`${month}-01`)

// why(invariant): the days of a month an amount per day is counted over. Every average of a bill uses it, so a day with no bill to wait for never lowers one or gets one.
export const billedDaysIn = (month: string, noBillDays: readonly string[] = []): number => daysIn(month) - new Set(noBillDays.filter((d) => d.startsWith(month))).size

function month(m: string, state: ForecastMonth['state'], f: Omit<ForecastMonth, 'month' | 'state' | 'total_usd'>): ForecastMonth {
  return { month: m, state, ...f, total_usd: round2(f.metered_usd + f.fixed_usd + f.other_usd) }
}

// why(invariant): only days in open months can be unsettled. A month with a bill (a closed month, as billed) is settled whatever the per-day coverage says, because coverage records start later than the bills; counting them put Aug to Oct in the line on dev. An open month is the current month, or a closed month whose bill has not arrived: its days are unsettled when too recent or not covered.
export function unsettledDaysOf(settledDays: readonly string[], today: string, from: string, billedMonths: ReadonlySet<string> = new Set()): string[] {
  const settled = new Set(settledDays)
  const out: string[] = []
  for (let d = from; d < today; d = shiftUtcDay(d, 1)) if (!settled.has(d) && !billedMonths.has(d.slice(0, 7))) out.push(d)
  return out
}

export function billedMonthsOf(bills: ReadonlyMap<string, MonthBill>, today: string): Set<string> {
  return new Set([...bills.keys()].filter((m) => m < today.slice(0, 7)))
}

// why(invariant): the later-month basis is the last three complete billed months, shared by the company forecast and the single-unit forecast so the two cannot drift.
export function laterMonthBasis(
  monthBills: ReadonlyMap<string, MonthBill>,
  currentMonth: string,
  noBillDays?: readonly string[],
): { completeMonths: string[]; laterMean: number | null; incomplete: string[] } {
  const closedMonths = [...monthBills.keys()].filter((m) => m < currentMonth).sort()
  const completeMonths = closedMonths.filter((m) => monthBills.get(m)?.complete === true && billedDaysIn(m, noBillDays) > 0).slice(-FORECAST_LATER_MONTHS)
  const incomplete: string[] = []
  for (const m of closedMonths.slice(-FORECAST_LATER_MONTHS)) {
    if (monthBills.get(m)?.complete !== true) incomplete.push(`${m}: the bill is incomplete, so the month is left out of the later-month basis`)
  }
  const laterMean =
    completeMonths.length === 0 ? null : completeMonths.reduce((a, m) => a + ((monthBills.get(m)?.meteredUsd ?? 0) * daysIn(m)) / billedDaysIn(m, noBillDays), 0) / completeMonths.length
  return { completeMonths, laterMean, incomplete }
}

export const seatMonthlyOf = (seats: { count: number; priceUsd: number | null } | null): number =>
  seats && seats.priceUsd !== null ? seats.count * seats.priceUsd : 0

export function forecastTool(input: ToolForecastInput): ToolForecast {
  const { today } = input
  const currentMonth = today.slice(0, 7)
  const settled = [...new Set(input.settledDays)].filter((d) => (input.windowAcrossYear || d.startsWith(`${input.year}-`)) && isSettledDay(d, today)).sort()
  const last14 = settled.slice(-FORECAST_MIN_SETTLED_DAYS)
  const notStarted = input.year > Number(today.slice(0, 4))
  const noBillYet = input.billReceived === false
  const ended = input.ended === true && !noBillYet && input.year === Number(today.slice(0, 4))
  const enough = ended || (!notStarted && !noBillYet && last14.length >= FORECAST_MIN_SETTLED_DAYS)
  const settledThrough = settled.at(-1) ?? null
  const incomplete: string[] = []
  if (input.seats && input.seats.priceUsd === null) incomplete.push('no seat price on the rate plan')
  if (noBillYet && !notStarted) incomplete.push(`${input.label}: no bill received for ${input.year}`)

  const mean = ended ? 0 : enough ? last14.reduce((a, d) => a + (input.dailyMeteredUsd.get(d) ?? 0), 0) / last14.length : null

  const { completeMonths, laterMean, incomplete: laterIncomplete } = laterMonthBasis(input.monthBills, currentMonth, input.noBillDays)
  if (!ended) incomplete.push(...laterIncomplete)
  const seatMonthly = seatMonthlyOf(input.seats)

  const basisCurrent = ended
    ? `${input.label}'s bill is not read any more, so the forecast is what was billed so far.`
    : enough
      ? `Mean of the last ${last14.length} settled, complete days (${last14[0]} to ${last14.at(-1)}) times the days after the last settled day.`
      : notStarted
        ? 'The year has not started: no forecast.'
        : noBillYet
          ? 'No bill received yet: no forecast.'
          : `Fewer than ${FORECAST_MIN_SETTLED_DAYS} settled, complete days (${settled.length}): no forecast.`
  const basisLater = ended
    ? ''
    : completeMonths.length === 0
      ? enough
        ? 'No complete month yet: the same 14-day mean times the days in the month.'
        : 'No complete month and too few settled days.'
      : completeMonths.length >= FORECAST_LATER_MONTHS
        ? `Mean of the last ${FORECAST_LATER_MONTHS} complete months (${completeMonths.join(', ')}).`
        : `Mean of the ${completeMonths.length} complete month${completeMonths.length === 1 ? '' : 's'} that exist (${completeMonths.join(', ')}), fewer than ${FORECAST_LATER_MONTHS}.`

  const months: ForecastMonth[] = []
  for (const m of monthsOf(input.year)) {
    const bill = input.monthBills.get(m)
    if (m < currentMonth) {
      months.push(
        month(m, 'billed', {
          metered_usd: bill?.meteredUsd ?? 0,
          fixed_usd: bill?.seatUsd ?? 0,
          other_usd: bill?.otherUsd ?? 0,
          billed_found: bill !== undefined,
          basis: bill ? 'As billed.' : 'No bill found for this closed month.',
        }),
      )
    } else if (m === currentMonth) {
      const so = bill?.seatUsd ?? 0
      const fixed = so > 0 ? so : seatMonthly
      const other = bill?.otherUsd ?? 0
      if (ended || mean === null || settledThrough === null) {
        months.push(
          month(m, 'current', {
            metered_usd: bill?.meteredUsd ?? 0,
            fixed_usd: so,
            other_usd: other,
            billed_found: bill !== undefined,
            basis: ended ? 'Billed so far; nothing more is read.' : 'Billed so far; no forecast.',
          }),
        )
        continue
      }
      const settledSet = new Set(settled)
      const noBill = (input.noBillDays ?? []).filter((d) => !settledSet.has(d))
      let actual = 0
      let settledInMonth = 0
      for (const d of settled) {
        if (!d.startsWith(m)) continue
        actual += input.dailyMeteredUsd.get(d) ?? 0
        settledInMonth++
      }
      const upTo = settledThrough.startsWith(m) ? utcDayOfMonth(settledThrough) : 0
      const gaps: string[] = []
      for (let n = 1; n <= upTo; n++) {
        const d = `${m}-${String(n).padStart(2, '0')}`
        if (!settledSet.has(d) && !noBill.includes(d)) gaps.push(d)
      }
      if (gaps.length > 0) {
        incomplete.push(`${gaps.length} day${gaps.length === 1 ? '' : 's'} of ${m} up to ${settledThrough} ${gaps.length === 1 ? 'is' : 'are'} not covered by a successful pull; forecast at the mean, not counted as spend`)
      }
      const remaining = billedDaysIn(m, noBill) - settledInMonth
      months.push(
        month(m, 'current', {
          metered_usd: round2(actual + mean * remaining),
          fixed_usd: fixed,
          other_usd: other,
          billed_found: bill !== undefined,
          basis: `Settled so far ${round2(actual)} plus ${round2(mean)} a day for ${remaining} days; seats ${so > 0 ? 'as billed' : 'at the current count and price'}, once.`,
        }),
      )
    } else if (!enough) {
      months.push(month(m, 'projected', { metered_usd: 0, fixed_usd: 0, other_usd: 0, billed_found: false, basis: 'No forecast.' }))
    } else {
      const metered = ended ? 0 : laterMean ?? (mean as number) * daysIn(m)
      months.push(
        month(m, 'projected', {
          metered_usd: round2(metered),
          fixed_usd: round2(seatMonthly),
          other_usd: 0,
          billed_found: false,
          basis: ended ? 'Not read any more.' : laterMean === null ? 'Fourteen-day mean.' : 'Mean of complete months.',
        }),
      )
    }
  }

  return {
    tool: input.tool,
    label: input.label,
    estimated: input.estimated,
    status: enough ? 'forecast' : 'none',
    reason: enough ? null : notStarted ? 'year-not-started' : noBillYet ? 'no-bill' : settled.length === 0 ? 'no-settled-days-in-window' : 'fewer-than-14-settled-days',
    settled_day_count: settled.length,
    settled_through: settledThrough,
    daily_mean_usd: mean === null ? null : round2(mean),
    months,
    year_usd: enough ? round2(months.reduce((a, m) => a + m.total_usd, 0)) : null,
    basis_current: basisCurrent,
    basis_later: basisLater,
    incomplete,
  }
}

export function companyForecast(forecasts: readonly ToolForecast[]): CompanyForecast {
  const included = forecasts.filter((f) => f.status === 'forecast')
  const excluded = forecasts
    .filter((f) => f.status !== 'forecast')
    .map((f) => ({
      tool: f.tool,
      label: f.label,
      reason:
        f.reason === 'year-not-started'
          ? `${f.label}: the year has not started.`
          : f.reason === 'no-bill'
            ? `${f.label}: no bill received yet.`
            : `${f.label} has ${f.settled_day_count} settled, complete days; ${FORECAST_MIN_SETTLED_DAYS} are needed.`,
    }))
  const months = Array.from({ length: 12 }, (_, i) => ({
    month: included[0]?.months[i]?.month ?? '',
    total_usd: round2(included.reduce((a, f) => a + (f.months[i]?.total_usd ?? 0), 0)),
  }))
  return {
    year_usd: included.length === 0 ? null : round2(included.reduce((a, f) => a + (f.year_usd ?? 0), 0)),
    months: included.length === 0 ? [] : months,
    included: included.map((f) => f.tool),
    excluded,
    incomplete: [...new Set(included.flatMap((f) => f.incomplete))],
  }
}

export function rateUpDriver(a: {
  tool: BudgetToolKey
  name: string
  thisMonthMean: number
  lastMonthMean: number
  remainingDays: number
}): ForecastDriver | null {
  if (a.lastMonthMean <= 0 || a.thisMonthMean <= a.lastMonthMean * (1 + RATE_UP_THRESHOLD)) return null
  const pct = Math.round((a.thisMonthMean / a.lastMonthMean - 1) * 100)
  return {
    kind: 'rate-up',
    tool: a.tool,
    title: `${a.name} use is up ${pct}% on last month`,
    detail: `An average settled day costs ${usd0(a.thisMonthMean)} this month, against ${usd0(a.lastMonthMean)} last month.`,
    effect_usd: round2((a.thisMonthMean - a.lastMonthMean) * Math.max(0, a.remainingDays)),
    figure: `+${pct}%`,
  }
}

export function runoutDriver(a: {
  daysLeftInPool: number
  daysLeftInMonth: number
  dailyBurnCredits: number
  usdPerCredit: number | null
  runOutDay: string
}): ForecastDriver | null {
  if (a.daysLeftInPool >= a.daysLeftInMonth) return null
  const after = a.daysLeftInMonth - a.daysLeftInPool
  return {
    kind: 'pool-runout',
    tool: 'microsoft',
    title: `Prepaid Microsoft credits run out about ${a.runOutDay}, then pay as you go`,
    detail: `Burning ${Math.round(a.dailyBurnCredits).toLocaleString('en-US')} credits a day.`,
    effect_usd: round2(a.dailyBurnCredits * (a.usdPerCredit ?? 0) * after),
    figure: `${Math.max(0, Math.round(a.daysLeftInPool))} days`,
  }
}

// why(invariant): the driver is about the count of idle seats; the dollar cost is shown only when every unused seat has a price. An unknown price (monthlyUsd null) is never read as $0 and never drops the driver.
export function unusedSeatsDriver(a: { tool: BudgetToolKey; count: number; monthlyUsd: number | null; windowDays: number; name: string; estimate?: boolean }): ForecastDriver | null {
  if (a.count <= 0) return null
  const n = a.estimate ? `about ${a.count}` : `${a.count}`
  if (a.monthlyUsd === null) {
    return {
      kind: 'unused-seats',
      tool: a.tool,
      title: `${n} unused ${a.name} seats; seat price not set`,
      detail: `No use in the last ${a.windowDays} days. Set the seat price on the rate plan to see what they cost.`,
      effect_usd: 0,
      figure: `${a.estimate ? '~' : ''}${a.count} seats`,
    }
  }
  if (a.monthlyUsd <= 0) return null
  return {
    kind: 'unused-seats',
    tool: a.tool,
    title: `${n} unused ${a.name} seats cost ${a.estimate ? 'about ' : ''}$${Math.round(a.monthlyUsd).toLocaleString('en-US')} a month`,
    detail: `No use in the last ${a.windowDays} days.`,
    effect_usd: round2(a.monthlyUsd),
    figure: `${a.estimate ? '~' : ''}$${Math.round(a.monthlyUsd).toLocaleString('en-US')}`,
  }
}

export function pickDrivers(candidates: readonly (ForecastDriver | null)[]): ForecastDriver[] {
  return candidates
    .filter((c): c is ForecastDriver => c !== null)
    .sort((a, b) => b.effect_usd - a.effect_usd || a.kind.localeCompare(b.kind) || a.tool.localeCompare(b.tool))
    .slice(0, MAX_DRIVERS)
}
