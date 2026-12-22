import {
  CAMPAIGN_CHECKPOINTS,
  MEASURE_BETTER,
  MEASURE_LABELS,
  MEASURE_UNIT,
  type AudienceKind,
  type BeforeAfter,
  type CampaignMeasure,
  type CampaignSummary,
  type CampaignTarget,
  type CheckpointResult,
  type Guardrail,
  type PeopleChanged,
} from '#shared/finops/campaigns'
import { shiftUtcDay } from '#shared/reports/clock'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { formatDay, formatDayShort, formatPct, usdAbout, usdCents } from './finops-format'

export const LAST_CHECKPOINT = CAMPAIGN_CHECKPOINTS[CAMPAIGN_CHECKPOINTS.length - 1]!

export const EARLY_NOTE = 'Early results often fade; judge at day 60 and 90.'
export const REFERENCE_FOOTNOTE = 'The rest of the organisation is shown for reference. The dollar figure is an estimate, not proof of cause.'
export const MEMBERSHIP_NOTE = "Membership is today's; people who moved are counted where they are now."
export const PROJECT_AUDIENCE_NOTE = "members' spend, not only this project's tagged spend"
export const MEASURE_SOURCE_NOTE =
  'Measures come from per-request usage, so usage a provider reports only as a total, such as Copilot credits, is not in them.'
export const CACHE_REUSE_NOTE = 'Context read from cache is worked out the same way as a practice trial on My usage.'
export const NO_REFERENCE_WHOLE_ORG = 'No reference: the audience is the whole organisation'
export const NO_REFERENCE_SMALL = 'No reference: fewer than 5 people are outside the audience'
export const AHEAD_NOTE = 'Measured the same way once the day is settled.'
export const RESULT_UNKNOWN_FALLBACK = 'The result of this campaign is not known just now.'
export const GUARDRAIL_TOLERANCE = 0.05
export const GUARDRAIL_MIN_DEVELOPERS = 5

export const MEASURE_SHORT: Record<CampaignMeasure, string> = {
  'frontier-share': 'Frontier model share',
  'subagent-frontier-share': 'Subagent frontier share',
  'cache-reuse': 'Context from cache',
  'output-share': 'Output share',
  'cost-per-active-day': 'Cost per active developer day',
}

export const AUDIENCE_KIND_LABEL: Record<AudienceKind, string> = {
  organisation: 'Whole organisation',
  region: 'Region',
  unit: BU_LABEL,
  project: 'Project',
  group: 'Reporting line',
}

export function formatMeasure(measure: CampaignMeasure, v: number | null): string {
  if (v === null) return 'No data'
  return MEASURE_UNIT[measure] === 'share' ? formatPct(v) : usdCents(v)
}

export function peopleWord(n: number): string {
  return `${n} ${n === 1 ? 'person' : 'people'}`
}

export function targetGoal(measure: CampaignMeasure, target: CampaignTarget): string {
  const side = MEASURE_BETTER[measure] === 'down' ? 'under' : 'over'
  return `${side} ${formatMeasure(measure, target.value)} by day ${target.byDay}`
}

export function targetText(measure: CampaignMeasure, target: CampaignTarget): string {
  return `${MEASURE_LABELS[measure]} ${targetGoal(measure, target)}`
}

export function decisionText(c: Pick<CampaignSummary, 'startDay' | 'decisionDay'>): string {
  const day = CAMPAIGN_CHECKPOINTS.find((d) => shiftUtcDay(c.startDay, d) === c.decisionDay)
  return day ? `Keep or stop at day ${day} (${formatDayShort(c.decisionDay)})` : `Keep or stop on ${formatDay(c.decisionDay)}`
}

export function progressText(dayIndex: number | null, startDay: string): string {
  if (dayIndex === null) return `starts ${formatDay(startDay)}`
  if (dayIndex > LAST_CHECKPOINT) return `day ${dayIndex}, past day ${LAST_CHECKPOINT}`
  return `day ${dayIndex} of ${LAST_CHECKPOINT}`
}

export function beforeAfterText(measure: CampaignMeasure, v: BeforeAfter): string {
  return `${formatMeasure(measure, v.before)} to ${formatMeasure(measure, v.after)}`
}

export function improved(measure: CampaignMeasure, v: BeforeAfter): boolean | null {
  if (v.before === null || v.after === null) return null
  return MEASURE_BETTER[measure] === 'down' ? v.after < v.before : v.after > v.before
}

export function avoidedText(cp: Pick<CheckpointResult, 'avoidedUsdPerMonth'>): string {
  if (cp.avoidedUsdPerMonth === null || cp.avoidedUsdPerMonth <= 0) return 'No dollar estimate at this checkpoint'
  return `about ${usdAbout(cp.avoidedUsdPerMonth)} a month avoided`
}

export function peopleChangedText(pc: PeopleChanged): string {
  if (!pc.available) return `People changed being worked out (${pc.pending} pending)`
  return `${pc.changed} of ${pc.had} who had the finding changed (${pc.audience} in the audience)`
}

const round = (v: number | null) => (v === null ? 'no data' : String(Math.round(v)))

export function guardrailText(g: Guardrail): string {
  return `active developers ${round(g.activeDevelopersPerWeek.before)} to ${round(g.activeDevelopersPerWeek.after)} a week.`
}

const held = (v: BeforeAfter) => v.before !== null && v.after !== null && v.after >= v.before * (1 - GUARDRAIL_TOLERANCE)

export type GuardrailVerdict = 'held' | 'fell' | 'too-small'

export function tooSmallToJudge(g: Pick<Guardrail, 'baselineDevelopers'>): boolean {
  return g.baselineDevelopers !== null && g.baselineDevelopers < GUARDRAIL_MIN_DEVELOPERS
}

// why(provider): pull requests are not judged here: GitHub's per-person report leaves out merges on days the person did not use Copilot, so its count can fall while the work holds.
export function guardrailVerdict(g: Guardrail): GuardrailVerdict | null {
  if (!g.window || g.baselineDevelopers === null) return null
  if (tooSmallToJudge(g)) return 'too-small'
  const { before, after } = g.activeDevelopersPerWeek
  if (before === null || after === null) return null
  return held(g.activeDevelopersPerWeek) ? 'held' : 'fell'
}

export const GUARDRAIL_VERDICT_TEXT: Record<GuardrailVerdict, string> = {
  held: 'Active developers did not fall.',
  fell: 'Active developers fell: weigh this before judging the saving.',
  'too-small': `Too small to judge: the 8 weeks before had fewer than ${GUARDRAIL_MIN_DEVELOPERS} active developers.`,
}

export function checkpointHeadline(cp: Pick<CheckpointResult, 'day' | 'date' | 'reached'>): string {
  return cp.reached ? `reached ${formatDayShort(cp.date)}` : formatDayShort(cp.date)
}
