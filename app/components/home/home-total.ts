import { copilotMayBeMissing, figuresIncomplete } from '#shared/usage/needs-you'
import { fmtUsd } from '../../composables/useFormat'
import type { HomeUsage } from './types'

export interface HomeTotal {
  usd: number
  unpriced: boolean
  late: boolean
  // why(invariant): a total that rounds to nothing is never stated as an amount while some of it is unknown.
  text: string | null
}

// why(invariant): the person's month is their projects plus what is on none; every part of Home that says how much they used takes it from here.
export function homeTotal(u: HomeUsage | null | undefined, toolsUnsure: boolean): HomeTotal {
  const usd = Number(u?.total_cost_usd ?? 0) + Number(u?.unallocated?.total_cost_usd ?? 0)
  const unpriced = figuresIncomplete(u)
  const late = !!u?.attribution_stall || !!u?.late_feeds?.length
  const atLeast = unpriced || late || toolsUnsure || copilotMayBeMissing(u)
  const amount = fmtUsd(atLeast ? (u?.total_floor_usd ?? usd) : usd)
  return { usd, unpriced, late, text: atLeast && amount === fmtUsd(0) ? null : `${atLeast ? 'at least ' : ''}${amount}` }
}
