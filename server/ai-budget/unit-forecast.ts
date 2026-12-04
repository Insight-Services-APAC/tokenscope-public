// why(invariant): a forecast for ONE Business Unit from that unit's own billed rows only, so its owner may read it. It is the BILLED-lane forecast: the what-ifs (unit-changes.ts) read it; the unit opening (screen A) does not, it reads the usage lane in unit-usage-forecast.ts. loadUnitForecast(tx, { unitId, clock }) returns UnitForecast (shared/ai-budget/unit-forecast.ts); no company figure is read.

// why(invariant): month.spentUsd is the unit's billed so far. forecastUsd is, per tool, settled spend plus the mean of the last 14 settled days times the days left, seats once; null when any tool the unit uses has fewer than 14 settled days.

// why(invariant): month.passesBudgetOn is the first day the actual-then-forecast cumulative path is over the unit's monthly budget; null with no budget or when it never crosses.

// why(invariant): daily holds this month's days, cumulative actual for settled days only, cumulative forecast from the last settled day to month end, and last month's cumulative for comparison.

// why(invariant): months.past is the last 4 complete months as billed; months.next is the next 4 as the base forecast (mean of the last 3 complete billed months, seats once), each beside the unit's budget.

// why(invariant): modelMix is Claude only, last 3 complete months at the usage rate, with the frontier-tier share and the cheaper-model price ratio of the personal frontier-overreliance finding. GitHub Copilot spend has no model.

// why(invariant): typicalPerActivePersonUsd is per tool the median, over the unit's people active in the last 3 complete months, of each person's average monthly spend (usage lane, not the bill). incomplete says why a tool has no forecast.

// why(rbac): scope is the one unit id written into every SQL statement; the caller clamps the id to the viewer's own units. Microsoft 365 Copilot is left out: its dollars are indicative and behind a preview switch.

// why(perf): at most 8 SQL statements, all aggregated in the database; the two model-price reads run only when the unit has Claude model spend.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { BUDGET_TOOLS, type BudgetToolKey } from '../../shared/schemas/ai-budget'
import { shiftUtcDay, utcDaysInMonth, type ServerClock } from '../../shared/reports/clock'
import { M365_COPILOT_TOOL } from '../../shared/usage/microsoft-surface'
import type {
  UnitForecast,
  UnitForecastDay,
  UnitForecastIncomplete,
  UnitForecastModelMix,
  UnitForecastNextMonth,
  UnitForecastPastMonth,
  UnitForecastTool,
  UnitForecastTypicalPerson,
} from '../../shared/ai-budget/unit-forecast'
import { BILLED_TOTAL_CLASSES, providerPredicate } from '../billed/billed-classes'
import { billedSettled, contiguousThrough } from '../billed/billed-settled'
import { cheaperModelPriceRatio, fetchCatalog, fetchRateLines, resolveTier } from '../usage/insights'
import { rollupLive } from '../usage/m365-lane'
import { readUnitBudgetMonths } from './budget-reader'
import {
  SHAPE_WINDOW_DAYS,
  addMonths,
  chartDays,
  foldBills,
  monthFactors,
  monthKey,
  monthCoveredBy,
} from './forecast-loader'
import {
  FORECAST_MIN_SETTLED_DAYS,
  billReceivedFor,
  forecastTool,
  laterMonthBasis,
  seatMonthlyOf,
  type MonthBill,
} from './forecast'
import { placedInUnit } from './usage-lane'

type Tx = PostgresJsDatabase<Record<string, unknown>>

type ToolKey = Extract<BudgetToolKey, 'anthropic' | 'github'>

const TOOLS: readonly ToolKey[] = ['anthropic', 'github']
const PAST_MONTHS = 4
const NEXT_MONTHS = 4
const MIX_MONTHS = 3

const round2 = (n: number): number => Math.round(n * 100) / 100
const labelOf = (k: BudgetToolKey): string => BUDGET_TOOLS.find((t) => t.key === k)!.label
const pad = (n: number): string => String(n).padStart(2, '0')

interface BilledRow {
  day: string
  grain: 'day' | 'month'
  provider: ToolKey
  costClass: string
  usd: number
  seats: number
  complete: boolean
}

interface ToolState {
  tool: ToolKey
  bills: Map<string, MonthBill>
  forecast: ReturnType<typeof forecastTool>
  daily: Map<string, number>
  seats: { count: number; priceUsd: number | null } | null
  through: string | null
}

async function readBilled(tx: Tx, unitId: string, from: string, to: string): Promise<BilledRow[]> {
  const rows = await tx.execute<{ day: string; grain: 'day' | 'month'; provider: ToolKey; cost_class: string; usd: string; seats: number; complete: boolean }>(sql`
    SELECT b.day::text AS day, b.grain,
           CASE WHEN ${providerPredicate('github', sql`b.tool`)} THEN 'github' ELSE 'anthropic' END AS provider,
           b.cost_class, SUM(b.amount_usd)::text AS usd, COALESCE(SUM(b.seats), 0)::int AS seats, bool_and(b.complete) AS complete
      FROM billed_unit_daily b
     WHERE b.cost_owning_unit_id = ${unitId}::uuid
       AND b.day >= ${from}::date AND b.day < ${to}::date
       AND b.cost_class = ANY(${sql.param([...BILLED_TOTAL_CLASSES])}::text[])
       AND b.tool <> ${M365_COPILOT_TOOL}
     GROUP BY 1, 2, 3, 4
     ORDER BY 1, 2, 3, 4`)
  return [...rows].map((r) => ({ day: r.day, grain: r.grain, provider: r.provider, costClass: r.cost_class, usd: Number(r.usd), seats: r.seats, complete: r.complete }))
}

// why(provider): Copilot is billed monthly; the unit's own per-day usage gives only the shape, scaled to the unit's bill the way the company forecast scales it.
async function readGithubShape(tx: Tx, unitId: string, from: string, to: string): Promise<Map<string, number>> {
  const rows = await tx.execute<{ day: string; usd: string }>(sql`
    SELECT r.period_date::text AS day, SUM(r.actual_usd)::text AS usd
      FROM reconciliation_record r
     WHERE r.provider = 'github' AND r.cost_owning_unit_id = ${unitId}::uuid
       AND r.category IN ('copilot_interactive', 'copilot_coding_agent')
       AND r.status IN ('proposed', 'applied')
       AND r.period_date >= ${from}::date AND r.period_date < ${to}::date
     GROUP BY r.period_date`)
  return new Map([...rows].map((r) => [r.day, Number(r.usd)]))
}

async function readModelSpend(tx: Tx, unitId: string, window: { from: string; to: string }): Promise<{ model: string | null; usd: number }[]> {
  const rows = await tx.execute<{ model: string | null; usd: string }>(sql`
    SELECT r.model, SUM(r.cost_usd)::text AS usd
      FROM ${rollupLive} r ${placedInUnit(unitId)}
     WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date AND ${providerPredicate('anthropic', sql`r.tool`)}
     GROUP BY r.model
     HAVING SUM(r.cost_usd) > 0
     ORDER BY SUM(r.cost_usd) DESC, r.model NULLS LAST`)
  return [...rows].map((r) => ({ model: r.model, usd: Number(r.usd) }))
}

async function readTypicalPerson(tx: Tx, unitId: string, window: { from: string; to: string }): Promise<UnitForecastTypicalPerson[]> {
  const rows = await tx.execute<{ provider: ToolKey; median: string; people: number }>(sql`
    WITH per_month AS (
      SELECT CASE WHEN ${providerPredicate('anthropic', sql`r.tool`)} THEN 'anthropic' ELSE 'github' END AS provider,
             t.id AS teammate_id, date_trunc('month', r.day) AS m, SUM(r.cost_usd) AS usd
        FROM ${rollupLive} r ${placedInUnit(unitId)}
       WHERE r.day >= ${window.from}::date AND r.day < ${window.to}::date AND r.tool <> ${M365_COPILOT_TOOL}
       GROUP BY 1, 2, 3
      HAVING SUM(r.cost_usd) > 0
    ), per_person AS (
      SELECT provider, teammate_id, AVG(usd) AS usd FROM per_month GROUP BY 1, 2
    )
    SELECT provider, (percentile_cont(0.5) WITHIN GROUP (ORDER BY usd))::text AS median, COUNT(*)::int AS people
      FROM per_person GROUP BY provider ORDER BY provider`)
  return [...rows].map((r) => ({ tool: r.provider, medianUsd: round2(Number(r.median)), people: r.people }))
}

function monthTotal(b: MonthBill | undefined): number {
  return b ? b.meteredUsd + b.seatUsd + b.otherUsd : 0
}

function seatsOf(rows: readonly BilledRow[]): ToolState['seats'] {
  const by = new Map<string, { usd: number; seats: number }>()
  for (const r of rows) {
    if (r.costClass !== 'seat') continue
    const m = monthKey(r.day)
    const cur = by.get(m) ?? { usd: 0, seats: 0 }
    cur.usd += r.usd
    cur.seats += r.seats
    by.set(m, cur)
  }
  const last = [...by.entries()].filter(([, v]) => v.usd > 0).sort(([a], [b]) => a.localeCompare(b)).at(-1)
  if (!last) return null
  const count = Math.max(1, last[1].seats)
  return { count, priceUsd: last[1].usd / count }
}

// why(invariant): later months follow the same rule as forecastTool: the mean of the last 3 complete billed months, or the 14-day mean times the days in the month when there is none, plus seats once. The tool must have a current forecast.
function projectedMonth(s: ToolState, month: string, currentMonth: string): number | null {
  if (s.forecast.status !== 'forecast') return null
  const { laterMean } = laterMonthBasis(s.bills, currentMonth)
  const mean = s.forecast.daily_mean_usd ?? 0
  const metered = laterMean ?? mean * utcDaysInMonth(`${month}-01`)
  return round2(metered + seatMonthlyOf(s.seats))
}

function sumOrNull(parts: readonly (number | null)[]): number | null {
  return parts.length > 0 && parts.every((p) => p !== null) ? round2(parts.reduce<number>((a, p) => a + (p as number), 0)) : null
}

// why(invariant): the settled run starts at the chart frame when coverage existed before it, so a hole at the frame's start is a gap; coverage that only began inside the frame runs from its first day.
export function throughInFrame(settledDays: readonly string[], chartFrom: string, today: string): string | null {
  const inFrame = settledDays.filter((d) => d >= chartFrom && d <= today)
  const coveredBefore = settledDays.some((d) => d < chartFrom)
  if (coveredBefore && inFrame[0] !== chartFrom) return null
  return contiguousThrough(inFrame)
}

// why(perf): withoutModels skips the model-spend and typical-person reads (and so the two price reads) for a caller that shows neither; modelMix is then null and typicalPerActivePersonUsd empty.
export async function loadUnitForecast(tx: Tx, args: { unitId: string; clock: ServerClock; withoutModels?: boolean }): Promise<UnitForecast> {
  const { unitId, clock } = args
  const today = clock.today
  const cur = today.slice(0, 7)
  const year = Number(cur.slice(0, 4))
  const firstOfCur = `${cur}-01`
  const nMonth = utcDaysInMonth(firstOfCur)
  const winFrom = shiftUtcDay(today, -SHAPE_WINDOW_DAYS)
  const billFrom = `${addMonths(cur, -PAST_MONTHS)}-01`
  const billTo = `${addMonths(cur, 1)}-01`
  const mixWindow = { from: `${addMonths(cur, -MIX_MONTHS)}-01`, to: firstOfCur }
  const budgetWindow = { from: billFrom, to: `${addMonths(cur, NEXT_MONTHS + 1)}-01` }

  const [billedRows, settled, ghShape, budgets, spend, typical] = await Promise.all([
    readBilled(tx, unitId, billFrom, billTo),
    billedSettled(tx, new Date(clock.now), { from: winFrom, to: today }),
    readGithubShape(tx, unitId, winFrom, today),
    readUnitBudgetMonths(tx, unitId, budgetWindow),
    args.withoutModels ? Promise.resolve([] as Awaited<ReturnType<typeof readModelSpend>>) : readModelSpend(tx, unitId, mixWindow),
    args.withoutModels ? Promise.resolve([] as Awaited<ReturnType<typeof readTypicalPerson>>) : readTypicalPerson(tx, unitId, mixWindow),
  ])

  // why(invariant): settled-through is the unbroken run inside the frame the chart draws (last month and this one); a hole before that frame is not this month's gap.
  const chartFrom = `${addMonths(cur, -1)}-01`
  const states: ToolState[] = []
  for (const tool of TOOLS) {
    const rows = billedRows.filter((r) => r.provider === tool)
    if (rows.length === 0) continue
    const meta = labelOf(tool)
    const bills = foldBills(
      rows.map((r) => ({ month: monthKey(r.day), costClass: r.costClass === 'metered' ? 'metered' : r.costClass === 'seat' ? 'seat' : 'other', usd: r.usd, complete: r.complete })),
      monthCoveredBy(new Set(settled[tool].completeDays), settled[tool].completeDays[0] ?? null),
    )
    const billReceived = billReceivedFor({ estimated: false, year, today, monthBills: bills })
    const seats = tool === 'github' ? seatsOf(rows) : null
    let shape: Map<string, number>
    let settledDays: string[]
    if (tool === 'anthropic') {
      shape = new Map(rows.filter((r) => r.grain === 'day' && r.costClass === 'metered').map((r) => [r.day, r.usd]))
      settledDays = settled.anthropic.settledDays
    } else {
      const months = [...new Set([...ghShape.keys()].map(monthKey))]
      const clipped = monthKey(winFrom)
      const { factor } = monthFactors(
        months,
        (m) => (m === clipped && winFrom.slice(8) !== '01' ? null : (bills.get(m)?.meteredUsd ?? null)),
        (m) => [...ghShape].filter(([d]) => monthKey(d) === m).reduce((a, [, v]) => a + v, 0),
      )
      shape = new Map()
      for (const [d, v] of ghShape) {
        const f = factor(monthKey(d)) ?? (months.length > 0 && bills.size === 0 ? 1 : null)
        if (f !== null) shape.set(d, v * f)
      }
      settledDays = settled.github.settledDays.filter((d) => shape.has(d) || !ghShape.has(d))
    }
    const forecast = forecastTool({ tool, label: meta, estimated: false, year, today, settledDays, dailyMeteredUsd: shape, monthBills: bills, seats, billReceived, windowAcrossYear: true })
    const daily = new Map<string, number>()
    if (billReceived) {
      const years = new Set([year, Number(addMonths(cur, -1).slice(0, 4))])
      for (const y of years) for (const [d, v] of chartDays(y, today, bills, shape, () => undefined)) daily.set(d, (daily.get(d) ?? 0) + v)
    }
    states.push({ tool, bills, forecast, daily, seats, through: throughInFrame(settledDays, chartFrom, today) })
  }

  const incomplete: UnitForecastIncomplete[] = []
  for (const s of states) {
    const f = s.forecast
    if (f.status === 'none') {
      const noBill = f.reason === 'no-bill'
      incomplete.push({
        tool: s.tool,
        kind: noBill ? 'no-bill' : 'too-few-settled-days',
        reason: noBill
          ? `${f.label}: no bill received yet.`
          : `${f.label} has ${f.settled_day_count} settled, complete days; ${FORECAST_MIN_SETTLED_DAYS} are needed.`,
      })
    }
    for (const reason of f.incomplete) incomplete.push({ tool: s.tool, kind: 'basis', reason })
    if (s.through !== s.forecast.settled_through && s.forecast.settled_through !== null) {
      incomplete.push({ tool: s.tool, kind: 'basis', reason: `${s.forecast.label}: bill coverage has a gap; settled through ${s.through ?? 'no day'}, later covered days are not counted as settled.` })
    }
  }

  const byTool: UnitForecastTool[] = states.map((s) => {
    const m = s.forecast.months.find((x) => x.month === cur)
    return {
      tool: s.tool,
      spentUsd: round2(monthTotal(s.bills.get(cur))),
      forecastUsd: s.forecast.status === 'forecast' && m ? m.total_usd : null,
    }
  })
  const spentUsd = round2(byTool.reduce((a, t) => a + t.spentUsd, 0))
  const forecastUsd = sumOrNull(byTool.map((t) => t.forecastUsd))

  const throughs = states.map((s) => s.through)
  const settledThrough = throughs.length > 0 && throughs.every((t) => t !== null) ? ((throughs as string[]).sort()[0] as string) : null

  const sum = new Map<string, number>()
  for (const s of states) for (const [d, v] of s.daily) sum.set(d, (sum.get(d) ?? 0) + v)
  const sT = settledThrough !== null && settledThrough.startsWith(cur) ? Number(settledThrough.slice(8, 10)) : 0
  const monthBudget = budgets.get(cur) ?? null

  let run = 0
  let actualAtSettled = 0
  const days: UnitForecastDay[] = []
  for (let n = 1; n <= nMonth; n++) {
    const d = `${cur}-${pad(n)}`
    run += sum.get(d) ?? 0
    if (n === sT) actualAtSettled = run
    days.push({
      day: d,
      cumulativeActualUsd: n <= sT ? round2(run) : null,
      cumulativeForecastUsd: null,
      partial: n > sT && d <= today,
    })
  }
  if (forecastUsd !== null) {
    const total = Math.max(forecastUsd, actualAtSettled)
    for (const day of days) {
      const n = Number(day.day.slice(8, 10))
      if (n < sT) continue
      day.cumulativeForecastUsd = n === sT ? round2(actualAtSettled) : round2(actualAtSettled + ((total - actualAtSettled) * (n - sT)) / (nMonth - sT))
    }
  }

  let passesBudgetOn: string | null = null
  if (monthBudget !== null) {
    for (const day of days) {
      const v = day.cumulativeActualUsd ?? day.cumulativeForecastUsd
      if (v !== null && v > monthBudget) {
        passesBudgetOn = day.day
        break
      }
    }
  }

  const prev = addMonths(cur, -1)
  const lastMonthCumulative: { dayOfMonth: number; cumulativeUsd: number }[] = []
  let prevRun = 0
  for (let n = 1; n <= utcDaysInMonth(`${prev}-01`); n++) {
    prevRun += sum.get(`${prev}-${pad(n)}`) ?? 0
    lastMonthCumulative.push({ dayOfMonth: n, cumulativeUsd: round2(prevRun) })
  }

  const past: UnitForecastPastMonth[] = []
  for (let i = PAST_MONTHS; i >= 1; i--) {
    const m = addMonths(cur, -i)
    const have = states.some((s) => s.bills.has(m))
    past.push({ month: m, actualUsd: have ? round2(states.reduce((a, s) => a + monthTotal(s.bills.get(m)), 0)) : null, budgetUsd: budgets.get(m) ?? null })
  }
  const next: UnitForecastNextMonth[] = []
  for (let i = 1; i <= NEXT_MONTHS; i++) {
    const m = addMonths(cur, i)
    next.push({ month: m, baseForecastUsd: sumOrNull(states.map((s) => projectedMonth(s, m, cur))), budgetUsd: budgets.get(m) ?? null })
  }

  let modelMix: UnitForecastModelMix | null = null
  const totalUsd = spend.reduce((a, r) => a + r.usd, 0)
  if (totalUsd > 0) {
    const [catalog, lines] = await Promise.all([fetchCatalog(tx), fetchRateLines(tx)])
    const rows = spend.map((r) => ({ model: r.model ?? 'unknown', tier: r.model === null ? null : resolveTier(r.model, catalog), usd: round2(r.usd) }))
    const frontier = rows.filter((r) => r.tier === 'frontier')
    const classified = rows.filter((r) => r.tier !== null).reduce((a, r) => a + r.usd, 0)
    const frontierUsd = frontier.reduce((a, r) => a + r.usd, 0)
    const top = [...frontier].sort((a, b) => b.usd - a.usd)[0]?.model ?? null
    const { ratio, method } = cheaperModelPriceRatio(lines, top ?? '')
    modelMix = {
      window: mixWindow,
      windowMonths: MIX_MONTHS,
      totalUsd: round2(totalUsd),
      frontierUsd: round2(frontierUsd),
      frontierMonthlyUsd: round2(frontierUsd / MIX_MONTHS),
      frontierShare: classified > 0 ? Number((frontierUsd / classified).toFixed(4)) : null,
      topFrontierModel: top,
      cheaperModelPriceRatio: Number(ratio.toFixed(4)),
      ratioMethod: method,
      rows,
    }
  }

  return {
    unitId,
    month: { month: cur, today, settledThrough, budgetUsd: monthBudget, spentUsd, forecastUsd, passesBudgetOn, byTool },
    daily: { days, lastMonthCumulative },
    months: { past, next },
    modelMix,
    typicalPerActivePersonUsd: typical,
    incomplete: [...new Map(incomplete.map((i) => [`${i.tool}|${i.reason}`, i])).values()],
  }
}
