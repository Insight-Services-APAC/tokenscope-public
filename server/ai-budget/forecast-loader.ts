import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import { shiftUtcDay, utcDaysInMonth } from '../../shared/reports/clock'
import type { ChartDay, ForecastDriver, ForecastLine, ToolForecast } from '../../shared/ai-budget/types'
import { billedSettled } from '../billed/billed-settled'
import { githubChargeability, githubNotChargeableNote } from '../billed/github-chargeability'
import { billedAnthropicDaily, billedMicrosoftMonthly, billedMonthly, type MicrosoftMonthRow } from '../billed/billed-series'
import { CODEX_TOOL } from '../../shared/usage/openai-surface'
import { rollupUnpricedTokens } from '../usage/codex-pricing'
import { rollupFrom, wholeCompanyUsage } from '../reporting/engine/scope'
import { companyMonth, type M365CompanyMonth } from '../m365/company'
import { isSettled } from '../m365/days'
import { resolveCopilotRatePlan } from '../governance/copilot-rate-plan'
import { unusedSeats, type UnusedSeatsResult } from '../governance/unused-seats'
import { priceFor, livePrices } from '../m365/prices'
import {
  companyForecast,
  billReceivedFor,
  daySettledForAll,
  forecastTool,
  pickDrivers,
  rateUpDriver,
  runoutDriver,
  billedMonthsOf,
  unsettledDaysOf,
  unusedSeatsDriver,
  type MonthBill,
} from './forecast'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const SHAPE_WINDOW_DAYS = 92
export const GITHUB_IDLE_DAYS = 30
export const MICROSOFT_IDLE_DAYS = 28

const toolMeta = (key: BudgetToolKey) => BUDGET_TOOLS.find((t) => t.key === key)!

export interface ToolRun {
  tool: BudgetToolKey
  label: string
  estimated: boolean
  forecast: ToolForecast
  monthBills: Map<string, MonthBill>
  spentUsd: number
  daily: Map<string, number>
  settledDays: string[]
  unsettledDays: string[]
  windowFrom: string
  shapeNotes: string[]
  incomplete: string[]
  noBill: boolean
  notChargeable: string | null
}

// why(provider): OpenAI sends no bill. Codex is the usage TokenScope attributed (the usage rollup, current lens), never a ToolRun: it is not in the billed total or the company forecast, as Microsoft's estimate is kept apart.
export interface CodexUsage {
  daily: Map<string, number>
  monthUsd: Map<string, number>
  unpricedMonths: string[]
  yearUsd: number
}

export interface ForecastContext {
  year: number
  today: string
  settledThrough: string | null
  runs: ToolRun[]
  github: { unused: UnusedSeatsResult; seats: { count: number; priceUsd: number | null } | null } | null
  microsoft: { month: M365CompanyMonth; usdPerCredit: number | null; monthRows: MicrosoftMonthRow[] } | null
  codex: CodexUsage
  drivers: ForecastDriver[]
  driversUnchecked: boolean
  company: ReturnType<typeof companyForecast>
}

export const monthKey = (day: string): string => day.slice(0, 7)

export function addMonths(month: string, n: number): string {
  const d = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + n, 1))
  return d.toISOString().slice(0, 7)
}

export function foldBills(
  rows: { month: string; costClass: string; usd: number; complete?: boolean }[],
  monthCovered: (month: string) => boolean,
): Map<string, MonthBill> {
  const out = new Map<string, MonthBill>()
  for (const r of rows) {
    const b = out.get(r.month) ?? { meteredUsd: 0, seatUsd: 0, otherUsd: 0, complete: monthCovered(r.month) }
    if (r.costClass === 'metered') b.meteredUsd += r.usd
    else if (r.costClass === 'seat') b.seatUsd += r.usd
    else b.otherUsd += r.usd
    b.complete = b.complete && r.complete !== false
    out.set(r.month, b)
  }
  return out
}

// why(invariant): a closed month is complete when no bill row is flagged incomplete and, where per-day pull coverage exists for its last day, that day was covered; months that end before coverage records began stand as billed.
export function monthCoveredBy(covered: ReadonlySet<string>, coverageFrom: string | null): (month: string) => boolean {
  return (m) => {
    if (coverageFrom === null) return true
    const last = shiftUtcDay(`${addMonths(m, 1)}-01`, -1)
    return last < coverageFrom || covered.has(last)
  }
}

function spentOfYear(bills: Map<string, MonthBill>, year: number): number {
  let n = 0
  for (const [m, b] of bills) if (m.startsWith(`${year}-`)) n += b.meteredUsd + b.seatUsd + b.otherUsd
  return Math.round(n * 100) / 100
}

function dayList(from: string, to: string): string[] {
  const out: string[] = []
  for (let d = from; d < to; d = shiftUtcDay(d, 1)) out.push(d)
  return out
}

export function chartDays(
  year: number,
  today: string,
  bills: Map<string, MonthBill>,
  shape: Map<string, number>,
  note: (m: string) => void,
): Map<string, number> {
  const out = new Map<string, number>()
  for (let mi = 1; mi <= 12; mi++) {
    const m = `${year}-${String(mi).padStart(2, '0')}`
    const first = `${m}-01`
    if (first >= today) break
    const bill = bills.get(m)
    const days = dayList(first, `${addMonths(m, 1)}-01`).filter((d) => d < today)
    const shapeDays = days.filter((d) => shape.has(d))
    if (bill) {
      out.set(first, (out.get(first) ?? 0) + bill.seatUsd + bill.otherUsd)
      if (shapeDays.length > 0) {
        for (const d of shapeDays) out.set(d, (out.get(d) ?? 0) + (shape.get(d) as number))
      } else if (bill.meteredUsd !== 0) {
        out.set(first, (out.get(first) ?? 0) + bill.meteredUsd)
        note(m)
      }
    } else {
      for (const d of shapeDays) out.set(d, (out.get(d) ?? 0) + (shape.get(d) as number))
    }
  }
  return out
}

// why(invariant): Codex usage with no rate is unpriced, by its tokens or, with none, by its record: a month holding any is flagged, and one holding only those is unknown, never $0. Days before `today` only: today is still filling.
export async function loadCodexUsage(db: Db, args: { year: number; today: string }): Promise<CodexUsage> {
  const from = `${args.year}-01-01`
  const to = args.today < `${args.year + 1}-01-01` ? args.today : `${args.year + 1}-01-01`
  const rows = from < to
    ? await db.execute<{ day: string; usd: string; unpriced: string }>(sql`
        SELECT u.day::text AS day, COALESCE(SUM(u.cost_usd), 0)::text AS usd,
               (COALESCE(SUM(${rollupUnpricedTokens('u')}), 0) + COALESCE(SUM(u.unpriced_records), 0))::text AS unpriced
          FROM ${rollupFrom(wholeCompanyUsage, 'u')}
         WHERE u.tool = ${CODEX_TOOL} AND u.day >= ${from}::date AND u.day < ${to}::date
         GROUP BY u.day`)
    : []
  const daily = new Map<string, number>()
  const monthUsd = new Map<string, number>()
  const unpriced = new Set<string>()
  for (const r of rows) {
    const usd = Number(r.usd)
    daily.set(r.day, usd)
    monthUsd.set(monthKey(r.day), (monthUsd.get(monthKey(r.day)) ?? 0) + usd)
    if (Number(r.unpriced) > 0) unpriced.add(monthKey(r.day))
  }
  const yearUsd = Math.round([...monthUsd.values()].reduce((a, v) => a + v, 0) * 100) / 100
  return { daily, monthUsd, unpricedMonths: [...unpriced].sort(), yearUsd }
}

async function githubShape(db: Db, from: string, to: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ day: string; usd: string }>(sql`
    SELECT r.period_date::text AS day, SUM(r.actual_usd)::text AS usd
      FROM reconciliation_record r
     WHERE r.provider = 'github'
       AND r.category IN ('copilot_interactive', 'copilot_code_review', 'copilot_coding_agent')
       AND r.status IN ('proposed', 'applied')
       AND r.period_date >= ${from}::date AND r.period_date < ${to}::date
     GROUP BY r.period_date`)
  return new Map([...rows].map((r) => [r.day, Number(r.usd)]))
}

async function githubSeatBase(db: Db, month: string): Promise<{ count: number; priceUsd: number | null } | null> {
  const rows = [
    ...(await db.execute<{ id: string; n: number }>(sql`
      SELECT provider_enterprise_id::text AS id, COUNT(*)::int AS n FROM copilot_seat_roster GROUP BY 1`)),
  ]
  if (rows.length === 0) return null
  let count = 0
  let monthly = 0
  let known = true
  for (const r of rows) {
    const plan = await resolveCopilotRatePlan(db, { providerEnterpriseId: r.id, periodMonth: month })
    count += r.n
    if (plan.flatSeatPriceUsd === null) known = false
    else monthly += r.n * plan.flatSeatPriceUsd
  }
  return { count, priceUsd: known && count > 0 ? monthly / count : null }
}

async function microsoftDaily(db: Db, from: string, to: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ day: string; credits: string }>(sql`
    SELECT d.day::text AS day, COALESCE(SUM(u.credits), 0)::text AS credits
      FROM m365_service_day d LEFT JOIN m365_service_usage u ON u.day = d.day
     WHERE d.state = 'complete' AND d.day >= ${from}::date AND d.day < ${to}::date
     GROUP BY d.day`)
  return new Map([...rows].map((r) => [r.day, Number(r.credits)]))
}

async function microsoftFundingTotals(db: Db, from: string): Promise<Map<string, number>> {
  const rows = await db.execute<{ month: string; credits: string }>(sql`
    SELECT to_char(month, 'YYYY-MM') AS month, SUM(credits)::text AS credits
      FROM m365_funding_month WHERE month >= ${from}::date GROUP BY 1`)
  return new Map([...rows].map((r) => [r.month, Number(r.credits)]))
}

export function monthFactors(months: string[], bill: (m: string) => number | null, shapeTotal: (m: string) => number): { factor: (m: string) => number | null; notes: string[] } {
  const own = new Map<string, number>()
  for (const m of months) {
    const b = bill(m)
    const t = shapeTotal(m)
    if (b !== null && t > 0) own.set(m, b / t)
  }
  const notes: string[] = []
  const resolved = new Map<string, number | null>()
  let last: number | null = null
  for (const m of [...months].sort()) {
    const f = own.get(m) ?? last
    if (own.has(m)) last = own.get(m) as number
    else if (f !== null) notes.push(`${m}: no bill to scale to, the previous month's scale was used`)
    resolved.set(m, f)
  }
  return { factor: (m) => resolved.get(m) ?? null, notes }
}

export async function loadForecastContext(
  db: Db,
  args: { now: Date; year: number; microsoftOn: boolean; withDrivers?: boolean },
): Promise<ForecastContext> {
  const today = args.now.toISOString().slice(0, 10)
  const { year } = args
  const currentMonth = today.slice(0, 7)
  const winFrom = shiftUtcDay(today, -SHAPE_WINDOW_DAYS)
  const billFrom = `${year - 1}-10-01`
  const billTo = `${year + 1}-01-01`
  const yearStart = `${year}-01-01`

  const [monthly, anthropicDays, settled, ghShape, ghSeats, ghUnused, codex, ghChargeability] = await Promise.all([
    billedMonthly(db, { from: billFrom, to: billTo }),
    billedAnthropicDaily(db, { from: yearStart < winFrom ? yearStart : winFrom, to: billTo }),
    billedSettled(db, args.now, { from: winFrom, to: today }),
    githubShape(db, winFrom, today),
    githubSeatBase(db, currentMonth),
    unusedSeats(db as never, { now: args.now, windowDays: GITHUB_IDLE_DAYS }),
    loadCodexUsage(db, { year, today }),
    githubChargeability(db),
  ])
  const notes = (m: string) => `${m}: billed once, on the first of the month (no daily shape inside the ${SHAPE_WINDOW_DAYS}-day window)`
  const runs: ToolRun[] = []

  {
    const covered = new Set(settled.anthropic.completeDays)
    const bills = foldBills(
      monthly.filter((r) => r.provider === 'anthropic'),
      monthCoveredBy(covered, settled.anthropic.completeDays[0] ?? null),
    )
    const shape = new Map(anthropicDays.map((d) => [d.day, d.usd]))
    const meta = toolMeta('anthropic')
    const billReceived = billReceivedFor({ estimated: false, year, today, monthBills: bills })
    const forecast = forecastTool({
      tool: 'anthropic', label: meta.label, estimated: false, year, today,
      settledDays: settled.anthropic.settledDays, dailyMeteredUsd: shape, monthBills: bills, seats: null, billReceived,
    })
    const shapeNotes: string[] = []
    runs.push({
      tool: 'anthropic', label: meta.label, estimated: false, forecast, monthBills: bills,
      spentUsd: spentOfYear(bills, year),
      daily: billReceived ? chartDays(year, today, bills, shape, (m) => shapeNotes.push(notes(m))) : new Map<string, number>(),
      settledDays: settled.anthropic.settledDays,
      unsettledDays: unsettledDaysOf(settled.anthropic.settledDays, today, winFrom, billedMonthsOf(bills, today)),
      windowFrom: winFrom,
      shapeNotes, incomplete: forecast.incomplete, noBill: !billReceived, notChargeable: null,
    })
  }

  // why(provider): Copilot is billed monthly; the API's AI-credit usage per day gives only the shape, scaled to the bill.
  {
    const bills = foldBills(
      monthly.filter((r) => r.provider === 'github'),
      monthCoveredBy(new Set(settled.github.completeDays), settled.github.completeDays[0] ?? null),
    )
    const months = [...new Set([...ghShape.keys()].map(monthKey))]
    const clipped = monthKey(winFrom)
    const { factor, notes: fnotes } = monthFactors(
      months,
      (m) => (m === clipped && winFrom.slice(8) !== '01' ? null : (bills.get(m)?.meteredUsd ?? null)),
      (m) => [...ghShape].filter(([d]) => monthKey(d) === m).reduce((a, [, v]) => a + v, 0),
    )
    const shape = new Map<string, number>()
    for (const [d, v] of ghShape) {
      const f = factor(monthKey(d)) ?? (months.length > 0 && bills.size === 0 ? 1 : null)
      if (f !== null) shape.set(d, v * f)
    }
    const meta = toolMeta('github')
    const usable = settled.github.settledDays.filter((d) => shape.has(d) || !ghShape.has(d))
    const billReceived = billReceivedFor({ estimated: false, year, today, monthBills: bills })
    const forecast = forecastTool({
      tool: 'github', label: meta.label, estimated: false, year, today,
      settledDays: usable, dailyMeteredUsd: shape, monthBills: bills, seats: ghSeats, billReceived,
    })
    const shapeNotes = [...fnotes]
    // why(provider): with every connected organisation NFR there is nothing to bill, so the copy says that instead of waiting for a bill.
    const notChargeable = billReceived ? null : githubNotChargeableNote(ghChargeability)
    if (!billReceived) shapeNotes.push(notChargeable ? `${meta.label}: ${notChargeable} Its usage is left out of the chart.` : `${meta.label}: no bill received for ${year}, so its usage is left out of the chart`)
    const incomplete = notChargeable
      ? forecast.incomplete.map((m) => (m === `${meta.label}: no bill received for ${year}` ? `${meta.label}: ${notChargeable}` : m))
      : forecast.incomplete
    runs.push({
      tool: 'github', label: meta.label, estimated: false, forecast: { ...forecast, incomplete }, monthBills: bills,
      spentUsd: spentOfYear(bills, year),
      // why(invariant): with no bill the tool's usage shape is unbilled and unscaled; the headline leaves the tool out, so the chart does too
      daily: billReceived ? chartDays(year, today, bills, shape, (m) => shapeNotes.push(notes(m))) : new Map<string, number>(),
      settledDays: usable,
      unsettledDays: unsettledDaysOf(usable, today, winFrom, billedMonthsOf(bills, today)),
      windowFrom: winFrom,
      shapeNotes, noBill: !billReceived, notChargeable, incomplete,
    })
  }

  // why(provider): Microsoft 365 Copilot is one monthly company line; service credits per day give the shape, scaled by the funding report.
  let microsoft: ForecastContext['microsoft'] = null
  if (args.microsoftOn) {
    const [msRows, credits, funding, month, prices] = await Promise.all([
      billedMicrosoftMonthly(db, { from: billFrom, to: billTo }),
      microsoftDaily(db, winFrom, today),
      microsoftFundingTotals(db, `${addMonths(currentMonth, -4)}-01`),
      companyMonth(db, currentMonth, today),
      livePrices(db),
    ])
    const lines = new Map(msRows.filter((r) => r.lineUsd !== null).map((r) => [r.month, r.lineUsd as number]))
    const bills = new Map<string, MonthBill>([...lines].map(([m, v]) => [m, { meteredUsd: v, seatUsd: 0, otherUsd: 0, complete: true }]))
    const own = new Map<string, number>()
    for (const [m, l] of lines) {
      const t = funding.get(m)
      if (t) own.set(m, l / t)
    }
    const fnotes: string[] = []
    const perCredit = (m: string): number | null => {
      const f = own.get(m)
      if (f !== undefined) return f
      const earlier = [...own.keys()].filter((k) => k < m).sort().at(-1)
      if (earlier === undefined) return null
      fnotes.push(`${m}: no funding report to scale to, the scale of ${earlier} was used`)
      return own.get(earlier) as number
    }
    const shape = new Map<string, number>()
    for (const [d, c] of credits) {
      const f = perCredit(monthKey(d))
      if (f !== null) shape.set(d, c * f)
    }
    const settledDays = [...credits.keys()].filter((d) => isSettled(d, today) && shape.has(d))
    const meta = toolMeta('microsoft')
    const forecast = forecastTool({
      tool: 'microsoft', label: meta.label, estimated: true, year, today,
      settledDays, dailyMeteredUsd: shape, monthBills: bills, seats: null,
    })
    const incomplete = msRows.filter((r) => r.incomplete && r.month.startsWith(`${year}-`) && r.month < currentMonth).map((r) => `Microsoft company line for ${r.month} is missing or incomplete`)
    const shapeNotes = [...new Set(fnotes), 'Microsoft dollars are estimated']
    runs.push({
      tool: 'microsoft', label: meta.label, estimated: true, forecast, monthBills: bills,
      spentUsd: spentOfYear(bills, year),
      daily: chartDays(year, today, bills, shape, (m) => shapeNotes.push(notes(m))),
      settledDays,
      unsettledDays: unsettledDaysOf(settledDays, today, winFrom, billedMonthsOf(bills, today)),
      windowFrom: winFrom,
      shapeNotes, incomplete: [...incomplete, ...forecast.incomplete], noBill: false, notChargeable: null,
    })
    const price = priceFor(prices, 'credit', currentMonth, 'overage') ?? priceFor(prices, 'credit', currentMonth, 'prepaid')
    microsoft = { month, usdPerCredit: price?.usdPerUnit ?? null, monthRows: msRows }
  }

  const forecasts = runs.map((r) => r.forecast)
  const forecast = companyForecast(forecasts)
  const notChargeableOf = new Map(runs.filter((r) => r.notChargeable).map((r) => [r.tool, `${r.label}: ${r.notChargeable}`]))
  const company = { ...forecast, excluded: forecast.excluded.map((e) => ({ ...e, reason: notChargeableOf.get(e.tool) ?? e.reason })) }
  const github = { unused: ghUnused, seats: ghSeats }
  const { drivers, unchecked: driversUnchecked } = args.withDrivers === false ? { drivers: [], unchecked: false } : buildDrivers(runs, today, github, microsoft)
  const throughs = runs.map((r) => r.forecast.settled_through)
  const settledThrough = throughs.length > 0 && throughs.every((t) => t !== null) ? ((throughs as string[]).sort()[0] as string) : null
  return { year, today, settledThrough, runs, github, microsoft, codex, drivers, driversUnchecked, company }
}

export function buildDrivers(
  runs: ToolRun[],
  today: string,
  github: ForecastContext['github'],
  microsoft: ForecastContext['microsoft'],
): { drivers: ForecastDriver[]; unchecked: boolean } {
  const month = today.slice(0, 7)
  const prev = addMonths(month, -1)
  const remaining = utcDaysInMonth(`${month}-01`) - Number(today.slice(8, 10)) + 1
  const out: (ForecastDriver | null)[] = []
  // why(invariant): a switched-off tool loads no inputs and is not a missing check; only a context with no tool at all is unchecked by default.
  let unchecked = runs.length === 0 && github === null && microsoft === null
  for (const r of runs) {
    const days = r.settledDays.filter((d) => d.startsWith(month))
    const last = r.monthBills.get(prev)
    if (days.length < 3 || !last || !last.complete) {
      unchecked = true
      continue
    }
    const sum = days.reduce((a, d) => a + (r.daily.get(d) ?? 0), 0)
    // why(invariant): spend in only one of the two months cannot be compared (a rise from nothing, or this month's figures not in yet); both zero is a real "no rise".
    if ((last.meteredUsd > 0) !== (sum > 0)) {
      unchecked = true
      continue
    }
    out.push(
      rateUpDriver({
        tool: r.tool,
        name: r.label,
        thisMonthMean: sum / days.length,
        lastMonthMean: last.meteredUsd / utcDaysInMonth(`${prev}-01`),
        remainingDays: remaining,
      }),
    )
  }
  if (github) {
    if (github.unused.ageUnknownCount > 0) unchecked = true
    out.push(
      unusedSeatsDriver({
        tool: 'github',
        count: github.unused.unusedCount,
        monthlyUsd: github.unused.unusedMonthlyCostUsd,
        windowDays: GITHUB_IDLE_DAYS,
        name: 'GitHub Copilot',
      }),
    )
  }
  if (microsoft) {
    const ro = microsoft.month.runout
    if (ro === null || (ro.kind === 'none' && (ro.reason === 'too-few-days' || ro.reason === 'no-prepaid-balance' || ro.reason === 'no-funding'))) unchecked = true
    if (ro?.kind === 'projection') {
      const runOutDay = shiftUtcDay(today, Math.round(ro.days))
      out.push(
        runoutDriver({
          daysLeftInPool: ro.days,
          daysLeftInMonth: remaining,
          dailyBurnCredits: ro.dailyBurn,
          usdPerCredit: microsoft.usdPerCredit,
          runOutDay,
        }),
      )
    }
    const seats = microsoft.month.seats
    if (seats?.idle) {
      out.push(
        unusedSeatsDriver({
          tool: 'microsoft',
          count: seats.idle,
          monthlyUsd: seats.idleMonthlyUsd,
          windowDays: MICROSOFT_IDLE_DAYS,
          name: 'Microsoft 365 Copilot',
          estimate: seats.idleIsEstimate,
        }),
      )
    }
  }
  return { drivers: pickDrivers(out), unchecked }
}

export function buildChart(
  ctx: ForecastContext,
  budgetMonthsUsd: (number | null)[],
): { days: ChartDay[]; forecast: ForecastLine[] } {
  const { year, today } = ctx
  const end = `${year + 1}-01-01`
  const cum: Record<BudgetToolKey, number> = { anthropic: 0, github: 0, microsoft: 0, openai: 0 }
  const hasMicrosoft = ctx.runs.some((r) => r.tool === 'microsoft')
  const coverage = ctx.runs.map((r) => ({ settledDays: new Set(r.settledDays), windowFrom: r.windowFrom }))
  const days: ChartDay[] = []
  let budgetCum = 0
  for (const d of dayList(`${year}-01-01`, end)) {
    const m = Number(d.slice(5, 7)) - 1
    const bm = budgetMonthsUsd[m]
    budgetCum += bm === null || bm === undefined ? 0 : bm / utcDaysInMonth(d)
    if (d < today) {
      for (const r of ctx.runs) cum[r.tool] += r.daily.get(d) ?? 0
      cum.openai += ctx.codex.daily.get(d) ?? 0
      days.push({
        day: d,
        settled: daySettledForAll(d, today, coverage),
        anthropic: Math.round(cum.anthropic * 100) / 100,
        github: Math.round(cum.github * 100) / 100,
        microsoft: hasMicrosoft ? Math.round(cum.microsoft * 100) / 100 : null,
        openai: Math.round(cum.openai * 100) / 100,
        budget_line_usd: budgetMonthsUsd.some((b) => b !== null) ? Math.round(budgetCum * 100) / 100 : null,
      })
    }
  }
  const forecast: ForecastLine[] = []
  for (const r of ctx.runs) {
    const f = r.forecast
    if (f.status !== 'forecast' || f.settled_through === null) continue
    const through = f.settled_through
    let c = 0
    for (const [d, v] of r.daily) if (d <= through) c += v
    const points: ForecastLine['points'] = []
    const cur = today.slice(0, 7)
    let fixedPending = (f.months.find((m) => m.month === cur)?.fixed_usd ?? 0) - (through.startsWith(cur) ? (r.monthBills.get(cur)?.seatUsd ?? 0) : 0)
    const curMonth = f.months.find((m) => m.month === cur)
    for (const d of dayList(shiftUtcDay(through, 1), end)) {
      const m = d.slice(0, 7)
      const fm = f.months.find((x) => x.month === m)
      if (!fm) continue
      if (m < cur) continue
      if (m === cur) {
        c += f.daily_mean_usd ?? 0
        if (fixedPending > 0) {
          c += fixedPending
          fixedPending = 0
        }
        if (d === shiftUtcDay(through, 1) && !through.startsWith(cur) && curMonth) c += curMonth.other_usd
      } else {
        c += fm.metered_usd / utcDaysInMonth(`${m}-01`) + (d.endsWith('-01') ? fm.fixed_usd : 0)
      }
      points.push({ day: d, cumulative_usd: Math.round(c * 100) / 100 })
    }
    forecast.push({ tool: r.tool, from_day: through, points })
  }
  return { days, forecast }
}
