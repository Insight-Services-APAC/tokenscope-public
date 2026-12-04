import { monthLabel } from './window-labels'

export interface BandWindow {
  month: string
  range?: { from: string; to: string } | null
}

export function periodBandWindow(meta: BandWindow): string {
  return meta.range ? `${meta.range.from} → ${meta.range.to}` : monthLabel(meta.month)
}

export function periodBandBasis(
  meta: BandWindow,
  opts: { scopeLabel: string | null; lane: 'usage' | 'chargeback'; inProgress: boolean },
): string {
  const lane = opts.lane === 'chargeback' ? 'chargeback · billed' : 'attributed usage'
  const span = meta.range ? 'the selected range' : opts.inProgress ? 'month to date' : 'full month'
  return [lane, opts.scopeLabel, span].filter(Boolean).join(' · ')
}

export function rollingBandNote(meta: BandWindow, sameWindow: boolean): string | null {
  if (sameWindow || meta.range) return 'same window as the band above'
  const label = monthLabel(meta.month)
  const bare = label.split(' ')[0]
  return bare && bare !== meta.month ? `does not sum into ${bare}` : null
}
