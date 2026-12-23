import { monthShort } from '#shared/format/month-words'
import { rateLinePrice, rateUnitLabel, type RateCardLine } from '#shared/admin/rate-card-line-table'
import {
  RATE_REFRESH_FAILURE_WORDS,
  type RateRefreshHeldReason,
  type RateRefreshListPrices,
  type RateRefreshStatus,
} from '#shared/admin/rate-refresh'

const OPEN_END_FROM_YEAR = 2099

export function rateCardScopeLabel(scopeKey: string): string {
  const tool = scopeKey.includes(':') ? scopeKey.slice(scopeKey.indexOf(':') + 1) : scopeKey
  const words = tool.split(/[-_]/).filter(Boolean)
  return words.length === 0 ? scopeKey : words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ')
}

export function rateCardDay(iso: string | null): string {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null
  if (!m) return 'no date'
  const month = monthShort(Number(m[2]))
  return month ? `${Number(m[3])} ${month} ${m[1]}` : 'no date'
}

function isOpenEnd(iso: string | null): boolean {
  if (!iso) return true
  const m = /^(\d{4})-/.exec(iso)
  return !!m && Number(m[1]) >= OPEN_END_FROM_YEAR
}

export function rateCardPeriod(from: string | null, to: string | null): string {
  const start = from ? rateCardDay(from) : null
  if (isOpenEnd(to)) return start ? `From ${start}, no end date` : 'No start or end date'
  return start ? `${start} to ${rateCardDay(to)}` : `Until ${rateCardDay(to)}`
}

const BASIS_WORDS: Record<string, string> = {
  list: 'List price',
  negotiated: 'Negotiated price',
  'invoice-derived': 'From invoices',
}

export function rateCardBasis(basis: string): string {
  return BASIS_WORDS[basis] ?? basis
}

export function rateCardStatus(status: string): string {
  return status.charAt(0).toUpperCase() + status.slice(1)
}

export function rateRefreshWords(s: RateRefreshStatus): { text: string; failed: boolean } {
  switch (s.kind) {
    case 'off':
      return { text: 'Refresh is off', failed: false }
    case 'never':
      return { text: 'Prices have not been refreshed yet', failed: false }
    case 'refreshed':
      return { text: `Prices last refreshed ${rateCardDay(s.at)} ${s.at.slice(11, 16)} UTC`, failed: false }
    case 'failed':
      return {
        text: `Last refresh failed ${rateCardDay(s.at)}: ${RATE_REFRESH_FAILURE_WORDS[s.reason]}. Using the ${s.refreshed_before ? 'last good prices' : 'prices already on the card'}`,
        failed: true,
      }
    case 'stale':
      return { text: `Prices not refreshed since ${rateCardDay(s.since)}${s.reason ? `: ${RATE_REFRESH_FAILURE_WORDS[s.reason]}` : ''}`, failed: true }
  }
}

export function heldCountWords(n: number): string {
  return n === 1 ? '1 price needs a look' : `${n} prices need a look`
}

// why(invariant): a zero or negative proposal is shown as the file gave it, sign kept, so an Admin sees what they would accept.
export function heldPrice(cost: string): string {
  return cost.startsWith('-') ? `-${rateLinePrice(cost.slice(1))}` : rateLinePrice(cost)
}

export function heldReason(reason: RateRefreshHeldReason): string {
  return reason === 'moved' ? 'More than doubled or halved' : 'Zero or less'
}

// why(invariant): only prices per 1M tokens are compared with the list; a line in another quantity, or a model the list does not name, gets no note.
export function handSetNote(model: string, lines: readonly RateCardLine[], list: RateRefreshListPrices | null): string | null {
  const differ = (list?.prices ?? []).flatMap((p) => {
    const line = p.model === model ? lines.find((l) => l.model === model && l.unit === p.unit) : undefined
    return line?.hand_set_at && line.unit_qty === '1000000' && Number(line.unit_cost_usd) !== Number(p.cost)
      ? [{ unit: rateUnitLabel(p.unit).toLowerCase(), ours: line.unit_cost_usd, list: p.cost, day: line.hand_set_at }]
      : []
  })
  if (!list || differ.length === 0) return null
  const prices = (of: 'ours' | 'list') => differ.map((d) => `${d.unit} ${heldPrice(d[of])}`).join(', ')
  const setOn = differ.map((d) => d.day).sort().at(-1)!
  const when = list.current ? 'now' : `as of ${rateCardDay(list.as_of)}`
  return `Rates differ from the list price: ${prices('ours')} (set by hand ${rateCardDay(setOn)}). List price ${when}: ${prices('list')}`
}
