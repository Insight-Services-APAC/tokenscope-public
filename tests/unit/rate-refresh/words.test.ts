// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { listPricesAreCurrent, RATE_REFRESH_FACTOR, rateRefreshStatus, type RateRefreshFacts } from '../../../shared/admin/rate-refresh'
import type { RateCardLine } from '../../../shared/admin/rate-card-line-table'
import { handSetNote, heldCountWords, heldPrice, heldReason, rateRefreshWords } from '../../../app/utils/rate-card-words'

const facts = (over: Partial<RateRefreshFacts> = {}): RateRefreshFacts => ({
  on: true,
  now: '2026-12-22T06:00:00.000Z',
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailureReason: null,
  ...over,
})
const OK = '2026-12-22T05:50:00.000Z'
const failed = (at: string) => ({ lastFailureAt: at, lastFailureReason: 'unreachable' as const })

describe('the status line', () => {
  it.each([
    ['off wins over everything', { on: false, lastSuccessAt: '2026-11-01T05:50:00.000Z', ...failed(OK) }, 'Refresh is off', false, false],
    ['a new install', {}, 'Prices have not been refreshed yet', false, false],
    ['a success', { lastSuccessAt: OK }, 'Prices last refreshed 22 Dec 2026 05:50 UTC', false, true],
    ['a success after a failure', { lastSuccessAt: OK, ...failed('2026-12-21T05:50:00.000Z') }, 'Prices last refreshed 22 Dec 2026 05:50 UTC', false, true],
    ['a failure after a success', { lastSuccessAt: '2026-12-21T05:50:00.000Z', ...failed(OK) }, 'Last refresh failed 22 Dec 2026: could not reach the source. Using the last good prices', true, false],
    ['a failure with no success ever', failed(OK), 'Last refresh failed 22 Dec 2026: could not reach the source. Using the prices already on the card', true, false],
    ['a success exactly 14 days old', { lastSuccessAt: '2026-12-08T06:00:00.000Z' }, 'Prices last refreshed 8 Dec 2026 06:00 UTC', false, false],
    ['a success just under 14 days old', { lastSuccessAt: '2026-12-08T06:00:00.001Z' }, 'Prices last refreshed 8 Dec 2026 06:00 UTC', false, true],
    ['a success over 14 days old', { lastSuccessAt: '2026-12-08T05:59:59.999Z' }, 'Prices not refreshed since 8 Dec 2026', true, false],
    ['old and failing', { lastSuccessAt: '2026-12-01T05:50:00.000Z', ...failed(OK) }, 'Prices not refreshed since 1 Dec 2026: could not reach the source', true, false],
    ['old, with only a failure from before that success', { lastSuccessAt: '2026-12-01T05:50:00.000Z', ...failed('2026-11-30T05:50:00.000Z') }, 'Prices not refreshed since 1 Dec 2026', true, false],
  ] as const)('%s', (_name, over, text, bad, current) => {
    const f = facts(over)
    expect(rateRefreshWords(rateRefreshStatus(f))).toEqual({ text, failed: bad })
    expect(listPricesAreCurrent(f)).toBe(current)
  })

  it('names the other two reasons in fixed words', () => {
    const words = (reason: 'unreadable' | 'invalid') => rateRefreshWords({ kind: 'failed', at: OK, reason, refreshed_before: true }).text
    expect(words('unreadable')).toBe('Last refresh failed 22 Dec 2026: file unreadable. Using the last good prices')
    expect(words('invalid')).toBe("Last refresh failed 22 Dec 2026: the file didn't have the prices we expect. Using the last good prices")
  })
})

describe('held prices', () => {
  it('counts one price and several', () => {
    expect(heldCountWords(1)).toBe('1 price needs a look')
    expect(heldCountWords(3)).toBe('3 prices need a look')
  })

  it('says why in words that match the factor the refresh uses', () => {
    expect(RATE_REFRESH_FACTOR).toBe(2)
    expect(heldReason('moved')).toBe('More than doubled or halved')
    expect(heldReason('not-positive')).toBe('Zero or less')
  })
})

describe('the hand-set line', () => {
  const M = 'claude-opus-5-5'
  const line = (unit: string, cost: string, hand: string | null = '2026-12-03', qty = '1000000'): RateCardLine => ({
    unit,
    unit_qty: qty,
    unit_cost_usd: cost,
    model: M,
    hand_set_at: hand,
  })
  const list = (current: boolean, prices: [string, string][]) => ({
    current,
    as_of: '2026-12-20T05:50:00.000Z',
    prices: prices.map(([unit, cost]) => ({ model: M, unit, cost })),
  })
  const LIST: [string, string][] = [['input', '4'], ['output', '20'], ['cache-read', '0.2'], ['cache-write', '5']]

  it('names every price that differs, ours then the list, and when ours was set', () => {
    const lines = [line('input', '3.50000000'), line('output', '20.00000000'), line('cache-read', '0.35000000'), line('cache-write', '4.00000000')]
    expect(handSetNote(M, lines, list(true, LIST))).toBe(
      'Rates differ from the list price: input $3.50, cache read $0.35, cache write $4.00 (set by hand 3 Dec 2026). List price now: input $4.00, cache read $0.20, cache write $5.00',
    )
  })

  it('dates the list price when the latest refresh did not work', () => {
    expect(handSetNote(M, [line('input', '3.50000000')], list(false, LIST))).toContain('List price as of 20 Dec 2026: input $4.00')
  })

  it.each([
    ['the prices are equal', [line('input', '4.00000000')], list(true, LIST)],
    ['no list price is known', [line('input', '3.50000000')], null],
    ['the model is not on the list', [line('input', '3.50000000')], list(true, [])],
    ['the line is Auto', [line('input', '3.50000000', null)], list(true, LIST)],
    ['the line is not per 1M tokens', [line('input', '0.00350000', '2026-12-03', '1000')], list(true, LIST)],
  ])('says nothing when %s', (_name, lines, l) => {
    expect(handSetNote(M, lines, l)).toBeNull()
  })

  it('keeps the sign of a held price', () => {
    expect(heldPrice('-1.00000000')).toBe('-$1.00')
    expect(heldPrice('0.00000000')).toBe('$0.00')
  })
})
