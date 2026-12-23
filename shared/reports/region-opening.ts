import { plural, usd0 } from '../ai-budget/unit-opening'
import { BU_LABEL, BU_LABEL_PLURAL } from './vocabulary'
import { shiftUtcDay } from './clock'

// why(invariant): the Region opening sentence is built only from figures the tiles and rank cards below it already show (the lens's total and its change on the same pace window, active people, and the rank's own rows), so it states nothing they do not back.

export interface RegionOpeningGroup {
  label: string
  value: number | null
  // why(invariant): the group's own amount can still change, whatever the total says: a part of a known total can be unknown.
  incomplete?: boolean
  isDefault?: boolean
}

export interface RegionOpeningInput {
  name: string
  lens: 'usage' | 'chargeback'
  // why(invariant): null is unknown, and incomplete makes the total only the priced part: said as such, and no share is worked from it.
  totalUsd: number | null
  incomplete?: boolean
  changePct: number | null
  activeUsers: number
  monthLabel: string
  range: { from: string; to: string } | null
  monthToDate: boolean
  previousCut?: boolean
  groups: RegionOpeningGroup[]
  groupNoun: { one: string; many: string }
}

const MAX_LEADERS = 3
const MIN_SHARE = 0.5
const NUMBER_WORDS = ['', 'One', 'Two', 'Three']

export const PRACTICE_NOUN = { one: 'practice', many: 'practices' }
export const BU_NOUN = { one: BU_LABEL, many: BU_LABEL_PLURAL }
export const REGION_NOUN = { one: 'region', many: 'regions' }

export interface OpeningPeriodMeta {
  month: string
  range?: { from: string; to: string } | null
  settledThrough?: string | null
  asOfDate?: string | null
}

const daysInMonthKey = (m: string): number => Number(shiftUtcDay(`${shiftUtcDay(`${m}-28`, 4).slice(0, 7)}-01`, -1).slice(8, 10))

export function openingPeriod(
  meta: OpeningPeriodMeta,
  chargeback: boolean,
): Pick<RegionOpeningInput, 'range' | 'monthToDate' | 'previousCut'> {
  const range = meta.range ?? null
  return {
    range,
    monthToDate: !range && !!meta.settledThrough && meta.month === shiftUtcDay(meta.settledThrough, 1).slice(0, 7),
    previousCut: !chargeback && !!meta.asOfDate && Number(meta.asOfDate.slice(8, 10)) < daysInMonthKey(shiftUtcDay(`${meta.month}-01`, -1).slice(0, 7)),
  }
}

function periodPhrase(i: RegionOpeningInput): string {
  if (i.range) return `from ${i.range.from} to ${i.range.to}`
  return i.monthToDate ? `so far in ${i.monthLabel}` : `in ${i.monthLabel}`
}

function changePhrase(i: RegionOpeningInput): string | null {
  if (i.changePct == null) return null
  // why(invariant): the Usage change compares the same number of days of the month before, so a finished month shorter than the one before it is compared with that month's first days, never the whole of it
  const basis = i.monthToDate ? 'at the same day last month' : i.previousCut ? 'the same days of the month before' : 'the month before'
  const pct = Math.round(Math.abs(i.changePct) * 100)
  if (pct === 0) return `about the same as ${basis}`
  return `${pct}% ${i.changePct > 0 ? 'more' : 'less'} than ${basis}`
}

function concentrationSentence(i: RegionOpeningInput): string | null {
  if (i.incomplete || i.totalUsd === null || i.groups.some((g) => g.incomplete || g.value === null)) return null
  const total = i.groups.reduce((s, g) => s + (g.value ?? 0), 0)
  if (total <= 0) return null
  const ranked = i.groups.filter((g) => !g.isDefault && (g.value ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
  if (ranked.length < 2) return null
  let sum = 0
  for (let n = 1; n <= Math.min(MAX_LEADERS, ranked.length - 1); n++) {
    sum += ranked[n - 1]!.value ?? 0
    if (sum / total >= MIN_SHARE) {
      const pct = Math.round((sum / total) * 100)
      return n === 1
        ? `One ${i.groupNoun.one} makes up ${pct}% of it`
        : `${NUMBER_WORDS[n]} ${i.groupNoun.many} make up ${pct}% of it`
    }
  }
  return null
}

function totalPhrase(i: RegionOpeningInput): string {
  if (i.totalUsd === null || (i.incomplete && i.totalUsd < 1)) return 'an unknown amount'
  return i.incomplete ? `at least ${usd0(Math.floor(i.totalUsd))}` : usd0(i.totalUsd)
}

export function regionOpeningSentence(i: RegionOpeningInput): string {
  const verb = i.lens === 'chargeback' ? `has ${totalPhrase(i)} chargeable` : `has used ${totalPhrase(i)}`
  const change = changePhrase(i)
  const lead = `${i.name} ${verb} ${periodPhrase(i)}${change ? `, ${change}` : ''}.`
  const conc = concentrationSentence(i)
  const people =
    i.activeUsers > 0 ? (i.activeUsers === 1 ? '1 person was active' : `${plural(i.activeUsers, 'person', 'people')} were active`) : null
  if (conc && people) return `${lead} ${conc}, and ${people}.`
  if (conc) return `${lead} ${conc}.`
  if (people) return `${lead} ${people}.`
  return lead
}
