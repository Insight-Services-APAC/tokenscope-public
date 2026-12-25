import { isAdminRole } from '../auth/roles'
import type { BudgetToolKey } from '../schemas/ai-budget'
import type { UnitForecastDay } from './unit-forecast'
import { m365IncompleteNote } from '../usage/microsoft-surface'
import { combinedIncompleteNote } from '../agent-cost/incomplete-words'
import type { AgentCostIncomplete } from '../agent-cost/types'

// why(invariant): one Business Unit's opening (screen A) reads, for its sentence, chart, by-tool totals and tool changes, the usage the unit's burn is measured on (the Business Unit report's burn: usage on the unit's projects plus provider-reported usage of the people placed in it). Project and model changes and the needs are read from usage by people placed in the unit and are labelled as usage beside it. Every sentence is built on the server from the figures beside it.

// why(invariant): the tools of the opening are the budget tools plus "other", the burn's own remainder, so the tools add up to the month total.
export type UsageToolKey = BudgetToolKey | 'openai' | 'other'

export interface UnitOpeningTool {
  tool: UsageToolKey
  label: string
  usd: number
  estimated: boolean
  basis?: 'attributed'
  // why(invariant): present when some of this tool's usage this month has no price: 'usd' is a floor.
  unpriced?: true
}

export interface UnitOpeningHead {
  unitId: string
  unitName: string
  month: string
  today: string
  settledThrough: string | null
  sentence: string
  chartSentence: string
  budgetUsd: number | null
  spentUsd: number
  forecastUsd: number | null
  passesBudgetOn: string | null
  days: UnitForecastDay[]
  lastMonthCumulative: { dayOfMonth: number; cumulativeUsd: number }[]
  byTool: UnitOpeningTool[]
  notes: string[]
  // why(invariant): optional so a response from before this figure existed still draws.
  billable?: BillableShare | null
}

export type UnitMoverKind = 'project' | 'model' | 'tool'

export interface UnitMover {
  kind: UnitMoverKind
  key: string
  deltaUsd: number
  nowUsd: number
  thenUsd: number
  line: string
  projectId: string | null
  managers: string[]
}

export interface UnitChanges {
  sentence: string
  window: { from: string; to: string; prevFrom: string; prevTo: string; days: number } | null
  movers: UnitMover[]
  usageSentence: string
  usageMovers: UnitMover[]
  incompleteNote: string | null
  // why(invariant): optional so a response from before the split existed still draws; null when the unit has fewer than MIN_SPLIT_PEOPLE people in either month or no token count to price.
  split?: ChangeSplit | null
}

export type ChangeSplitKey = 'people' | 'use' | 'mix'

export interface ChangeSplitPart {
  key: ChangeSplitKey
  label: string
  usd: number
  detail: string
}

export interface ChangeSplit {
  peopleThen: number
  peopleNow: number
  thenUsd: number
  nowUsd: number
  totalUsd: number
  parts: ChangeSplitPart[]
  sentence: string
  basis: string
}

export interface ChangeSplitInput {
  peopleThen: number
  peopleNow: number
  tokensThen: number
  tokensNow: number
  usdThen: number
  usdNow: number
}

// why(invariant): the split says nothing for a small team: with fewer people than this in either month "more or fewer people" is one person arriving or leaving, which names someone.
export const MIN_SPLIT_PEOPLE = 5

export const CHANGE_SPLIT_BASIS =
  "Usage of the people in this unit that carries a token count, without Microsoft 365 Copilot, over the same settled days of each month. People are those with usage in the month. Use is tokens per person; cache reads (context read again from the cache, which is cheap) are not counted as use. Price per token is the cost of that usage per token used, which moves with the models used and how much context is reused. The parts are worked out in that order, each at the earlier month's values, so they add up to the change exactly."

const cents = (usd: number): number => Math.round(usd * 100)

// why(invariant): the three parts are a sequential (chained) decomposition of cost = people x tokens per person x price per token, in the order people, use, price: people = (P1-P0) x tokens per person0 x price0; use = P1 x (tokens per person1 - tokens per person0) x price0; mix = P1 x tokens per person1 x (price1 - price0). The terms telescope, so they sum to cost1 - cost0 exactly with no leftover term; a Shapley average over the six orders would be fairer between the parts but could not be said to a lead in one sentence. The cent amounts are shared out by largest remainder so the shown cents add to the shown change.
export function splitChange(i: ChangeSplitInput): ChangeSplit | null {
  if (i.peopleThen < MIN_SPLIT_PEOPLE || i.peopleNow < MIN_SPLIT_PEOPLE) return null
  if (!(i.tokensThen > 0) || !(i.tokensNow > 0)) return null
  const { peopleThen: p0, peopleNow: p1, tokensThen: k0, tokensNow: k1, usdThen: c0, usdNow: c1 } = i
  const raw = [c0 * (p1 / p0 - 1), c0 * (k1 / k0 - p1 / p0), c1 - (c0 * k1) / k0].map((x) => x * 100)
  const thenC = cents(c0)
  const nowC = cents(c1)
  const total = nowC - thenC
  const floors = raw.map(Math.floor)
  let need = total - floors.reduce((a, b) => a + b, 0)
  const step = need >= 0 ? 1 : -1
  const order = raw.map((x, idx) => ({ idx, frac: x - Math.floor(x) })).sort((a, b) => (step > 0 ? b.frac - a.frac : a.frac - b.frac) || a.idx - b.idx)
  const out = [...floors]
  for (let n = 0; need !== 0; n++) {
    out[order[n % 3]!.idx]! += step
    need -= step
  }
  const [peopleUsd, useUsd, mixUsd] = out.map((c) => c / 100) as [number, number, number]
  const usePct = Math.round((k1 / p1 / (k0 / p0) - 1) * 100)
  const per1m = (usd: number, tokens: number): string => `$${((usd / tokens) * 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const parts: ChangeSplitPart[] = [
    { key: 'people', label: 'People', usd: peopleUsd, detail: `${p1.toLocaleString('en-US')} people used AI, was ${p0.toLocaleString('en-US')}` },
    {
      key: 'use',
      label: 'Use per person',
      usd: useUsd,
      detail: usePct === 0 ? 'About the same use per person' : `${Math.abs(usePct)}% ${usePct > 0 ? 'more' : 'less'} use per person`,
    },
    { key: 'mix', label: 'Price per token', usd: mixUsd, detail: `${per1m(c1, k1)} per million tokens, was ${per1m(c0, k0)}. Moves with the models used and how much context is reused` },
  ]
  const totalUsd = total / 100
  const words = parts.map((p) => `${signedUsd2(p.usd)} from ${p.label.toLowerCase()}`)
  return {
    peopleThen: p0,
    peopleNow: p1,
    thenUsd: thenC / 100,
    nowUsd: nowC / 100,
    totalUsd,
    parts,
    sentence: `The change of ${signedUsd2(totalUsd)} splits into ${words[0]}, ${words[1]} and ${words[2]}.`,
    basis: CHANGE_SPLIT_BASIS,
  }
}

export interface ChangeSplitBar {
  key: ChangeSplitKey
  label: string
  usd: number
  side: 'up' | 'down'
  widthPct: number
}

// why(invariant): one bar drawn about a centre line: parts that add cost reach right, parts that save it reach left, both on the one scale of the larger side, so equal dollars are equal widths. Direction is also said in words and signs, never by colour alone.
export function splitBarSegments(parts: readonly ChangeSplitPart[]): { segments: ChangeSplitBar[]; upUsd: number; downUsd: number } {
  const up = parts.filter((p) => p.usd > 0).reduce((a, p) => a + p.usd, 0)
  const down = parts.filter((p) => p.usd < 0).reduce((a, p) => a - p.usd, 0)
  const scale = Math.max(up, down)
  const segments = parts
    .filter((p) => p.usd !== 0)
    .map((p): ChangeSplitBar => ({ key: p.key, label: p.label, usd: p.usd, side: p.usd > 0 ? 'up' : 'down', widthPct: scale > 0 ? (Math.abs(p.usd) / scale) * 100 : 0 }))
  return { segments, upUsd: up, downUsd: down }
}

export interface BillableMonth {
  month: string
  billableUsd: number
  totalUsd: number
  // why(invariant): null when the month has no spend yet, or when usage with no price makes its total unsure.
  share: number | null
  partial: boolean
  incomplete: boolean
}

export interface BillableShare {
  month: string
  throughDay: string | null
  sentence: string
  basis: string
  months: BillableMonth[]
}

export interface BillableRow {
  month: string
  billableUsd: number
  totalUsd: number
  unpriced: boolean
  unpricedTools?: UsageToolKey[]
}

export const BILLABLE_MONTHS = 6

export const BILLABLE_BASIS =
  "The share is of all the unit's usage spend, including work on no project and on pursuit and internal projects, so what is not billable stays in the total. A project's type is the one recorded on the project. This is usage priced at the usage rate, not an invoice."

// why(invariant): the headline is this month to the last settled day, drawn partial because the month is still filling; the five months before it are whole. Only the project type recorded on the project says billable; the chargeable-or-not axis of the billed lane is a different question and is not read here.
export function buildBillableShare(a: { rows: readonly BillableRow[]; month: string; settledThrough: string | null; months: readonly string[] }): BillableShare {
  const by = new Map(a.rows.map((r) => [r.month, r]))
  const months = a.months.map((month): BillableMonth => {
    const r = by.get(month)
    const total = r?.totalUsd ?? 0
    const incomplete = r?.unpriced === true
    return {
      month,
      billableUsd: r?.billableUsd ?? 0,
      totalUsd: total,
      share: !incomplete && total > 0 ? Math.round(((r?.billableUsd ?? 0) / total) * 10000) / 10000 : null,
      partial: month === a.month,
      incomplete,
    }
  })
  const cur = months.find((m) => m.month === a.month)
  const upTo = a.settledThrough ? ` to ${dayMonth(a.settledThrough)}` : ''
  let sentence: string
  if (cur?.incomplete) sentence = 'The billable share this month cannot be stated yet: some usage has no price.'
  else if (!cur || cur.totalUsd <= 0) sentence = 'No settled spend yet this month, so there is no billable share to show.'
  else sentence = `${Math.round((cur.share ?? 0) * 100)}% of this unit's spend so far this month${upTo} is on billable projects: ${usd0(cur.billableUsd)} of ${usd0(cur.totalUsd)}.`
  return { month: a.month, throughDay: a.settledThrough, sentence, basis: BILLABLE_BASIS, months }
}

export interface UnitNeedProject {
  kind: 'project-over-budget'
  dollars: number
  projectId: string
  line: string
  managerCount: number
  askLabel: string | null
  incomplete: string | null
}

export interface UnitNeedUntagged {
  kind: 'no-project'
  dollars: number
  line: string
  people: number
  assignHref: string
}

export type UnitNeed = UnitNeedProject | UnitNeedUntagged

export interface UnitOpeningDetail {
  unitId: string
  changes: UnitChanges
  needs: UnitNeed[]
  canAct: boolean
  canSeeLimits: boolean
}

export type BackingBucketKey = 'covered' | 'above' | 'no-budget' | 'no-project' | 'not-broken-down'

export const BACKING_BUCKETS: readonly { key: BackingBucketKey; label: string; backed: boolean }[] = [
  { key: 'covered', label: "Covered by a project's budget", backed: true },
  { key: 'above', label: "Above the project's budget", backed: false },
  { key: 'no-budget', label: 'On a project that has no budget', backed: false },
  { key: 'no-project', label: 'On no project', backed: false },
  { key: 'not-broken-down', label: 'Not broken down yet', backed: false },
]

export type BackingFixKind = 'reminder' | 'assign' | 'ask' | 'above' | 'not-broken-down' | 'none'

export interface BackingProject {
  id: string
  code: string
  name: string
  // why(invariant): only managers a notice can reach (active, signed in); an empty list means "No manager set".
  managers: string[]
}

export interface BackingFix {
  kind: BackingFixKind
  usd: number
  line: string
  buttonLabel: string | null
  projectIds: string[]
  // why(rbac): only the projects the viewer may already open; the others are not named.
  projects: BackingProject[]
}

export interface BackingUnit {
  unitId: string
  name: string
  regionCode: string
  totalUsd: number
  unbackedUsd: number
  buckets: Record<BackingBucketKey, number>
  fix: BackingFix
  canAct: boolean
  assignHref: string
}

export interface UnitBacking {
  month: string
  throughDay: string | null
  sentence: string
  scopeName: string
  totalUsd: number
  unbackedUsd: number
  units: BackingUnit[]
  total: number
  offset: number
  limit: number
  nextOffset: number | null
}

export interface ReminderResult {
  sent: number
  alreadyToday: number
  more: number
}

export interface AskManagerResult {
  asked: number
  alreadyAsked: number
  noManager: boolean
}

export const MAX_REMINDERS_PER_PRESS = 500
export const BACKING_PAGE = 25
export const ASK_PROJECTS_MAX = 5
// why(invariant): a row says "Nothing large" only when its part with no budget behind it is under this share of its spend and under this many dollars.
export const NOTHING_LARGE_SHARE = 0.05
export const NOTHING_LARGE_USD = 100

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function dayMonth(day: string): string {
  return `${Number(day.slice(8, 10))} ${MONTH_ABBR[Number(day.slice(5, 7)) - 1]}`
}

export function usd0(n: number): string {
  return `$${Math.round(n).toLocaleString('en-US')}`
}

export function signedUsd0(n: number): string {
  return `${n < 0 ? '−' : '+'}${usd0(Math.abs(n))}`
}

export function signedUsd2(n: number): string {
  return `${n < 0 ? '−' : '+'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
}

export const CHANGES_HEADING = 'What changed since last month'

export function openingSentence(a: {
  unitName: string
  spentUsd: number
  forecastUsd: number | null
  budgetUsd: number | null
  passesBudgetOn: string | null
  settledThrough: string | null
  reason: string | null
  atLeast?: string | null
}): string {
  const { unitName, spentUsd, forecastUsd, budgetUsd, passesBudgetOn, settledThrough, reason } = a
  const upTo = settledThrough !== null ? `, to ${dayMonth(settledThrough)}` : ''
  // why(invariant): with any usage unpriced the spend is a lower bound: no forecast, and no verdict short of "over", which a floor above the budget proves.
  if (a.atLeast) {
    const floor = Math.floor(spentUsd)
    if (floor <= 0) {
      const against = budgetUsd !== null ? `, against its ${usd0(budgetUsd)} budget` : ''
      return `Unknown: what ${unitName} has spent so far this month${upTo}${against} (${a.atLeast}).`
    }
    const budget = budgetUsd !== null ? ` of its ${usd0(budgetUsd)} budget` : ''
    const head = `${unitName} has at least ${usd0(floor)}${budget} so far this month${upTo}.`
    if (budgetUsd !== null && spentUsd > budgetUsd) return `${head} It is over the budget (${a.atLeast}).`
    return `${head} Whether it is over cannot be said yet (${a.atLeast}).`
  }
  if (forecastUsd === null) {
    const head = `${unitName} has spent ${usd0(spentUsd)} so far this month${upTo}`
    const budget = budgetUsd !== null ? ` against a ${usd0(budgetUsd)} budget` : ''
    const why = (reason ?? 'there is no usage to forecast from').replace(/\.$/, '')
    return `${head}${budget}. There is no forecast yet: ${why}.`
  }
  if (budgetUsd === null) return `${unitName} is heading for ${usd0(forecastUsd)} this month. It has no budget set.`
  const head = `${unitName} is heading for ${usd0(forecastUsd)} against a ${usd0(budgetUsd)} budget this month.`
  if (forecastUsd <= budgetUsd) return `${head} That is inside the budget, with ${usd0(budgetUsd - forecastUsd)} to spare.`
  if (passesBudgetOn === null) return `${head} It ends over the budget.`
  const past = settledThrough !== null && passesBudgetOn <= settledThrough
  return `${head} It ${past ? 'passed' : 'passes'} the budget ${past ? 'on' : 'around'} ${dayMonth(passesBudgetOn)}.`
}

export function chartAriaSentence(a: {
  unitName: string
  settledThrough: string | null
  actualUsd: number | null
  forecastUsd: number | null
  budgetUsd: number | null
  lastMonthEndUsd: number | null
  lastMonthLowerBound?: boolean
  lastMonthThrough?: string | null
  atLeast?: boolean
}): string {
  const parts = [`Cumulative AI spend this month for ${a.unitName}.`]
  parts.push(
    a.actualUsd !== null && a.settledThrough !== null
      ? a.atLeast
        ? Math.floor(a.actualUsd) > 0
          ? `At least ${usd0(Math.floor(a.actualUsd))} spent to ${dayMonth(a.settledThrough)}.`
          : `Unknown spend to ${dayMonth(a.settledThrough)}.`
        : `${usd0(a.actualUsd)} spent to ${dayMonth(a.settledThrough)}.`
      : 'No settled day yet.',
  )
  if (a.forecastUsd !== null) parts.push(`Forecast to month end ${usd0(a.forecastUsd)}.`)
  if (a.budgetUsd !== null) parts.push(`Budget ${usd0(a.budgetUsd)}.`)
  if (a.lastMonthEndUsd !== null) {
    const by = a.lastMonthThrough ? ` by ${dayMonth(a.lastMonthThrough)}` : ''
    const exact = !a.lastMonthLowerBound && !a.lastMonthThrough
    const amount = !a.lastMonthLowerBound ? usd0(a.lastMonthEndUsd) : Math.floor(a.lastMonthEndUsd) > 0 ? `at least ${usd0(Math.floor(a.lastMonthEndUsd))}` : 'an Unknown amount'
    parts.push(`Last month ${exact ? 'ended at' : 'reached'} ${amount}${by}.`)
  }
  return parts.join(' ')
}

export function reminderSummary(r: ReminderResult): string {
  if (r.sent === 0 && r.alreadyToday > 0) {
    return `Nobody was reminded: ${plural(r.alreadyToday, 'person has', 'people have')} a reminder waiting.`
  }
  const skipped = r.alreadyToday > 0 ? ` ${plural(r.alreadyToday, 'person', 'people')} already had a reminder waiting and skipped.` : ''
  const more = r.more > 0 ? ` ${plural(r.more, 'more person has', 'more people have')} untagged work; one press reaches at most ${MAX_REMINDERS_PER_PRESS}.` : ''
  return `Reminded ${plural(r.sent, 'person', 'people')}.${skipped}${more}`
}

export function askSummary(r: AskManagerResult): string {
  if (r.noManager) return 'This project has no manager who can be asked.'
  if (r.asked === 0) return 'The manager was asked already and has not read it yet.'
  return r.asked === 1 ? 'Asked the manager.' : `Asked ${r.asked} managers.`
}

// why(rbac): the people at a Microsoft limit are named to an admin of any region (the named-people route's rule), whether or not that admin also owns the unit.
export function canSeeUnitLimits(session: { role: string }, microsoftOn: boolean): boolean {
  return microsoftOn && isAdminRole(session.role)
}

// why(invariant): the Needs card and the manager notice both total a project the way the budget alert does: the live total of all the project's usage by anyone in any unit. The project page reads a settled rollup, which can be ahead of or behind the live total while assigned usage is still being worked out, so both say so, in the page's own words.
export const LIVE_TOTAL_BASIS = "That is the live total of all the project's usage by anyone in any unit; the project page's figure can differ while assigned usage is still being worked out."

// why(invariant): "over budget" is never stated as fact when Microsoft credits lack a monthly price or an agent's run cost is incomplete (the total is then a lower bound, as the budget alert defers).
export function overBudgetLine(a: {
  name: string
  spentUsd: number
  budgetUsd: number
  daysLeft: number
  unpricedMonths?: readonly string[] | null
  agentIncomplete?: readonly AgentCostIncomplete[] | null
}): string {
  const left = plural(a.daysLeft, 'day', 'days')
  const note = combinedIncompleteNote(m365IncompleteNote(a.unpricedMonths), a.agentIncomplete ?? [])
  if (note) {
    return `${a.name} has at least ${usd0(a.spentUsd)} of its ${usd0(a.budgetUsd)} project budget this month, with ${left} left. Whether it is over cannot be said yet (${note}). ${LIVE_TOTAL_BASIS}`
  }
  return `${a.name} is over its own project budget: ${usd0(a.spentUsd)} of ${usd0(a.budgetUsd)} this month, with ${left} left. ${LIVE_TOTAL_BASIS}`
}

// why(invariant): the manager notice states the live month total the alert reads; a lower bound (credits with no monthly price, or incomplete agent run cost) is said as at least, never as over or under.
export function managerAskState(a: {
  budgetUsd: number | null
  spentUsd: number
  unpricedMonths?: readonly string[] | null
  agentIncomplete?: readonly AgentCostIncomplete[] | null
}): string {
  const { budgetUsd: budget, spentUsd: spent } = a
  const note = combinedIncompleteNote(m365IncompleteNote(a.unpricedMonths), a.agentIncomplete ?? [])
  if (note) {
    return budget === null || budget <= 0
      ? `it runs with no budget this month and has spent at least ${usd0(spent)} (${note})`
      : `it has at least ${usd0(spent)} of its ${usd0(budget)} budget this month, and whether it is over cannot be said yet (${note})`
  }
  if (budget === null || budget <= 0) return `it runs with no budget this month and has spent ${usd0(spent)}`
  return spent > budget
    ? `it is over its budget this month: ${usd0(spent)} of ${usd0(budget)}`
    : `it has used ${usd0(spent)} of its ${usd0(budget)} budget this month`
}

// why(invariant): a tool amount that leaves out usage with no price is said as a floor, rounded down, and a floor under a dollar is not known.
export const toolUsdText = (t: Pick<UnitOpeningTool, 'usd' | 'unpriced'>): string =>
  !t.unpriced ? usd0(t.usd) : Math.floor(t.usd) > 0 ? `at least ${usd0(Math.floor(t.usd))}` : 'Unknown'
