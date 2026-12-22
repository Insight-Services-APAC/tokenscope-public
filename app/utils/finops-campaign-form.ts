import {
  LEVER_MEASURES,
  MEASURE_UNIT,
  type AudienceKind,
  type CampaignAudience,
  type CampaignClock,
  type CampaignMeasure,
  type CampaignOptionsBody,
  type CampaignSummary,
  type CheckpointDay,
  type ShownAudience,
} from '#shared/finops/campaigns'
import type { DollarLever } from '#shared/finops/levers'
import { shiftUtcDay } from '#shared/reports/clock'
import {
  MIN_DECISION_AFTER_START_DAYS,
  TARGET_DECIMALS,
  TARGET_VALUE_MAX,
  type CampaignInput,
  type CampaignPatch,
} from '#shared/schemas/finops-campaign'
import { formatDay } from './finops-format'

export const MIN_DECISION_DAYS = MIN_DECISION_AFTER_START_DAYS
export const LOCKED_FIELDS = ['lever', 'measure', 'target', 'startDay', 'decisionDay', 'audience'] as const

export interface CampaignFormState {
  name: string
  ask: string
  ownerTeammateId: string
  lever: DollarLever | ''
  measure: CampaignMeasure | ''
  targetText: string
  targetByDay: CheckpointDay
  startDay: string
  decisionDay: string
  audienceKind: AudienceKind
  audienceId: string
}

export function emptyForm(clock?: CampaignClock): CampaignFormState {
  return {
    name: '',
    ask: '',
    ownerTeammateId: '',
    lever: '',
    measure: '',
    targetText: '',
    targetByDay: 90,
    startDay: clock?.today ?? '',
    decisionDay: '',
    audienceKind: 'organisation',
    audienceId: '',
  }
}

export type CampaignSeed = { kind: 'region' | 'project'; id: string }

export function campaignSeedLink(seed: CampaignSeed | null): string {
  return seed ? `/finops/campaigns/new?${seed.kind}=${encodeURIComponent(seed.id)}` : '/finops/campaigns/new'
}

// why(invariant): an audience asked for in the link but not on offer (an ended project) keeps its kind with nothing chosen, so the form asks for one and never falls back to the whole organisation.
export function seededForm(
  options: Pick<CampaignOptionsBody, 'clock' | 'regions' | 'projects'>,
  query: Record<string, unknown>,
): { form: CampaignFormState; notOffered: CampaignSeed['kind'] | null } {
  const form = emptyForm(options.clock)
  for (const kind of ['project', 'region'] as const) {
    const id = query[kind]
    if (typeof id !== 'string' || !id) continue
    const offered = (kind === 'project' ? options.projects : options.regions).some((o) => o.id === id)
    return {
      form: { ...form, audienceKind: kind, audienceId: offered ? id : '' },
      notOffered: offered ? null : kind,
    }
  }
  return { form, notOffered: null }
}

function audienceId(a: ShownAudience): string {
  switch (a.kind) {
    case 'organisation':
      return ''
    case 'region':
      return a.regionId
    case 'unit':
      return a.unitId
    case 'project':
      return a.projectId
    case 'group':
      return a.managerOid ?? ''
  }
}

const PERCENT_DECIMALS = TARGET_DECIMALS - 2

export function targetToText(measure: CampaignMeasure, value: number): string {
  return MEASURE_UNIT[measure] === 'share' ? String(Number((value * 100).toFixed(PERCENT_DECIMALS))) : String(value)
}

export function formFromSummary(c: CampaignSummary): CampaignFormState {
  return {
    name: c.name,
    ask: c.ask,
    ownerTeammateId: c.owner.teammateId,
    lever: c.lever,
    measure: c.measure,
    targetText: targetToText(c.measure, c.target.value),
    targetByDay: c.target.byDay,
    startDay: c.startDay,
    decisionDay: c.decisionDay,
    audienceKind: c.audience.kind,
    audienceId: audienceId(c.audience),
  }
}

export function buildAudience(kind: AudienceKind, id: string): CampaignAudience | null {
  if (kind === 'organisation') return { kind }
  if (!id) return null
  switch (kind) {
    case 'region':
      return { kind, regionId: id }
    case 'unit':
      return { kind, unitId: id }
    case 'project':
      return { kind, projectId: id }
    case 'group':
      return { kind, managerOid: id }
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

const decimalsAtMost = (places: number) => new RegExp(`^\\d+(\\.\\d{1,${places}})?$`)

export function parseTarget(measure: CampaignMeasure | '', text: string): number | null {
  if (!measure) return null
  const share = MEASURE_UNIT[measure] === 'share'
  const t = text.trim()
  if (!decimalsAtMost(share ? PERCENT_DECIMALS : TARGET_DECIMALS).test(t)) return null
  const n = Number(t)
  if (share) return n <= 100 ? Number((n / 100).toFixed(TARGET_DECIMALS)) : null
  return n <= TARGET_VALUE_MAX ? n : null
}

export type FormErrors = Partial<Record<keyof CampaignFormState, string>>

const sameAudience = (a: CampaignFormState, b: CampaignFormState) =>
  a.audienceKind === b.audienceKind && a.audienceId === b.audienceId

// why(security): with named people off a reporting line reaches the form without its manager, so an audience the edit leaves as it was is valid as stored.
export function formErrors(f: CampaignFormState, initial?: CampaignFormState): FormErrors {
  const e: FormErrors = {}
  if (!f.name.trim()) e.name = 'Give the campaign a name.'
  if (!f.ask.trim()) e.ask = 'Say what the campaign asks people to do.'
  if (!f.ownerTeammateId) e.ownerTeammateId = 'Choose who owns the campaign.'
  if (!f.lever) e.lever = 'Choose the lever.'
  if (!f.measure) e.measure = 'Choose the measure.'
  else if (f.lever && !LEVER_MEASURES[f.lever].includes(f.measure)) e.measure = 'This measure does not belong to the lever.'
  if (f.measure && parseTarget(f.measure, f.targetText) === null)
    e.targetText =
      MEASURE_UNIT[f.measure] === 'share'
        ? `Enter a percentage from 0 to 100, with at most ${PERCENT_DECIMALS} decimal places.`
        : `Enter a dollar amount from 0 to ${TARGET_VALUE_MAX.toLocaleString('en-US')}, with at most ${TARGET_DECIMALS} decimal places.`
  if (!DAY_RE.test(f.startDay)) e.startDay = 'Choose the start date.'
  if (!DAY_RE.test(f.decisionDay)) e.decisionDay = 'Choose the decision date.'
  else if (DAY_RE.test(f.startDay) && f.decisionDay < earliestDecisionDay(f.startDay, f.targetByDay)) {
    const earliest = formatDay(earliestDecisionDay(f.startDay, f.targetByDay))
    e.decisionDay =
      f.targetByDay > MIN_DECISION_DAYS
        ? `The decision date must be on or after the target's checkpoint, day ${f.targetByDay}: on or after ${earliest}.`
        : `The decision date must be at least ${MIN_DECISION_DAYS} days after the start, on or after ${earliest}.`
  }
  if (!buildAudience(f.audienceKind, f.audienceId) && !(initial && f.audienceKind === 'group' && sameAudience(f, initial)))
    e.audienceId = 'Choose who the campaign is for.'
  return e
}

export function earliestDecisionDay(startDay: string, targetByDay: CheckpointDay): string {
  return shiftUtcDay(startDay, Math.max(MIN_DECISION_DAYS, targetByDay))
}

export function toInput(f: CampaignFormState): CampaignInput | null {
  const target = parseTarget(f.measure, f.targetText)
  const audience = buildAudience(f.audienceKind, f.audienceId)
  if (Object.keys(formErrors(f)).length || !f.lever || !f.measure || target === null || !audience) return null
  return {
    name: f.name.trim(),
    ask: f.ask.trim(),
    ownerTeammateId: f.ownerTeammateId,
    lever: f.lever,
    measure: f.measure,
    target: { value: target, byDay: f.targetByDay },
    startDay: f.startDay,
    decisionDay: f.decisionDay,
    audience,
  }
}

export function toPatch(f: CampaignFormState, initial: CampaignFormState, locked: boolean): CampaignPatch | null {
  if (Object.keys(formErrors(f, initial)).length || !f.lever || !f.measure) return null
  const patch: CampaignPatch = {}
  if (f.name.trim() !== initial.name.trim()) patch.name = f.name.trim()
  if (f.ask.trim() !== initial.ask.trim()) patch.ask = f.ask.trim()
  if (f.ownerTeammateId !== initial.ownerTeammateId) patch.ownerTeammateId = f.ownerTeammateId
  if (locked) return patch
  if (f.lever !== initial.lever) patch.lever = f.lever
  if (f.measure !== initial.measure) patch.measure = f.measure
  if (f.measure !== initial.measure || f.targetText.trim() !== initial.targetText.trim() || f.targetByDay !== initial.targetByDay) {
    const value = parseTarget(f.measure, f.targetText)
    if (value === null) return null
    patch.target = { value, byDay: f.targetByDay }
  }
  if (f.startDay !== initial.startDay) patch.startDay = f.startDay
  if (f.decisionDay !== initial.decisionDay) patch.decisionDay = f.decisionDay
  if (!sameAudience(f, initial)) {
    const audience = buildAudience(f.audienceKind, f.audienceId)
    if (!audience) return null
    patch.audience = audience
  }
  return patch
}
