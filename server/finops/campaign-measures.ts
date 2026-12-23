import {
  CHECKPOINT_WINDOW_DAYS,
  MEASURE_BETTER,
  campaignWindows,
  secondMeasureOf,
  type AudienceKind,
  type AudienceRef,
  type CampaignMeasure,
  type CampaignResult,
  type CampaignSeries,
  type CampaignWindows,
  type CheckpointDay,
  type CheckpointResult,
  type DayRange,
  type Guardrail,
  type MeasureReading,
  type PeopleChanged,
  type RemainingPotential,
  type SeriesPoint,
} from '../../shared/finops/campaigns'
import { CAMPAIGN_MIN_AUDIENCE, type DollarLever } from '../../shared/finops/levers'
import { shiftUtcDay, type ServerClock } from '../../shared/reports/clock'
import { MEASURERS, frontierTrialSaving, type Measurer } from '../usage/insight-trials'
import type { CatalogEntry, InsightCell, RateLineLite } from '../usage/insights'

export type ShareMeasure = Exclude<CampaignMeasure, 'cost-per-active-day'>

// why(invariant): each share is read by the trial measurer of the habit it is about, so a campaign and a person's own trial agree on what the habit's share is.
export const MEASURE_TRIAL_FINDING: Record<ShareMeasure, string> = {
  'frontier-share': 'frontier-overreliance',
  'subagent-frontier-share': 'subagents-on-frontier',
  'cache-reuse': 'cache-hit-starvation',
  'output-share': 'thinking-on-routine-work',
}

const isCardPriced = (m: CampaignMeasure): m is ShareMeasure =>
  m === 'frontier-share' || m === 'subagent-frontier-share'

export const MONTH_PER_WINDOW = 30 / CHECKPOINT_WINDOW_DAYS

// why(invariant): the same habit over twice the people pools to the same share up to rounding, so a change smaller than this part of the value is no change.
const NO_CHANGE = 1e-9

export const REST_OF_ORGANISATION = 'Rest of the organisation'

export interface ScopedCell extends InsightCell {
  scope?: string | null
}

export interface SideUsage {
  cells: ScopedCell[]
  activePeopleByDay: ReadonlyMap<string, number>
}

export interface WindowReading {
  value: number | null
  savingPerUnit: number | null
}

export const inRange = (day: string, r: DayRange): boolean => day >= r.from && day <= r.to

export function daysIn(r: DayRange): number {
  return Math.round((Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000) + 1
}

function measurerOf(measure: ShareMeasure): Measurer {
  const m = MEASURERS[MEASURE_TRIAL_FINDING[measure]]
  if (!m) throw new Error(`no trial measurer for ${measure}`)
  return m
}

function activePersonDays(side: SideUsage, range: DayRange): number {
  let n = 0
  for (const [day, people] of side.activePeopleByDay) if (inRange(day, range)) n += people
  return n
}

// why(invariant): a share is pooled over the window's spend and the cost is divided by active person-days, so a team that doubles with the same habits reads flat, never as a change.
export function readWindow(
  measure: CampaignMeasure,
  side: SideUsage,
  range: DayRange,
  catalog: CatalogEntry[],
): WindowReading {
  const cells = side.cells.filter((c) => inRange(c.day, range))
  if (measure === 'cost-per-active-day') {
    const days = activePersonDays(side, range)
    if (days <= 0) return { value: null, savingPerUnit: null }
    const spend = cells.reduce((a, c) => a + c.cost_usd, 0)
    return { value: spend / days, savingPerUnit: days }
  }
  const read = measurerOf(measure)(cells, [], catalog)
  if (!read) return { value: null, savingPerUnit: null }
  return { value: read.value, savingPerUnit: isCardPriced(measure) ? null : read.savingPerUnit }
}

function byScope(cells: ScopedCell[]): Map<string | null, ScopedCell[]> {
  const out = new Map<string | null, ScopedCell[]>()
  for (const c of cells) {
    const key = c.scope ?? null
    const list = out.get(key)
    if (list) list.push(c)
    else out.set(key, [c])
  }
  return out
}

// why(invariant): a frontier move is priced per pricing scope on that scope's own cards, exactly as a trial prices one person (frontierTrialSaving): each frontier model's own share before and after, at its own gap, scaled to the window; work that left an unpriced model saves nothing. A priced scope that moved back onto the frontier model takes its loss off the others, and only the total stops at zero, so a regression is never hidden; with no scope priced there is no saving (null).
export function frontierSavingUsd(
  measure: ShareMeasure,
  side: SideUsage,
  baseline: DayRange,
  range: DayRange,
  catalog: CatalogEntry[],
  linesByScope: ReadonlyMap<string, RateLineLite[]>,
): number | null {
  const measurer = measurerOf(measure)
  let total: number | null = null
  for (const [scope, cells] of byScope(side.cells)) {
    const lines = scope === null ? [] : (linesByScope.get(scope) ?? [])
    const before = measurer(cells.filter((c) => inRange(c.day, baseline)), [], catalog)?.frontier
    const after = measurer(cells.filter((c) => inRange(c.day, range)), [], catalog)?.frontier
    if (!before || !after) continue
    const saved = frontierTrialSaving(before, after, lines)
    if (saved === null) continue
    total = (total ?? 0) + saved
  }
  return total === null ? null : Math.max(0, total)
}

export function improvement(measure: CampaignMeasure, before: number, after: number): number {
  return MEASURE_BETTER[measure] === 'down' ? before - after : after - before
}

// why(invariant): only an improvement is priced, at the checkpoint window's own size and rate card, and a flat or worse measure avoids nothing rather than a negative amount.
export function avoidedUsdPerMonth(
  measure: CampaignMeasure,
  before: number | null,
  after: WindowReading,
): number | null {
  if (before === null || after.value === null) return null
  const gain = improvement(measure, before, after.value)
  if (!(gain > NO_CHANGE * Math.max(Math.abs(before), Math.abs(after.value)))) return 0
  if (after.savingPerUnit === null) return null
  return gain * after.savingPerUnit * MONTH_PER_WINDOW
}

export function targetMet(measure: CampaignMeasure, value: number | null, target: number): boolean | null {
  if (value === null) return null
  return MEASURE_BETTER[measure] === 'down' ? value <= target : value >= target
}

export function showsReference(kind: AudienceKind, restMembers: number | null): boolean {
  return kind !== 'organisation' && restMembers !== null && restMembers >= CAMPAIGN_MIN_AUDIENCE
}

export function currentWindow(w: CampaignWindows): DayRange | null {
  if (w.dayIndex === null || w.shownThrough === null || w.dayIndex < CHECKPOINT_WINDOW_DAYS - 1) return null
  return { from: shiftUtcDay(w.shownThrough, -(CHECKPOINT_WINDOW_DAYS - 1)), to: w.shownThrough }
}

export function perWeek(total: number | null, range: DayRange): number | null {
  return total === null ? null : total / (daysIn(range) / 7)
}

export function eachDay(range: DayRange): string[] {
  const out: string[] = []
  for (let d = range.from; d <= range.to; d = shiftUtcDay(d, 1)) out.push(d)
  return out
}

function dayValues(
  measure: CampaignMeasure,
  side: SideUsage,
  days: string[],
  catalog: CatalogEntry[],
): (number | null)[] {
  const byDay = new Map<string, InsightCell[]>()
  for (const c of side.cells) {
    const list = byDay.get(c.day)
    if (list) list.push(c)
    else byDay.set(c.day, [c])
  }
  return days.map(
    (day) =>
      readWindow(measure, { cells: byDay.get(day) ?? [], activePeopleByDay: side.activePeopleByDay }, { from: day, to: day }, catalog)
        .value,
  )
}

export function dailySeries(
  measure: CampaignMeasure,
  audience: SideUsage,
  rest: SideUsage | null,
  range: DayRange | null,
  catalog: CatalogEntry[],
): CampaignSeries {
  if (!range) return { measure, points: [] }
  const days = eachDay(range)
  const a = dayValues(measure, audience, days, catalog)
  const r = rest ? dayValues(measure, rest, days, catalog) : null
  const points: SeriesPoint[] = days.map((day, i) => ({ day, audience: a[i] ?? null, rest: r ? (r[i] ?? null) : null }))
  return { measure, points }
}

export interface CheckpointFacts {
  linesByScope: ReadonlyMap<string, RateLineLite[]>
  peopleChanged: PeopleChanged | null
}

export interface GuardrailFacts {
  activePeopleWeeks: { baseline: number | null; current: number | null }
  baselineDevelopers: number | null
}

export interface CampaignFacts {
  lever: DollarLever
  measure: CampaignMeasure
  targetValue: number
  startDay: string
  clock: ServerClock
  audienceKind: AudienceKind
  audience: AudienceRef | null
  restMembers: number | null
  catalog: CatalogEntry[]
  usage: { audience: SideUsage; rest: SideUsage | null } | null
  checkpoints: ReadonlyMap<CheckpointDay, CheckpointFacts>
  remaining: RemainingPotential | null
  guardrail: GuardrailFacts
}

export const AUDIENCE_NOT_FOUND = 'Audience no longer found'

function emptyCheckpoint(c: CampaignWindows['checkpoints'][number]): CheckpointResult {
  return {
    day: c.day,
    date: c.date,
    early: c.early,
    reached: c.reached,
    primary: null,
    second: null,
    targetMet: null,
    avoidedUsdPerMonth: null,
    peopleChanged: null,
  }
}

// why(invariant): an audience whose target is gone or that holds nobody gives a result whose every figure is unknown, so a missing target is never shown as a measured zero.
function unknownResult(f: CampaignFacts, windows: CampaignWindows): CampaignResult {
  const second = secondMeasureOf(f.lever, f.measure)
  return {
    computedThrough: f.clock.settledThrough,
    computedAt: f.clock.now,
    windows,
    audience: f.audience ?? { kind: f.audienceKind, id: null, name: AUDIENCE_NOT_FOUND, members: 0, gone: true },
    reference: null,
    baseline: {
      primary: { audience: null, rest: null },
      second: second ? { audience: null, rest: null } : null,
    },
    current: null,
    series: {
      primary: { measure: f.measure, points: [] },
      second: second ? { measure: second, points: [] } : null,
    },
    checkpoints: windows.checkpoints.map(emptyCheckpoint),
    remainingPotential: null,
    guardrail: {
      window: null,
      activeDevelopersPerWeek: { before: null, after: null },
      baselineDevelopers: null,
    },
  }
}

function reading(
  measure: CampaignMeasure,
  before: { audience: number | null; rest: number | null },
  after: { audience: number | null; rest: number | null },
  withRest: boolean,
): MeasureReading {
  return {
    measure,
    audience: { before: before.audience, after: after.audience },
    rest: withRest ? { before: before.rest, after: after.rest } : null,
  }
}

export function buildCampaignResult(f: CampaignFacts): CampaignResult {
  const windows = campaignWindows(f.startDay, f.clock.settledThrough)
  if (!f.audience || f.audience.members === 0 || !f.usage) return unknownResult(f, windows)
  const { audience, rest } = f.usage
  const withRest = rest !== null && showsReference(f.audienceKind, f.restMembers)
  const restSide = withRest ? rest : null
  const second = secondMeasureOf(f.lever, f.measure)
  const measures = second ? [f.measure, second] : [f.measure]

  const baselineOf = (measure: CampaignMeasure) => {
    if (!windows.baselineComplete) return { audience: null, rest: null }
    const a = readWindow(measure, audience, windows.baseline, f.catalog)
    const r = restSide ? readWindow(measure, restSide, windows.baseline, f.catalog) : null
    return { audience: a.value, rest: r?.value ?? null }
  }
  const baselines = new Map(measures.map((m) => [m, baselineOf(m)]))
  const base = (m: CampaignMeasure) => baselines.get(m)!

  const afterOf = (measure: CampaignMeasure, range: DayRange) => {
    const a = readWindow(measure, audience, range, f.catalog)
    const r = restSide ? readWindow(measure, restSide, range, f.catalog) : null
    return { audience: a, rest: r }
  }

  const current = currentWindow(windows)
  const currentReading = (measure: CampaignMeasure) => {
    if (!current) return null
    const after = afterOf(measure, current)
    return reading(measure, base(measure), { audience: after.audience.value, rest: after.rest?.value ?? null }, withRest)
  }

  // why(invariant): avoidedUsdPerMonth prices gain x savingPerUnit; for a frontier measure the dollars come per model (frontierSavingUsd), so the unit price is those dollars over the gain, and only an improvement is ever priced.
  const priced = (r: WindowReading, range: DayRange, linesByScope: ReadonlyMap<string, RateLineLite[]>): WindowReading => {
    if (!isCardPriced(f.measure)) return r
    const before = base(f.measure).audience
    if (before === null || r.value === null) return { ...r, savingPerUnit: null }
    const gain = improvement(f.measure, before, r.value)
    const usd = frontierSavingUsd(f.measure, audience, windows.baseline, range, f.catalog, linesByScope)
    return { ...r, savingPerUnit: usd === null || !(gain > 0) ? null : usd / gain }
  }

  const checkpoints = windows.checkpoints.map((c): CheckpointResult => {
    if (!c.reached) return emptyCheckpoint(c)
    const facts = f.checkpoints.get(c.day)
    const primaryAfter = afterOf(f.measure, c.window)
    const secondAfter = second ? afterOf(second, c.window) : null
    const pricedAfter = priced(primaryAfter.audience, c.window, facts?.linesByScope ?? new Map())
    return {
      ...emptyCheckpoint(c),
      primary: reading(f.measure, base(f.measure), { audience: primaryAfter.audience.value, rest: primaryAfter.rest?.value ?? null }, withRest),
      second:
        second && secondAfter
          ? reading(second, base(second), { audience: secondAfter.audience.value, rest: secondAfter.rest?.value ?? null }, withRest)
          : null,
      targetMet: targetMet(f.measure, primaryAfter.audience.value, f.targetValue),
      avoidedUsdPerMonth: avoidedUsdPerMonth(f.measure, base(f.measure).audience, pricedAfter),
      peopleChanged: facts?.peopleChanged ?? null,
    }
  })

  const shown: DayRange | null = windows.shownThrough ? { from: windows.chart.from, to: windows.shownThrough } : null
  const primaryCurrent = currentReading(f.measure)
  const secondCurrent = second ? currentReading(second) : null
  const activeBefore = windows.baselineComplete ? perWeek(f.guardrail.activePeopleWeeks.baseline, windows.baseline) : null
  const activeAfter = current ? perWeek(f.guardrail.activePeopleWeeks.current, current) : null
  const guardrail: Guardrail = {
    window: current,
    activeDevelopersPerWeek: { before: activeBefore, after: activeAfter },
    baselineDevelopers: windows.baselineComplete ? f.guardrail.baselineDevelopers : null,
  }

  return {
    computedThrough: f.clock.settledThrough,
    computedAt: f.clock.now,
    windows,
    audience: f.audience,
    reference: withRest && f.restMembers !== null ? { name: REST_OF_ORGANISATION, members: f.restMembers } : null,
    baseline: {
      primary: { audience: base(f.measure).audience, rest: withRest ? base(f.measure).rest : null },
      second: second ? { audience: base(second).audience, rest: withRest ? base(second).rest : null } : null,
    },
    current:
      current && primaryCurrent ? { window: current, primary: primaryCurrent, second: secondCurrent } : null,
    series: {
      primary: dailySeries(f.measure, audience, restSide, shown, f.catalog),
      second: second ? dailySeries(second, audience, restSide, shown, f.catalog) : null,
    },
    checkpoints,
    remainingPotential: f.remaining,
    guardrail,
  }
}

export function hasPendingPeople(result: CampaignResult): boolean {
  return result.checkpoints.some((c) => c.peopleChanged !== null && !c.peopleChanged.available)
}

