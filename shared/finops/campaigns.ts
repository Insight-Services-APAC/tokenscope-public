import { shiftUtcDay } from '../reports/clock'
import type { DollarLever, UsdRange } from './levers'

export const CAMPAIGN_BASELINE_DAYS = 56
export const CAMPAIGN_CHECKPOINTS = [30, 60, 90] as const
export type CheckpointDay = (typeof CAMPAIGN_CHECKPOINTS)[number]
export const EARLY_CHECKPOINT: CheckpointDay = 30
export const CHECKPOINT_WINDOW_DAYS = 14
export const MY_USAGE_DAYS_AFTER_DECISION = 30

export const CAMPAIGN_MEASURES = [
  'frontier-share',
  'subagent-frontier-share',
  'cache-reuse',
  'output-share',
  'cost-per-active-day',
] as const
export type CampaignMeasure = (typeof CAMPAIGN_MEASURES)[number]

export const MEASURE_LABELS: Record<CampaignMeasure, string> = {
  'frontier-share': 'Frontier model share of spend',
  'subagent-frontier-share': 'Subagent spend on frontier models',
  'cache-reuse': 'Context read from cache',
  'output-share': "Conversation spend on the model's output",
  'cost-per-active-day': 'AI cost per active developer day',
}

export const MEASURE_UNIT: Record<CampaignMeasure, 'share' | 'usd'> = {
  'frontier-share': 'share',
  'subagent-frontier-share': 'share',
  'cache-reuse': 'share',
  'output-share': 'share',
  'cost-per-active-day': 'usd',
}

export const MEASURE_BETTER: Record<CampaignMeasure, 'down' | 'up'> = {
  'frontier-share': 'down',
  'subagent-frontier-share': 'down',
  'cache-reuse': 'up',
  'output-share': 'down',
  'cost-per-active-day': 'down',
}

export const SECOND_MEASURE: CampaignMeasure = 'cost-per-active-day'

export const LEVER_MEASURES: Record<DollarLever, readonly CampaignMeasure[]> = {
  R1: ['frontier-share', 'cost-per-active-day'],
  R9: ['subagent-frontier-share', 'cost-per-active-day'],
  R3: ['cache-reuse', 'cost-per-active-day'],
  R2: ['cache-reuse', 'cost-per-active-day'],
  R5: ['output-share', 'cost-per-active-day'],
  R4: ['cost-per-active-day'],
}

export function secondMeasureOf(lever: DollarLever, measure: CampaignMeasure): CampaignMeasure | null {
  return measure !== SECOND_MEASURE && LEVER_MEASURES[lever].includes(SECOND_MEASURE) ? SECOND_MEASURE : null
}

export const LEVER_FINDING: Record<DollarLever, string> = {
  R1: 'frontier-overreliance',
  R9: 'subagents-on-frontier',
  R2: 'cache-write-churn',
  R5: 'thinking-on-routine-work',
  R4: 'aux-overhead',
  R3: 'cache-hit-starvation',
}

export const AUDIENCE_KINDS = ['organisation', 'region', 'unit', 'project', 'group'] as const
export type AudienceKind = (typeof AUDIENCE_KINDS)[number]
export type CampaignAudience =
  | { kind: 'organisation' }
  | { kind: 'region'; regionId: string }
  | { kind: 'unit'; unitId: string }
  | { kind: 'project'; projectId: string }
  | { kind: 'group'; managerOid: string }

export type ShownAudience = Exclude<CampaignAudience, { kind: 'group' }> | { kind: 'group'; managerOid: string | null }

export interface DayRange {
  from: string
  to: string
}

export interface CheckpointWindow {
  day: CheckpointDay
  date: string
  window: DayRange
  early: boolean
  reached: boolean
}

export interface CampaignWindows {
  start: string
  baseline: DayRange
  baselineComplete: boolean
  chart: DayRange
  shownThrough: string | null
  dayIndex: number | null
  checkpoints: CheckpointWindow[]
}

export function campaignWindows(start: string, settledThrough: string): CampaignWindows {
  const baseline = { from: shiftUtcDay(start, -CAMPAIGN_BASELINE_DAYS), to: shiftUtcDay(start, -1) }
  const chart = { from: baseline.from, to: shiftUtcDay(start, Math.max(...CAMPAIGN_CHECKPOINTS)) }
  const dayIndex =
    start <= settledThrough
      ? Math.round((Date.parse(`${settledThrough}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000)
      : null
  return {
    start,
    baseline,
    chart,
    dayIndex,
    baselineComplete: baseline.to <= settledThrough,
    shownThrough: settledThrough < chart.from ? null : settledThrough < chart.to ? settledThrough : chart.to,
    checkpoints: CAMPAIGN_CHECKPOINTS.map((day) => {
      const date = shiftUtcDay(start, day)
      return {
        day,
        date,
        window: { from: shiftUtcDay(date, -(CHECKPOINT_WINDOW_DAYS - 1)), to: date },
        early: day === EARLY_CHECKPOINT,
        reached: date <= settledThrough,
      }
    }),
  }
}

export interface BeforeAfter {
  before: number | null
  after: number | null
}

export interface MeasureReading {
  measure: CampaignMeasure
  audience: BeforeAfter
  rest: BeforeAfter | null
}

export interface SeriesPoint {
  day: string
  audience: number | null
  rest: number | null
}

export interface CampaignSeries {
  measure: CampaignMeasure
  points: SeriesPoint[]
}

export type PeopleChanged =
  | { available: true; changed: number; had: number; audience: number }
  | { available: false; pending: number }

export interface CheckpointResult {
  day: CheckpointDay
  date: string
  early: boolean
  reached: boolean
  primary: MeasureReading | null
  second: MeasureReading | null
  targetMet: boolean | null
  avoidedUsdPerMonth: number | null
  peopleChanged: PeopleChanged | null
}

export interface Guardrail {
  window: DayRange | null
  activeDevelopersPerWeek: BeforeAfter
  baselineDevelopers: number | null
}

export interface AudienceRef {
  kind: AudienceKind
  id: string | null
  name: string
  members: number
  gone?: true
}

export type RemainingPotential = { range: UsdRange; leverDay: string } | { notPriced: string; leverDay: string }

export interface CampaignResult {
  computedThrough: string
  computedAt: string
  windows: CampaignWindows
  audience: AudienceRef
  reference: { name: string; members: number } | null
  baseline: {
    primary: { audience: number | null; rest: number | null }
    second: { audience: number | null; rest: number | null } | null
  }
  current: { window: DayRange; primary: MeasureReading; second: MeasureReading | null } | null
  series: { primary: CampaignSeries; second: CampaignSeries | null }
  checkpoints: CheckpointResult[]
  remainingPotential: RemainingPotential | null
  guardrail: Guardrail
}

export interface CampaignTarget {
  value: number
  byDay: CheckpointDay
}

export interface CampaignClock {
  today: string
  settledThrough: string
}

export interface CampaignSummary {
  id: string
  name: string
  ask: string
  lever: DollarLever
  leverName: string
  measure: CampaignMeasure
  secondMeasure: CampaignMeasure | null
  target: CampaignTarget
  startDay: string
  decisionDay: string
  audience: ShownAudience
  owner: { teammateId: string; name: string }
  locked: boolean
  archivedAt: string | null
}

export interface CampaignListRow {
  campaign: CampaignSummary
  audienceName: string
  members: number | null
  dayIndex: number | null
  latest: { day: CheckpointDay; primary: MeasureReading } | null
  computedThrough: string | null
}

export interface CampaignListBody {
  clock: CampaignClock
  campaigns: CampaignListRow[]
  archived: CampaignListRow[]
}

export interface CampaignAnnotation {
  id: string
  day: string
  title: string
  note: string | null
  campaignId: string | null
  createdBy: { teammateId: string; name: string }
}

export interface CampaignDetailBody {
  clock: CampaignClock
  campaign: CampaignSummary
  result: CampaignResult | null
  resultUnknown: string | null
  annotations: CampaignAnnotation[]
}

export interface CampaignOptionsBody {
  clock: CampaignClock
  owners: { teammateId: string; name: string }[]
  regions: { id: string; name: string }[]
  units: { id: string; name: string; regionName: string }[]
  projects: { id: string; code: string; name: string }[]
  groups: { oid: string; name: string; people: number }[]
  levers: { lever: DollarLever; name: string; measures: CampaignMeasure[] }[]
}

export interface MyCampaignCard {
  id: string
  name: string
  ask: string
  leverName: string
  measure: CampaignMeasure
  target: CampaignTarget
  startDay: string
  decisionDay: string
  dayIndex: number | null
  audienceLabel: string
  group: { baseline: number | null; latest: number | null; latestDay: string } | null
  groupWithheld: 'under-five' | 'no-result' | null
  nextCheckpoint: { day: CheckpointDay; date: string } | null
}

export interface MyCampaignsBody {
  clock: CampaignClock
  campaigns: MyCampaignCard[]
}
