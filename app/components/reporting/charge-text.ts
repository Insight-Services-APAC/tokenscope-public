import { shiftUtcDay } from '#shared/reports/clock'
import type { ChargeGap } from '#shared/usage/charge-gap'
import { codexUsdText } from '../ai-budget/view-state'
import { fmtUsd } from '../../composables/useFormat'

export type Gap = ChargeGap | boolean

// why(invariant): an amount OpenAI gave no price for is Unknown, never $0, and one it priced only in part is "at least", rounded down. One that may also fall is "(incomplete)", because "at least" would be false.
export function chargeText(usd: number | null | undefined, incomplete?: Gap): string {
  if (incomplete === 'may-fall' && usd != null) return `${fmtUsd(usd)} (incomplete)`
  return codexUsdText(usd ?? null, Boolean(incomplete))
}


export const OPENAI_PARTLY_PRICED = 'OpenAI gave no price for some usage, so its amounts are at least what is shown.'

export const OPENAI_MAY_FALL =
  'OpenAI gave no price for some people. An "at least" amount can only go up. An amount marked incomplete is what is left after those people, so it can go up or down.'

// why(invariant): the sentence under a list, from its rows: a list can hold such rows though its total is exact.
export function gapNote(gaps: readonly (Gap | undefined)[]): string | null {
  if (gaps.includes('may-fall')) return OPENAI_MAY_FALL
  return gaps.some(Boolean) ? OPENAI_PARTLY_PRICED : null
}

export const OPENAI_CREDITS_NOTE =
  'On this plan OpenAI reports credits, not dollars. TokenScope shows them as usage and never turns them into a charge.'

export const OPENAI_CAN_CHANGE = "OpenAI amounts can change until the end of the next month, and OpenAI's invoice is final."

export interface ClientCharge {
  usd: number | null
  incomplete: Gap
}

// why(invariant): the sum of amounts of which some may be unknown is a floor, unknown when nothing in it has a price, and may fall when a part of it may. A sum of a whole company can be exact though its parts are not, so its own state comes from the server and never from here.
export function sumCharges(parts: readonly { usd: number | null; incomplete?: Gap }[]): ClientCharge {
  const usd = parts.reduce((a, p) => a + (p.usd ?? 0), 0)
  const mayFall = parts.some((p) => p.incomplete === 'may-fall')
  const incomplete: Gap = mayFall ? 'may-fall' : parts.some((p) => p.usd === null || Boolean(p.incomplete))
  return { usd: incomplete && usd === 0 ? null : usd, incomplete }
}

// why(invariant): the text a chart needs only when the plain figure would mislead.
export const partialText = (usd: number | null, incomplete?: Gap): { text?: string } =>
  usd === null || incomplete ? { text: chargeText(usd, incomplete || true) } : {}

// why(provider): a day of OpenAI's bill is read again until the end of the next month. "Today" is the server's, the day after the last settled one.
export function openaiProvisional(meta: { month: string; range?: { from: string; to: string } | null; settledThrough?: string }): boolean {
  if (!meta.settledThrough) return true
  const lastMonth = (meta.range?.to ?? `${meta.month}-01`).slice(0, 7)
  const reread = shiftUtcDay(`${lastMonth}-01`, 31).slice(0, 7)
  return shiftUtcDay(meta.settledThrough, 1).slice(0, 7) <= reread
}
