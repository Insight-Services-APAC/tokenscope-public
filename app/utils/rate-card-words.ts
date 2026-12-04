import { monthShort } from '#shared/format/month-words'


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
