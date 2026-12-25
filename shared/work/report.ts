import { REWORK_ACTIVITY, RELEASE_ACTIVITY, REWORK_WARN_SHARE, UNSPECIFIED_USE_CASE } from './stretch'
import { shiftUtcDay, utcWeekStart } from '../reports/clock'
import { codexLowerBoundUsd } from '../usage/openai-surface'

export { REWORK_WARN_SHARE, UNSPECIFIED_USE_CASE }

export const WORK_ITEM_LIST_CAP = 50
export const INFERRED_WORK_SOURCES: readonly string[] = ['assistant', 'detection']
export const FRONTIER_MOST_SHARE = 0.5

export type ModelTier = 'frontier' | 'workhorse' | 'lightweight' | 'specialised' | 'unclassified'
export const MODEL_TIERS: readonly ModelTier[] = ['frontier', 'workhorse', 'lightweight', 'specialised', 'unclassified']

export interface WorkScanRow {
  work_item: string
  teammate_id: string
  activity: string | null
  use_case: string | null
  work_source: string | null
  tool: string | null
  model: string | null
  cost_usd: number
  unpriced?: boolean
}

export interface WorkItemFacts {
  first_from: string | null
  released_stretch: boolean
  marked_delivered: boolean
}

export interface ActivityCost {
  activity: string
  cost_usd: string
}

export interface WorkItemRow {
  work_item: string
  cost_usd: string
  rework_usd: string
  rework_share: number | null
  rework_warn: boolean
  delivered: boolean
  inferred_usd: string
  by_activity: ActivityCost[]
  // why(invariant): present when some usage has no price: every amount here is a floor, and no share is given.
  unpriced?: true
}

export interface TierCost {
  tier: ModelTier
  cost_usd: string
}

export interface UseCaseRow {
  activity: string
  use_case: string
  cost_usd: string
  work_items: number
  tiers: TierCost[]
  frontier_share: number | null
  mostly_frontier: boolean
  unpriced?: true
}

export interface WorkItemTiles {
  delivered_items: number
  median_cost_per_delivered_usd: string | null
  rework_share: number | null
  rework_warn: boolean
  started_items: number
  started_delivered: number
  completion_rate: number | null
  started_not_delivered_usd: string
  claude_usd: string
  copilot_usd: string
  openai_usd: string
  other_usd: string
  // why(invariant): present when some usage on a work item has no price (the vendor amounts are floors), or on one started and not delivered.
  unpriced?: true
  started_unpriced?: true
}

export interface WorkItemsReport {
  has_work_items: true
  window: { from: string; to: string }
  project_total_usd: string
  work_item_total_usd: string
  not_tied_usd: string
  tiles: WorkItemTiles
  activities: string[]
  items: WorkItemRow[]
  items_total: number
  items_hidden: number
  hidden_usd: string
  inferred_share: number | null
  use_cases: UseCaseRow[]
  // why(invariant): set when the project has classified activity but no work item; "Not tied to a work item" is then the only row, split by activity.
  classified_only?: true
  // why(invariant): present when the project's total, and so what is not tied, leaves out usage with no price.
  unpriced?: true
  hidden_unpriced?: true
  not_tied_by_activity?: ActivityCost[]
}

export type WorkItemsResponse = { has_work_items: false } | WorkItemsReport

export interface WorkItemHarnessCost {
  harness: string
  cost_usd: string
}
export interface WorkItemModelCost {
  model: string
  tier: ModelTier
  cost_usd: string
}
export interface WorkItemUseCaseCost {
  activity: string
  use_case: string
  cost_usd: string
}
export interface WorkItemWeek {
  week: string
  cost_usd: string
  partial: boolean
}

export interface WorkItemDetail {
  work_item: string
  window: { from: string; to: string }
  cost_usd: string
  delivered: boolean
  inferred_usd: string
  by_use_case: WorkItemUseCaseCost[]
  by_harness: WorkItemHarnessCost[]
  by_model: WorkItemModelCost[]
  weeks: WorkItemWeek[]
  settled_through: string
  // why(invariant): present when some of the item's usage has no price: every amount is a floor and no week is drawn.
  unpriced?: true
}

const cents = (n: number): string => n.toFixed(2)
// why(invariant): an amount that leaves out usage with no price is a floor, rounded down.
export const amountOf = (usd: number, unpriced: boolean | undefined): string => cents(unpriced ? codexLowerBoundUsd(usd) : usd)
const flag = (unpriced: boolean | undefined) => (unpriced ? { unpriced: true as const } : {})
const lower = (s: string | null): string => (s ?? '').trim().toLowerCase()

export const isReworkActivity = (activity: string | null): boolean => lower(activity) === REWORK_ACTIVITY
export const isReleaseActivity = (activity: string | null): boolean => lower(activity) === RELEASE_ACTIVITY
export const isInferredSource = (source: string | null): boolean => source !== null && INFERRED_WORK_SOURCES.includes(source)

export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function shareOf(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null
}

export const isReworkWarn = (share: number | null): boolean => share !== null && share > REWORK_WARN_SHARE

export function vendorGroup(vendor: string): 'claude' | 'copilot' | 'openai' | 'other' {
  if (vendor === 'claude') return 'claude'
  if (vendor === 'openai') return 'openai'
  if (vendor.startsWith('copilot')) return 'copilot'
  return 'other'
}

interface ItemAcc {
  cost: number
  unpriced: boolean
  rework: number
  release: number
  inferred: number
  byActivity: Map<string, number>
}

export interface BuildWorkItemsInput {
  rows: readonly WorkScanRow[]
  facts: ReadonlyMap<string, WorkItemFacts>
  window: { startIso: string; endIso: string; from: string; to: string }
  projectTotalUsd: number
  projectUnpriced?: boolean
  activityOrder: readonly string[]
  tierOf: (model: string | null) => ModelTier
  vendorOf: (tool: string | null) => string
}

export function buildWorkItemsReport(input: BuildWorkItemsInput): WorkItemsReport | null {
  const { rows, facts, window } = input
  const items = new Map<string, ItemAcc>()
  const useCases = new Map<string, { activity: string; use_case: string; cost: number; unpriced: boolean; items: Set<string>; tiers: Map<ModelTier, number> }>()
  let total = 0
  let rework = 0
  let inferred = 0
  const vendor = { claude: 0, copilot: 0, openai: 0, other: 0 }
  for (const r of rows) {
    const cur = items.get(r.work_item) ?? { cost: 0, unpriced: false, rework: 0, release: 0, inferred: 0, byActivity: new Map<string, number>() }
    const activity = r.activity ?? 'untagged'
    cur.cost += r.cost_usd
    if (r.unpriced) cur.unpriced = true
    cur.byActivity.set(activity, (cur.byActivity.get(activity) ?? 0) + r.cost_usd)
    if (isReworkActivity(r.activity)) cur.rework += r.cost_usd
    if (isReleaseActivity(r.activity)) cur.release += r.cost_usd
    if (isInferredSource(r.work_source)) cur.inferred += r.cost_usd
    items.set(r.work_item, cur)
    total += r.cost_usd
    if (isReworkActivity(r.activity)) rework += r.cost_usd
    if (isInferredSource(r.work_source)) inferred += r.cost_usd
    vendor[vendorGroup(input.vendorOf(r.tool))] += r.cost_usd

    const useCase = r.use_case ?? UNSPECIFIED_USE_CASE
    const key = `${activity}\u0000${useCase}`
    const uc = useCases.get(key) ?? { activity, use_case: useCase, cost: 0, unpriced: false, items: new Set<string>(), tiers: new Map<ModelTier, number>() }
    uc.cost += r.cost_usd
    if (r.unpriced) uc.unpriced = true
    uc.items.add(r.work_item)
    const tier = input.tierOf(r.model)
    uc.tiers.set(tier, (uc.tiers.get(tier) ?? 0) + r.cost_usd)
    useCases.set(key, uc)
  }
  if (items.size === 0) return null

  const deliveredOf = (item: string, acc: ItemAcc): boolean => {
    const f = facts.get(item)
    return acc.release > 0 || f?.released_stretch === true || f?.marked_delivered === true
  }
  const deliveredCosts: number[] = []
  let deliveredUnpriced = false
  let started = 0
  let startedDelivered = 0
  let startedNotDeliveredUsd = 0
  let startedUnpriced = false
  for (const [item, acc] of items) {
    const delivered = deliveredOf(item, acc)
    if (delivered) deliveredCosts.push(acc.cost)
    if (delivered && acc.unpriced) deliveredUnpriced = true
    const first = facts.get(item)?.first_from
    const firstMs = first ? Date.parse(first) : Number.NaN
    if (firstMs >= Date.parse(window.startIso) && firstMs < Date.parse(window.endIso)) {
      started++
      if (delivered) startedDelivered++
      else {
        startedNotDeliveredUsd += acc.cost
        if (acc.unpriced) startedUnpriced = true
      }
    }
  }

  const rank = new Map(input.activityOrder.map((a, i) => [a, i]))
  const sortedItems = [...items.entries()].sort((a, b) => b[1].cost - a[1].cost || a[0].localeCompare(b[0], 'en'))
  const shown = sortedItems.slice(0, WORK_ITEM_LIST_CAP)
  const hidden = sortedItems.slice(WORK_ITEM_LIST_CAP)
  const rowOf = ([item, acc]: [string, ItemAcc]): WorkItemRow => {
    const share = acc.unpriced ? null : shareOf(acc.rework, acc.cost)
    return {
      work_item: item,
      cost_usd: amountOf(acc.cost, acc.unpriced),
      rework_usd: amountOf(acc.rework, acc.unpriced),
      rework_share: share,
      rework_warn: isReworkWarn(share),
      delivered: deliveredOf(item, acc),
      inferred_usd: amountOf(acc.inferred, acc.unpriced),
      ...flag(acc.unpriced),
      by_activity: [...acc.byActivity.entries()]
        .sort((a, b) => (rank.get(a[0]) ?? 1e6) - (rank.get(b[0]) ?? 1e6) || b[1] - a[1])
        .map(([activity, cost]) => ({ activity, cost_usd: amountOf(cost, acc.unpriced) })),
    }
  }

  const unpriced = [...items.values()].some((a) => a.unpriced)
  const reworkShare = unpriced ? null : shareOf(rework, total)
  // why(invariant): an item with usage that has no price cost an unknown amount more, so the middle of the costs is not known.
  const median = deliveredUnpriced ? null : medianOf(deliveredCosts)
  const activities = [...input.activityOrder]
  for (const acc of items.values()) for (const a of acc.byActivity.keys()) if (!activities.includes(a)) activities.push(a)

  const useCaseRows: UseCaseRow[] = [...useCases.values()]
    .sort((a, b) => b.cost - a.cost || a.activity.localeCompare(b.activity, 'en') || a.use_case.localeCompare(b.use_case, 'en'))
    .map((u) => {
      const frontier = u.unpriced ? null : shareOf(u.tiers.get('frontier') ?? 0, u.cost)
      return {
        activity: u.activity,
        use_case: u.use_case,
        cost_usd: amountOf(u.cost, u.unpriced),
        work_items: u.items.size,
        tiers: MODEL_TIERS.filter((t) => (u.tiers.get(t) ?? 0) > 0).map((t) => ({ tier: t, cost_usd: amountOf(u.tiers.get(t)!, u.unpriced) })),
        ...flag(u.unpriced),
        frontier_share: frontier,
        mostly_frontier: frontier !== null && frontier > FRONTIER_MOST_SHARE,
      }
    })

  return {
    has_work_items: true,
    window: { from: window.from, to: window.to },
    project_total_usd: amountOf(input.projectTotalUsd, input.projectUnpriced || unpriced),
    work_item_total_usd: amountOf(total, unpriced),
    not_tied_usd: amountOf(Math.max(0, input.projectTotalUsd - total), input.projectUnpriced),
    ...flag(input.projectUnpriced || unpriced),
    ...(hidden.some(([, acc]) => acc.unpriced) ? { hidden_unpriced: true as const } : {}),
    tiles: {
      delivered_items: deliveredCosts.length,
      median_cost_per_delivered_usd: median === null ? null : cents(median),
      rework_share: reworkShare,
      rework_warn: isReworkWarn(reworkShare),
      started_items: started,
      started_delivered: startedDelivered,
      completion_rate: shareOf(startedDelivered, started),
      started_not_delivered_usd: amountOf(startedNotDeliveredUsd, startedUnpriced),
      claude_usd: amountOf(vendor.claude, unpriced),
      copilot_usd: amountOf(vendor.copilot, unpriced),
      openai_usd: amountOf(vendor.openai, unpriced),
      other_usd: amountOf(vendor.other, unpriced),
      ...flag(unpriced),
      ...(startedUnpriced ? { started_unpriced: true as const } : {}),
    },
    activities,
    items: shown.map(rowOf),
    items_total: sortedItems.length,
    items_hidden: hidden.length,
    hidden_usd: amountOf(hidden.reduce((a, [, acc]) => a + acc.cost, 0), hidden.some(([, acc]) => acc.unpriced)),
    inferred_share: unpriced ? null : shareOf(inferred, total),
    use_cases: useCaseRows,
  }
}

export interface BuildClassifiedOnlyInput {
  window: { from: string; to: string }
  projectTotalUsd: number
  byActivity: readonly { activity: string | null; costUsd: number; unpriced?: boolean }[]
}

// why(invariant): a team whose branches carry no issue number still sees its split by activity; the section is one row, "Not tied to a work item", and only when at least one activity was classified, so a project with no classified spend renders nothing.
export function buildClassifiedOnlyReport(input: BuildClassifiedOnlyInput): WorkItemsReport | null {
  const classified = input.byActivity.filter((a) => a.activity !== null && (a.costUsd > 0 || a.unpriced))
  if (classified.length === 0) return null
  const ordered = [...input.byActivity].filter((a) => a.costUsd > 0 || a.unpriced)
  const unpriced = input.byActivity.some((a) => a.unpriced)
  return {
    has_work_items: true,
    classified_only: true,
    window: input.window,
    project_total_usd: amountOf(input.projectTotalUsd, unpriced),
    work_item_total_usd: cents(0),
    not_tied_usd: amountOf(Math.max(0, input.projectTotalUsd), unpriced),
    ...flag(unpriced),
    tiles: {
      delivered_items: 0,
      median_cost_per_delivered_usd: null,
      rework_share: null,
      rework_warn: false,
      started_items: 0,
      started_delivered: 0,
      completion_rate: null,
      started_not_delivered_usd: cents(0),
      claude_usd: cents(0),
      copilot_usd: cents(0),
      openai_usd: cents(0),
      other_usd: cents(0),
    },
    activities: ordered.map((a) => a.activity ?? 'untagged'),
    items: [],
    items_total: 0,
    items_hidden: 0,
    hidden_usd: cents(0),
    inferred_share: null,
    use_cases: [],
    not_tied_by_activity: ordered.map((a) => ({ activity: a.activity ?? 'untagged', cost_usd: amountOf(a.costUsd, a.unpriced) })),
  }
}

export function weeklyTrend(
  days: readonly { day: string; cost_usd: number }[],
  settledThrough: string,
  window: { from: string; to: string },
): WorkItemWeek[] {
  const lastDay = window.to < settledThrough ? window.to : settledThrough
  const settled = days.filter((d) => d.day <= lastDay && d.day >= window.from)
  if (settled.length === 0) return []
  const byWeek = new Map<string, number>()
  for (const d of settled) {
    const w = utcWeekStart(d.day)
    byWeek.set(w, (byWeek.get(w) ?? 0) + d.cost_usd)
  }
  const first = [...byWeek.keys()].sort()[0]!
  const last = utcWeekStart(lastDay)
  const out: WorkItemWeek[] = []
  for (let w = first; w <= last; w = shiftUtcDay(w, 7)) {
    out.push({ week: w, cost_usd: cents(byWeek.get(w) ?? 0), partial: shiftUtcDay(w, 6) > settledThrough })
  }
  return out
}
