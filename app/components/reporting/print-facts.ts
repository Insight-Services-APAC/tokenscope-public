import { inject, onBeforeUnmount, provide, shallowRef, watchEffect, type InjectionKey, type Ref } from 'vue'
import { settlingPill } from '#shared/reports/settling-words'
import { monthShort } from '#shared/format/month-words'
import { vendorLabel, type SettlingState } from '#shared/reports/types'

export type PrintLens = 'usage' | 'chargeback'

export interface ReportPrintFacts {
  scope: string
  from: string
  to: string
  lens: PrintLens
  settling: { vendor?: string; state: SettlingState }[]
}

const KEY: InjectionKey<Ref<ReportPrintFacts | null>> = Symbol('report-print-facts')

export function providePrintFacts(): Ref<ReportPrintFacts | null> {
  const facts = shallowRef<ReportPrintFacts | null>(null)
  provide(KEY, facts)
  return facts
}

export function publishPrintFacts(get: () => ReportPrintFacts | null): void {
  const target = inject(KEY, null)
  if (!target) return
  let mine: ReportPrintFacts | null = null
  watchEffect(() => {
    mine = get()
    target.value = mine
  })
  onBeforeUnmount(() => {
    if (target.value === mine) target.value = null
  })
}

export function windowFromMeta(meta: { month: string; range?: { from: string; to: string } }): { from: string; to: string } {
  if (meta.range) return { from: meta.range.from, to: meta.range.to }
  const [y, m] = meta.month.split('-').map(Number) as [number, number]
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const last = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 31
  return { from: `${meta.month}-01`, to: `${meta.month}-${String(last).padStart(2, '0')}` }
}

export function billMonthsWindow(meta: { month: string; range?: { from: string; to: string } }): { from: string; to: string } {
  if (!meta.range) return windowFromMeta(meta)
  return {
    from: windowFromMeta({ month: meta.range.from.slice(0, 7) }).from,
    to: windowFromMeta({ month: meta.range.to.slice(0, 7) }).to,
  }
}


export function printPeriod(from: string, to: string): string {
  const parse = (d: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d)
    return m ? { y: m[1]!, mo: monthShort(Number(m[2])) ?? m[2]!, d: String(Number(m[3])) } : null
  }
  const a = parse(from)
  const b = parse(to)
  if (!a || !b) return `${from} to ${to} (UTC)`
  const end = `${b.d} ${b.mo} ${b.y}`
  if (from === to) return `${end} (UTC)`
  if (a.y !== b.y) return `${a.d} ${a.mo} ${a.y} to ${end} (UTC)`
  if (a.mo !== b.mo) return `${a.d} ${a.mo} to ${end} (UTC)`
  return `${a.d} to ${end} (UTC)`
}

export const LENS_WORD: Record<PrintLens, string> = { usage: 'Usage', chargeback: 'Chargeback' }

export function settlingLine(settling: ReportPrintFacts['settling']): string {
  return settling
    .map((s) => (s.vendor ? `${vendorLabel(s.vendor)}: ${settlingPill(s.state)}` : settlingPill(s.state)))
    .join(' · ')
}
