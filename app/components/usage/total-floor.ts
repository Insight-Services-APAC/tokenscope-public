import { copilotMayBeMissing, figuresIncomplete } from '#shared/usage/needs-you'
import type { LateFeed } from '#shared/usage/late-feeds'
import type { ConsumptionResp } from './types'

// why(invariant): with part of the total unpriced or still to arrive, every share of it is unknown, so the page states amounts and no shares; a late feed holds back its last day and every later one, so only a window that ended before it keeps its firm amount; a GitHub organisation that is not connected is missing from every window.
export function totalFloor(u: ConsumptionResp): { unpriced: boolean; late: boolean; floor: boolean; current: boolean; lateFeeds: LateFeed[] } {
  const shown = u.hero_tiles?.window
  const current = shown?.spark_partial === true
  const reaches = (since: string) => current || (shown !== undefined && shown.to >= since.slice(0, 10))
  // why(invariant): the page's month-to-date blocks describe this month only, so they say nothing about a window that ended before today.
  const unpriced = figuresIncomplete(shown?.spark_partial !== false ? u : { where_it_went: u.where_it_went }) || (u.by_tool?.tools ?? []).some((t) => t.at_least_usd !== undefined)
  const lateFeeds = (u.late_feeds ?? []).filter((f) => reaches(f.since))
  const stall = u.attribution_stall
  const late = lateFeeds.length > 0 || (!!stall && ('since' in stall ? reaches(stall.since) : current))
  return { unpriced, late, floor: unpriced || late || copilotMayBeMissing(u), current, lateFeeds }
}
