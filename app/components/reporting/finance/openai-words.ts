import type { FinanceOpenAiLine, FinanceOpenAiNoBill, FinanceOpenAiRead } from '#shared/reports/finance-openai'
import { fmtUsd, fmtUtcDay, fmtUtcDayLong } from '../../../composables/useFormat'
import type { FinanceBillCheck, FinanceOpenAiBill } from '../finance-report-types'
import { chargeText, OPENAI_CREDITS_NOTE, OPENAI_PARTLY_PRICED } from '../charge-text'

const DAYS_NAMED = 10

const longMonth = (month: string): string => fmtUtcDayLong(`${month}-01`).split(' ')[1]!

// why(invariant): null is a charge of unknown size, so it counts as charged.
export const openaiCharged = (check: FinanceBillCheck): boolean => check.openai !== undefined && check.openai.chargedUsd !== 0

// why(invariant): days are UTC buckets; the month is said once for each run of days in it: "12, 13 and 19 Oct".
export function dayList(days: readonly string[]): string {
  const named = days.slice(0, DAYS_NAMED)
  const parts = named.map((d, i) => (named[i + 1]?.slice(0, 7) === d.slice(0, 7) ? String(Number(d.slice(8, 10))) : fmtUtcDay(d)))
  const more = days.length - named.length
  if (more > 0) return `${parts.join(', ')} and ${more} more`
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

export function readLine(bill: FinanceOpenAiBill): string {
  return bill.readUsd === null
    ? `OpenAI: Unknown.${bill.unreadDays ? '' : ' A bill was read, but it has no prices yet.'}`
    : `OpenAI: ${chargeText(bill.readUsd, !bill.readComplete)} read, not compared with an invoice.`
}

function chargedWhen(panel: FinanceOpenAiRead): string {
  if (panel.chargedFrom === null) return 'Not charged to anyone. An Admin can turn charging on.'
  const from = fmtUtcDayLong(panel.chargedFrom)
  return panel.chargedLater ? `Not charged in this period: charging starts on ${from}.` : `Charged from ${from}.`
}

// why(invariant): said only while something is charged, because "not charged to anyone" says it otherwise.
export function notChargedLine(bill: FinanceOpenAiBill): string | null {
  if (bill.chargedUsd === 0 || bill.readUsd === null) return null
  const exact = bill.readComplete && bill.chargedComplete && bill.chargedUsd !== null
  if (!exact) return bill.chargedUsd !== null && bill.readUsd - bill.chargedUsd < 0.005 ? null : 'Part of what was read is not charged.'
  const usd = bill.readUsd - bill.chargedUsd!
  return Math.abs(usd) < 0.005 ? null : `${fmtUsd(usd)} of what was read is not charged.`
}

export function unreadLine(bill: FinanceOpenAiBill): string | null {
  const days = bill.unreadDays ?? []
  if (days.length === 0) return null
  return `OpenAI's bill was not read in full for ${days.length} ${days.length === 1 ? 'day' : 'days'} (${dayList(days)}). What is missing is unknown, not $0.`
}

export function statusLine(panel: FinanceOpenAiRead, charged: boolean): string {
  return [
    chargedWhen(panel),
    ...(charged && panel.provisionalUntil ? [`Provisional until the end of ${longMonth(panel.provisionalUntil)}.`] : []),
    ...(charged ? [`Chargeable with OpenAI: ${chargeText(panel.chargeableUsd, !panel.chargeableComplete)}.`] : []),
  ].join(' ')
}

export function unknownLine(panel: FinanceOpenAiRead, bill: FinanceOpenAiBill): string | null {
  const days = panel.unknownDays
  if (days.length === 0) return bill.readComplete || bill.unreadDays ? null : OPENAI_PARTLY_PRICED
  const one = days.length === 1
  const again = panel.provisionalUntil ? ` ${one ? 'It is' : 'They are'} read again until the end of the next month.` : ''
  return `OpenAI gave no cost for ${days.length} ${one ? 'day' : 'days'} (${dayList(days)}). ${one ? 'That day is' : 'Those days are'} unknown, not $0.${again}`
}

// why(invariant): the unmatched part can go down as well as up when a person's total is unknown, so it is then marked incomplete, never "at least".
export function unmatchedAmount(line: FinanceOpenAiLine): string {
  if (line.usd === null) return 'an unknown amount'
  return chargeText(line.usd, line.mayFall ? 'may-fall' : !line.complete)
}

export function unmatchedLine(line: FinanceOpenAiLine | null): string {
  const seats = "Seat fees aren't included."
  if (!line) return seats
  const amount = unmatchedAmount(line)
  return `${amount.charAt(0).toUpperCase()}${amount.slice(1)} of it is not matched to a person, so it is in the "No Business Unit" row. ${seats}`
}

export function noBillLines(panel: FinanceOpenAiNoBill): string[] {
  const usage = panel.codexUnpriced
    ? `Codex usage estimate: ${chargeText(panel.codexUsd, true)}.`
    : `Codex usage is estimated at ${chargeText(panel.codexUsd)}.`
  if (panel.plan === 'credits') return ['OpenAI: credits plan, not charged.', OPENAI_CREDITS_NOTE]
  const bill = panel.plan === 'dollars' ? 'OpenAI: Unknown. No bill was read for this period.' : 'OpenAI: Unknown. No bill connected.'
  return [
    panel.readEmpty ? 'OpenAI: $0.00. The bill was read and has no cost for this period.' : bill,
    `${usage} It isn't a bill, so it isn't in the total.`,
  ]
}
