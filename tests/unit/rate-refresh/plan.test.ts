// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { decideLine, planCard, type CardLine } from '../../../server/rate-refresh/plan'

const M = 'claude-opus-5-5'
const line = (unit: string, cost: string, auto = true, model: string | null = M): CardLine => ({ model, unit, cost, auto })
const price = (unit: string, cost: string, model = M) => ({ model, unit, cost })

describe('one line: what is there against what the file says', () => {
  const none = null
  const auto = { cost: '4', auto: true }
  const hand = { cost: '4', auto: false }
  it.each([
    ['none', 'any price', none, '4', 'apply'],
    ['none', 'zero', none, '0', 'not-positive'],
    ['none', 'below zero', none, '-1', 'not-positive'],
    ['Auto', 'the same', auto, '4.00', 'same'],
    ['Auto', 'up within the factor', auto, '7.9', 'apply'],
    ['Auto', 'down within the factor', auto, '2.1', 'apply'],
    ['Auto', 'exactly doubled', auto, '8', 'apply'],
    ['Auto', 'exactly halved', auto, '2', 'apply'],
    ['Auto', 'just past double', auto, '8.00000001', 'moved'],
    ['Auto', 'just past half', auto, '1.99999999', 'moved'],
    ['Auto', 'zero', auto, '0', 'not-positive'],
    ['Auto', 'below zero', auto, '-4', 'not-positive'],
    ['Auto at an accepted $0', 'the same', { cost: '0', auto: true }, '0', 'same'],
    ['Auto at an accepted $0', 'any price', { cost: '0', auto: true }, '1', 'moved'],
    ['hand-set', 'the same', hand, '4', 'hand-set'],
    ['hand-set', 'within the factor', hand, '5', 'hand-set'],
    ['hand-set', 'past the factor', hand, '40', 'hand-set'],
    ['hand-set', 'zero', hand, '0', 'hand-set'],
  ] as const)('%s line, %s', (_line, _price, existing, proposed, expected) => {
    expect(decideLine(existing, proposed)).toBe(expected)
  })
})

describe('a whole card', () => {
  it('writes nothing when every price is the same', () => {
    expect(planCard([line('input', '4'), line('output', '20')], [price('input', '4'), price('output', '20')], new Set([M]))).toEqual({
      changes: [],
      held: [],
      dropped: [],
    })
  })

  it('adds every unit of a model with no line, and leaves the model-less line alone', () => {
    const p = planCard([line('input', '3', false, null)], [price('input', '4'), price('output', '20')], null)
    expect(p.changes).toEqual([
      { model: M, unit: 'input', old: null, cost: '4' },
      { model: M, unit: 'output', old: null, cost: '20' },
    ])
    expect(p.dropped).toEqual([])
  })

  it('holds a new model whole when one of its prices is held, so it stays not priced', () => {
    const p = planCard([], [price('input', '4'), price('output', '0')], new Set())
    expect(p.changes).toEqual([])
    expect(p.held).toEqual([{ model: M, unit: 'output', old: null, cost: '0', reason: 'not-positive' }])
  })

  it('changes the lines of a known model that may move and holds the one that may not', () => {
    const p = planCard([line('input', '4'), line('output', '20')], [price('input', '5'), price('output', '100')], new Set([M]))
    expect(p.changes).toEqual([{ model: M, unit: 'input', old: '4', cost: '5' }])
    expect(p.held).toEqual([{ model: M, unit: 'output', old: '20', cost: '100', reason: 'moved' }])
  })

  it('adds a unit a wholly Auto model lacks, never one beside a hand-set line', () => {
    const prices = [price('input', '4'), price('cache-read', '0.2')]
    expect(planCard([line('input', '4')], prices, null).changes).toEqual([{ model: M, unit: 'cache-read', old: null, cost: '0.2' }])
    expect(planCard([line('input', '3.5', false)], prices, null)).toEqual({ changes: [], held: [], dropped: [] })
  })

  it.each([
    ['listed last time', new Set([M]), [M]],
    ['reported before', new Set<string>(), []],
    ['never listed, first run', null, [M]],
  ])('reports an Auto model absent from the file once: %s', (_name, previous, dropped) => {
    expect(planCard([line('input', '4')], [], previous)).toEqual({ changes: [], held: [], dropped })
  })

  it('says nothing of a hand-set model absent from the file', () => {
    expect(planCard([line('input', '4', false)], [], new Set([M])).dropped).toEqual([])
  })
})
