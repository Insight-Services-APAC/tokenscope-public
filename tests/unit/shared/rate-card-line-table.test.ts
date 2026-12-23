import { describe, it, expect } from 'vitest'
import {
  ANY_OTHER_MODEL,
  rateLinePrice,
  rateLineQty,
  rateLineTable,
  type RateCardLine,
} from '../../../shared/admin/rate-card-line-table'

const M = '1000000'
const line = (model: string | null, unit: string, cost: string, qty = M): RateCardLine => ({
  model,
  unit,
  unit_qty: qty,
  unit_cost_usd: cost,
})

describe('rateLinePrice', () => {
  it('shows the stored price with trailing zeros trimmed to two decimals at least', () => {
    expect(rateLinePrice('4.00000000')).toBe('$4.00')
    expect(rateLinePrice('20.00000000')).toBe('$20.00')
    expect(rateLinePrice('0.20000000')).toBe('$0.20')
    expect(rateLinePrice('0.12500000')).toBe('$0.125')
    expect(rateLinePrice('0.01000000')).toBe('$0.01')
    expect(rateLinePrice('0.00012345')).toBe('$0.00012345')
    expect(rateLinePrice('3')).toBe('$3.00')
  })

  it('groups thousands and leaves a value it cannot read as it is', () => {
    expect(rateLinePrice('123456.50000000')).toBe('$123,456.50')
    expect(rateLinePrice('abc')).toBe('$abc')
  })
})

describe('rateLineQty', () => {
  it('says a round million or thousand short, and anything else in full', () => {
    expect(rateLineQty('1000000')).toBe('1M')
    expect(rateLineQty('1000000.000000')).toBe('1M')
    expect(rateLineQty('2000')).toBe('2K')
    expect(rateLineQty('1')).toBe('1')
    expect(rateLineQty('1500')).toBe('1,500')
    expect(rateLineQty('0.5')).toBe('0.5')
  })
})

describe('rateLineTable', () => {
  const card = [
    line(null, 'output', '15.00000000'),
    line('claude-opus-5-5', 'cache-write', '5.00000000'),
    line('claude-haiku-5-5', 'input', '0.10000000'),
    line('claude-opus-5-5', 'input', '4.00000000'),
    line('claude-opus-5-5', 'output', '20.00000000'),
    line(null, 'input', '3.00000000'),
    line('claude-opus-5-5', 'cache-read', '0.20000000'),
    line('claude-haiku-5-5', 'cache-write', '0.12500000'),
  ]

  it('puts models with a hand-set price first, one such price being enough, and the model-less lines last even when set by hand', () => {
    const auto = card.map((l) => ({ ...l, hand_set_at: l.model === null ? '2026-01-01' : null }))
    expect(rateLineTable(auto).rows.map((r) => r.key)).toEqual(['claude-haiku-5-5', 'claude-opus-5-5', ''])
    const set = auto.map((l) => (l.model === 'claude-opus-5-5' && l.unit === 'output' ? { ...l, hand_set_at: '2026-12-03' } : l))
    expect(rateLineTable(set).rows.map((r) => r.key)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5', ''])
  })

  it('puts the four token units in order as columns, per 1M tokens', () => {
    const t = rateLineTable(card)
    expect(t.units.map((u) => u.label)).toEqual(['Input', 'Output', 'Cache read', 'Cache write'])
    expect(t.per).toBe('1M tokens')
  })

  it('has one row per model, by model id, with the model-less fallback lines last', () => {
    const t = rateLineTable(card)
    expect(t.rows.map((r) => r.label)).toEqual(['Haiku 5.5', 'Opus 5.5', ANY_OTHER_MODEL])
    expect(t.rows.map((r) => r.modelId)).toEqual(['claude-haiku-5-5', 'claude-opus-5-5', null])
  })

  it('prices each cell from its own line and leaves a unit with no line empty', () => {
    const t = rateLineTable(card)
    const opus = t.rows.find((r) => r.modelId === 'claude-opus-5-5')!
    expect(opus.cells.map((c) => c?.price)).toEqual(['$4.00', '$20.00', '$0.20', '$5.00'])
    expect(opus.cells.every((c) => c?.per === null)).toBe(true)
    const haiku = t.rows.find((r) => r.modelId === 'claude-haiku-5-5')!
    expect(haiku.cells.map((c) => c?.price ?? null)).toEqual(['$0.10', null, null, '$0.125'])
    const other = t.rows.at(-1)!
    expect(other.cells.map((c) => c?.price ?? null)).toEqual(['$3.00', '$15.00', null, null])
  })

  it('reads all 40 lines of the default Claude Code card as 10 rows of 4', () => {
    const models = [null, 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5',
      'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']
    const lines = models.flatMap((m) => ['input', 'output', 'cache-read', 'cache-write'].map((u) => line(m, u, '1.00000000')))
    const t = rateLineTable(lines)
    expect(lines).toHaveLength(40)
    expect(t.rows).toHaveLength(10)
    expect(t.rows[0]!.label).toBe('Fable 5.2')
    expect(t.rows.at(-1)!.label).toBe(ANY_OTHER_MODEL)
    expect(t.rows.every((r) => r.cells.every((c) => c !== null))).toBe(true)
  })

  it('names a model it does not recognise by its id once, and adds units it does not know after the four', () => {
    const t = rateLineTable([line('acme-model', 'request', '0.04000000', '1'), line('acme-model', 'input', '1.00000000', '1')])
    expect(t.units.map((u) => u.label)).toEqual(['Input', 'request'])
    expect(t.rows[0]).toMatchObject({ label: 'acme-model', modelId: null })
    expect(t.per).toBe('1 unit')
  })

  it('shows the quantity in each cell when the lines do not share one', () => {
    const t = rateLineTable([line(null, 'input', '3.00000000'), line(null, 'output', '0.01500000', '1000')])
    expect(t.per).toBeNull()
    expect(t.rows[0]!.cells).toEqual([
      { price: '$3.00', per: '1M' },
      { price: '$0.015', per: '1K' },
    ])
  })

  it('is empty for a card with no lines', () => {
    expect(rateLineTable([])).toEqual({ units: [], rows: [], per: null })
  })
})
