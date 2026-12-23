import { describe, expect, it } from 'vitest'
import { totalFloor } from '../../../app/components/usage/total-floor'
import type { ConsumptionResp } from '../../../app/components/usage/types'

const usage = (partial: boolean, over: Record<string, unknown> = {}) =>
  ({
    hero_tiles: { window: { from: '2026-11-01', to: '2026-11-30', spark_partial: partial }, tiles: [] },
    codex: { pricing: 'rate-unavailable' },
    unallocated: { at_least_usd: '1.00' },
    by_tool: { total_usd: '9.00', tools: [{ tool: 'claude', usd: '9.00', active_days: 1 }] },
    ...over,
  }) as unknown as ConsumptionResp

describe('whether the total on My usage is "at least"', () => {
  it("this month's usage with no price says nothing about a month that ended", () => {
    expect(totalFloor(usage(false)).unpriced).toBe(false)
    expect(totalFloor(usage(true)).unpriced).toBe(true)
  })

  it('a past month is still "at least" when its own usage has no price', () => {
    expect(totalFloor(usage(false, { by_tool: { total_usd: '9.00', tools: [{ tool: 'codex', usd: '9.00', at_least_usd: '9.00', active_days: 1 }] } })).unpriced).toBe(true)
    expect(totalFloor(usage(false, { where_it_went: { rows: [{ mine_at_least_usd: '1.00' }] } })).unpriced).toBe(true)
  })
})
