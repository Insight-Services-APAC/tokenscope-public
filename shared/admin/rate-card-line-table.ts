import { modelDisplay } from '../format/model-display'
import type { RateCardRefresh } from './rate-refresh'

export interface RateCardLine {
  unit: string
  unit_qty: string
  unit_cost_usd: string
  model: string | null
  hand_set_at?: string | null
}

export interface RateCardLinesResponse {
  rate_card_id: string
  lines: RateCardLine[]
  refresh?: RateCardRefresh
}

export interface RateLineCell {
  price: string
  per: string | null
}

export interface RateLineRow {
  key: string
  label: string
  modelId: string | null
  cells: (RateLineCell | null)[]
}

export interface RateLineTable {
  units: { key: string; label: string }[]
  rows: RateLineRow[]
  per: string | null
}

export const ANY_OTHER_MODEL = 'Fallback for other models and units'

const TOKEN_UNITS: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'input', label: 'Input' },
  { key: 'output', label: 'Output' },
  { key: 'cache-read', label: 'Cache read' },
  { key: 'cache-write', label: 'Cache write' },
]

export function rateUnitLabel(unit: string): string {
  return TOKEN_UNITS.find((u) => u.key === unit)?.label ?? unit
}

const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/

function groupThousands(whole: string): string {
  return whole.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function rateLinePrice(cost: string): string {
  const m = DECIMAL_RE.exec(cost.trim())
  if (!m) return `$${cost}`
  const frac = (m[2] ?? '').replace(/0+$/, '').padEnd(2, '0')
  return `$${groupThousands(m[1]!)}.${frac}`
}

export function rateLineQty(qty: string): string {
  const m = DECIMAL_RE.exec(qty.trim())
  if (!m) return qty
  const frac = (m[2] ?? '').replace(/0+$/, '')
  if (frac) return `${groupThousands(m[1]!)}.${frac}`
  const n = Number(m[1])
  if (n >= 1_000_000 && n % 1_000_000 === 0) return `${n / 1_000_000}M`
  if (n >= 1_000 && n % 1_000 === 0) return `${n / 1_000}K`
  return groupThousands(m[1]!)
}

function sameQty(a: string, b: string): boolean {
  return rateLineQty(a) === rateLineQty(b)
}

export function rateLineTable(lines: readonly RateCardLine[]): RateLineTable {
  const known = TOKEN_UNITS.filter((u) => lines.some((l) => l.unit === u.key))
  const extra = [...new Set(lines.map((l) => l.unit))]
    .filter((u) => !TOKEN_UNITS.some((t) => t.key === u))
    .sort()
    .map((u) => ({ key: u, label: u }))
  const units = [...known, ...extra]

  const firstQty = lines[0]?.unit_qty
  const uniformQty = firstQty !== undefined && lines.every((l) => sameQty(l.unit_qty, firstQty))
  const tokensOnly = extra.length === 0
  const qtyWords = uniformQty ? rateLineQty(firstQty) : null
  const noun = (tokensOnly ? 'token' : 'unit') + (qtyWords === '1' ? '' : 's')
  const per = qtyWords === null ? null : `${qtyWords} ${noun}`

  const handSet = new Set(lines.filter((l) => l.hand_set_at).map((l) => l.model))
  const models = [...new Set(lines.map((l) => l.model))].sort((a, b) => {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    if (handSet.has(a) !== handSet.has(b)) return handSet.has(a) ? -1 : 1
    return a < b ? -1 : 1
  })

  const rows = models.map((model): RateLineRow => {
    const label = model === null ? ANY_OTHER_MODEL : modelDisplay(model).label
    return {
      key: model ?? '',
      label,
      modelId: model !== null && label !== model ? model : null,
      cells: units.map((u) => {
        const line = lines.find((l) => l.model === model && l.unit === u.key)
        if (!line) return null
        return { price: rateLinePrice(line.unit_cost_usd), per: uniformQty ? null : rateLineQty(line.unit_qty) }
      }),
    }
  })

  return { units, rows, per }
}
