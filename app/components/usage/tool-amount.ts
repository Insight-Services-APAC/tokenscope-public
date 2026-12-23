import { formatCredits } from '../m365/types'
import { fmtProviderDayAmount, fmtUsd } from '../../composables/useFormat'
import { codexLowerBoundUsd } from '#shared/usage/openai-surface'
import type { ByToolAmount, ByToolDay } from '#shared/usage/by-tool'

// why(invariant): how many amounts of under a cent a sum of $0.00 holds; together they are under that many cents, which can be more than one.
type SummedAmount = ByToolAmount & { under_cents?: number }

// why(invariant): usage with no price never reads as $0.00: it is a floor, else its credits, else unknown.
export function toolAmount(a: SummedAmount): string {
  const under = a.under_cents ?? (a.under_cent ? 1 : 0)
  if (a.at_least_usd === undefined) return under > 0 ? `under ${fmtUsd(under / 100)}` : fmtUsd(a.usd)
  if (Number(a.at_least_usd) > 0) return `at least ${fmtUsd(a.at_least_usd)}`
  return a.unpriced_credits ? formatCredits(a.unpriced_credits) : 'Unknown'
}

// why(invariant): one row of a project's lists, by what the row itself says is missing.
export const rowAmount = (r: { cost_usd: string; lower_bound?: true; under_cent?: true }): string =>
  r.lower_bound ? floorAmount(r.cost_usd, true) : toolAmount({ usd: r.cost_usd, under_cent: r.under_cent })

// why(invariant): an amount the server gave only as a sum, stated beside a flag that some of what it sums has no price.
export const floorAmount = (usd: string | number, atLeast: boolean): string =>
  toolAmount({ usd: String(usd), ...(atLeast ? { at_least_usd: String(usd) } : {}) })

// why(invariant): the to-do list's amounts, a row's or a sum's: with a price missing the dollars are a floor, rounded down, and a floor of nothing has no price yet.
export function worklistAmount(usd: string | number, openaiCredits: string | number | undefined, unpriced: boolean): string {
  if (!unpriced) return fmtProviderDayAmount(usd, openaiCredits)
  const floor = codexLowerBoundUsd(Number(usd))
  return floor > 0 || openaiCredits !== undefined ? `at least ${fmtProviderDayAmount(floor, openaiCredits)}` : 'No price yet'
}

// why(invariant): in whole cents, so a line of earlier days and the days listed above it still add to the tool's amount; one day with no price makes the whole line a floor, rounded down once from the exact amounts.
export function sumAmounts(xs: readonly (ByToolAmount & Pick<ByToolDay, 'exact_usd'>)[]): SummedAmount {
  const unpriced = xs.reduce((n, x) => n + (x.unpriced_credits ?? 0), 0)
  const usd = (xs.reduce((n, x) => n + Math.round(Number(x.usd) * 100), 0) / 100).toFixed(2)
  const floor = codexLowerBoundUsd(xs.reduce((n, x) => n + Number(x.exact_usd ?? x.at_least_usd ?? x.usd), 0))
  const under = xs.filter((x) => x.under_cent).length
  return {
    usd,
    ...(usd === '0.00' && under > 0 ? { under_cents: under } : {}),
    ...(xs.some((x) => x.at_least_usd !== undefined) ? { at_least_usd: floor.toFixed(2) } : {}),
    ...(unpriced > 0 ? { unpriced_credits: unpriced } : {}),
  }
}
