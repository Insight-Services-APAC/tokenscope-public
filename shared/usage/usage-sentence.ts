import type { AllowanceAsk } from './allowance-ask'
import type { SpendLens } from './lens'

export interface SentenceInput {
  lens: SpendLens
  totalUsd: number
  totalText: string
  top: { name: string; usd: number; text: string } | null
  noProjectUsd: number
  noProjectText: string
  // why(invariant): usage on a project that has no price has no amount to name, but it still means not everything is on none.
  unpricedOnProject?: boolean
  // why(invariant): set when the total is only a floor. No part of it can then be called most, the largest or a share.
  floor?: { period: string; current: boolean; nothingPriced: boolean; nothingRecorded: boolean }
}

export const noPriceYet = (period: string) => `Your usage ${period} has no price yet.`
export const noneRecordedYet = (period: string) => `No usage recorded yet ${period}.`

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export function usageSentence(i: SentenceInput): string {
  if (i.floor?.nothingPriced) return noPriceYet(i.floor.period)
  if (i.floor?.nothingRecorded) return noneRecordedYet(i.floor.period)
  if (i.floor && i.lens === 'chargeback' && !(i.totalUsd > 0)) return `What is chargeable ${i.floor.period} isn't fully known yet.`
  if (i.lens === 'chargeback') return `${capital(i.totalText)} of your usage is chargeable.`
  const rest = i.noProjectUsd > 0 ? ` ${capital(i.noProjectText)} isn't on a project.` : ''
  if (i.floor) {
    const lead = i.floor.current ? `You've used ${i.totalText} so far ${i.floor.period}.` : `You used ${i.totalText} ${i.floor.period}.`
    if (i.top) return `${lead} ${capital(i.top.text)} of it went on ${i.top.name}.${rest}`
    return i.unpricedOnProject || !(i.noProjectUsd > 0) ? `${lead}${rest}` : `${lead} None of it is on a project.`
  }
  if (!(i.totalUsd > 0) && !i.top && !(i.noProjectUsd > 0)) return `You used ${i.totalText} in this window.`
  if (!i.top) return `You used ${i.totalText}. None of it is on a project.`
  const most = i.top.usd > i.totalUsd / 2
  // why(invariant): a project smaller than what is on no project is not the largest part of anything.
  const lead = most
    ? `Most of your ${i.totalText} went on ${i.top.name}.`
    : i.noProjectUsd > i.top.usd
      ? `Of your ${i.totalText}, ${i.top.text} went on ${i.top.name}.`
      : `Of your ${i.totalText}, the largest part, ${i.top.text}, went on ${i.top.name}.`
  return `${lead}${rest}`
}

export const OVER_ALLOWANCE_NOTHING_TO_DO = "Over the allowance. There's nothing you need to do."

// why(invariant): `asked` is also false with no allowance, so over is said only when there is one and the server offers no step.
export function overAllowanceNothingToDo(ask: AllowanceAsk | null | undefined): boolean {
  if (!ask || ask.asked || ask.steps.length > 0) return false
  const cents = (usd: string) => Math.round(Number(usd) * 100)
  return cents(ask.allowance_usd) > 0 && cents(ask.open_usd) > cents(ask.allowance_usd)
}
