// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  breakdownFields,
  cacheStats,
  fidelitySplit,
  groupCells,
  pivotByModel,
  pivotByTokenType,
  pricedPerLane,
  sessionLaneView,
  toMatrix,
  type BreakdownCell,
} from '../../../server/usage/breakdowns'
import { SessionTokenTypeSpend, SessionMatrixCell } from '../../../shared/schemas/usage'

const cell = (over: Partial<BreakdownCell>): BreakdownCell => ({
  conversation_id: 'conv-1',
  model: 'claude-fable-5',
  token_type: 'input',
  tokens: 0,
  cost_usd: 0,
  tier2_cost_usd: 0,
  lane_priced: true,
  ...over,
})

const CELLS: BreakdownCell[] = [
  cell({ token_type: 'input', tokens: 80_000, cost_usd: 0.24 }),
  cell({ token_type: 'output', tokens: 20_000, cost_usd: 0.3 }),
  cell({ token_type: 'cache-read', tokens: 1_200_000, cost_usd: 0.36 }),
  cell({ token_type: 'cache-write', tokens: 100_000, cost_usd: 0.376 }),
  cell({ model: 'claude-haiku-4-5', token_type: 'input', tokens: 5_000, cost_usd: 0.005 }),
  cell({ model: 'claude-haiku-4-5', token_type: 'output', tokens: 1_000, cost_usd: 0.004, tier2_cost_usd: 0.004 }),
]

describe('pivotByModel', () => {
  it('aggregates per model, ordered by cost share desc — models[0] is the chip', () => {
    const out = pivotByModel(CELLS)
    expect(out.map((m) => m.model)).toEqual(['claude-fable-5', 'claude-haiku-4-5'])
    expect(out[0]).toEqual({ model: 'claude-fable-5', tokens: 1_400_000, cost_usd: '1.28' })
    expect(out[1]!.tokens).toBe(6_000)
  })

  it('invariant: per-model sums re-add to the conversation totals', () => {
    const out = pivotByModel(CELLS)
    const tokens = out.reduce((a, m) => a + m.tokens, 0)
    const cost = out.reduce((a, m) => a + Number(m.cost_usd), 0)
    expect(tokens).toBe(CELLS.reduce((a, c) => a + c.tokens, 0))
    expect(cost).toBeCloseTo(CELLS.reduce((a, c) => a + c.cost_usd, 0), 2)
  })
})

describe('pivotByTokenType', () => {
  it('aggregates across models in the ledger vocabulary order', () => {
    const out = pivotByTokenType(CELLS)
    expect(out.map((t) => t.token_type)).toEqual(['input', 'output', 'cache-read', 'cache-write'])
    expect(out[0]!.tokens).toBe(85_000)
  })
})

describe('toMatrix', () => {
  it('orders cells dominant-model-first then token-type order', () => {
    const m = toMatrix(CELLS)
    expect(m).toHaveLength(6)
    expect(m[0]).toMatchObject({ model: 'claude-fable-5', token_type: 'input' })
    expect(m[4]).toMatchObject({ model: 'claude-haiku-4-5', token_type: 'input' })
  })
})

describe('fidelitySplit', () => {
  it('tier2 ⊆ total; tier1 = total − tier2', () => {
    const f = fidelitySplit(CELLS)
    expect(Number(f.tier2_cost_usd)).toBeCloseTo(0.004, 4)
    expect(Number(f.tier1_cost_usd)).toBeCloseTo(1.28, 2)
  })
})

describe('cacheStats', () => {
  it('hit ratio + per-model effective-rate savings', () => {
    const c = cacheStats(CELLS)
    expect(c.read_tokens).toBe(1_200_000)
    expect(c.input_tokens).toBe(85_000)
    expect(c.write_tokens).toBe(100_000)
    expect(c.hit_ratio).toBeCloseTo(1_200_000 / 1_285_000, 4)
    expect(Number(c.savings_usd)).toBeCloseTo(3.24, 2)
  })

  it('no cache activity → zero ratio inputs handled (null ratio, null savings)', () => {
    const c = cacheStats([])
    expect(c.hit_ratio).toBeNull()
    expect(c.savings_usd).toBeNull()
  })

  it('cache-read without an input row for that model → conservative null savings, ratio still real', () => {
    const only = [cell({ token_type: 'cache-read', tokens: 1000, cost_usd: 0.0003 })]
    const c = cacheStats(only)
    expect(c.hit_ratio).toBe(1)
    expect(c.savings_usd).toBeNull()
  })
})

describe('groupCells + breakdownFields', () => {
  it('groups by conversation and exposes the list-endpoint block', () => {
    const mixed = [
      ...CELLS,
      cell({ conversation_id: 'conv-2', tokens: 10, cost_usd: 0.01 }),
    ]
    const grouped = groupCells(mixed)
    expect(grouped.get('conv-1')).toHaveLength(6)
    expect(grouped.get('conv-2')).toHaveLength(1)

    const fields = breakdownFields(grouped.get('conv-1')!)
    expect(fields.models[0]).toBe('claude-fable-5')
    expect(fields.by_model).toHaveLength(2)
    expect(fields.by_token_type).toHaveLength(4)
    expect(Number(fields.advisory_cost_usd)).toBeCloseTo(0.004, 4)
  })

  it('empty cells (legacy conversation) → empty-but-valid block', () => {
    const fields = breakdownFields([])
    expect(fields.models).toEqual([])
    expect(fields.by_model).toEqual([])
    expect(fields.by_token_type).toEqual([])
    expect(Number(fields.advisory_cost_usd)).toBe(0)
  })
})

const CREDIT_CELLS: BreakdownCell[] = [
  cell({ model: 'gpt-5-codex', token_type: 'input', tokens: 120_000, cost_usd: 53.54, lane_priced: false }),
  cell({ model: 'gpt-5-codex', token_type: 'output', tokens: 8_000, cost_usd: 0, lane_priced: false }),
  cell({ model: 'gpt-5-codex', token_type: 'cache-read', tokens: 900_000, cost_usd: 0, lane_priced: false }),
  cell({ model: 'gpt-5-codex', token_type: 'cache-write', tokens: 40_000, cost_usd: 0, lane_priced: false }),
]

describe('T14 — priced_per_lane derives from the pricing vocabulary', () => {
  it('credit-denominated money means the provider quoted no per-lane price', () => {
    expect(pricedPerLane(CREDIT_CELLS)).toBe(false)
  })

  it('token-denominated money means it did', () => {
    expect(pricedPerLane(CELLS)).toBe(true)
  })

  it('the OPERAND is the denomination, not the provider/model NAME', () => {
    const named = (creditPriced: boolean) => [
      cell({ model: 'gpt-5-codex', token_type: 'input', tokens: 10, cost_usd: 1, lane_priced: !creditPriced }),
    ]
    expect(pricedPerLane(named(true))).toBe(false)
    expect(pricedPerLane(named(false))).toBe(true)
    expect(pricedPerLane([cell({ model: 'claude-fable-5', cost_usd: 1, lane_priced: false })])).toBe(false)
  })

  it('a cell whose pricing was never read (null) is silent, not a claim', () => {
    expect(pricedPerLane([cell({ lane_priced: null }), ...CREDIT_CELLS])).toBe(false)
  })

  it('an unknown does NOT become a per-lane price on its own', () => {
    expect(pricedPerLane([cell({ lane_priced: null, cost_usd: 1 })])).toBe(false)
    expect(pricedPerLane([...CELLS, cell({ lane_priced: null })])).toBe(false)
  })

  it('an empty scope makes no claim — no cells is no evidence', () => {
    expect(pricedPerLane([])).toBe(false)
  })
})

describe('T15 — the wire expresses "not priced" instead of fabricating zeros', () => {
  it('a credit-priced session ships NULL per lane — never a 0.00 string', () => {
    const view = sessionLaneView(CREDIT_CELLS)
    expect(view.priced_per_lane).toBe(false)

    expect(view.by_token_type).toHaveLength(4)
    for (const row of view.by_token_type) {
      expect(row.cost_usd).toBeNull()
      expect(row.tokens).toBeGreaterThan(0)
    }

    const money = [...view.by_token_type, ...view.matrix].map((r) => r.cost_usd)
    expect(money).not.toContain('0.00')
    expect(money.every((m) => m === null)).toBe(true)
  })

  it('the shared shapes ACCEPT the null — the contract can say it', () => {
    const view = sessionLaneView(CREDIT_CELLS)
    for (const row of view.by_token_type) expect(SessionTokenTypeSpend.parse(row).cost_usd).toBeNull()
    for (const c of view.matrix) expect(SessionMatrixCell.parse(c).cost_usd).toBeNull()
  })

  it('a token-priced session is untouched: real money per lane, priced_per_lane true', () => {
    const view = sessionLaneView(CELLS)
    expect(view.priced_per_lane).toBe(true)
    expect(view.by_token_type).toEqual(pivotByTokenType(CELLS))
    expect(view.matrix).toEqual(toMatrix(CELLS))
    expect(view.by_token_type.every((r) => typeof r.cost_usd === 'string')).toBe(true)
    const withRealZero = [
      ...CELLS,
      cell({ model: 'claude-haiku-4-5', token_type: 'cache-write', tokens: 0, cost_usd: 0 }),
    ]
    const zeroed = sessionLaneView(withRealZero).by_token_type.find((r) => r.token_type === 'cache-write')!
    expect(zeroed.cost_usd).not.toBeNull()
  })

  it('cache savings are dropped, not fabricated, when there is no per-lane price', () => {
    expect(cacheStats(CREDIT_CELLS).savings_usd).not.toBeNull()
    const view = sessionLaneView(CREDIT_CELLS)
    expect(view.cache.savings_usd).toBeNull()
    expect(view.cache.read_tokens).toBe(900_000)
    expect(view.cache.hit_ratio).not.toBeNull()
  })
})

describe('lane pricing reason and rate-card repricing (issue 801)', () => {
  const unpriced = (over: Partial<BreakdownCell>) => cell({ lane_priced: false, ...over })
  const LINES = [
    { unit: 'input', model: 'claude-fable-5', unit_qty: 1_000_000, unit_cost_usd: 5 },
    { unit: 'output', model: 'claude-fable-5', unit_qty: 1_000_000, unit_cost_usd: 25 },
  ]
  const CLAUDE_UNPRICED = [
    unpriced({ token_type: 'input', tokens: 1_000_000, cost_usd: 0 }),
    unpriced({ token_type: 'output', tokens: 100_000, cost_usd: 9 }),
  ]

  it('a Claude Code session with lane rates for every model is priced from the rate card', () => {
    const view = sessionLaneView(CLAUDE_UNPRICED, { tool: 'claude-code', rateLines: LINES })
    expect(view.lane_pricing).toBe('rate-card')
    expect(view.lane_pricing_note).toContain('rate card')
    expect(view.lane_pricing_note).not.toContain('credits')
    expect(view.by_token_type.map((r) => r.cost_usd)).toEqual(['5.00', '2.50'])
  })

  it('a model without lane rates falls back to the whole-session line, not the credits line', () => {
    const view = sessionLaneView(
      [...CLAUDE_UNPRICED, unpriced({ model: 'claude-unlisted', token_type: 'input', tokens: 10 })],
      { tool: 'claude-code', rateLines: LINES },
    )
    expect(view.lane_pricing).toBe('whole-session')
    expect(view.lane_pricing_note).toContain('worked out for the session as a whole')
    expect(view.lane_pricing_note).not.toContain('credits')
    expect(view.by_token_type.every((r) => r.cost_usd === null)).toBe(true)
  })

  it('a wildcard rate line does not price an unknown model', () => {
    const wildcard = [{ unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 3 }]
    const view = sessionLaneView([unpriced({ token_type: 'input', tokens: 5 })], { tool: 'claude-code', rateLines: wildcard })
    expect(view.lane_pricing).toBe('whole-session')
  })

  it('a Copilot session keeps the credits reason, even if rate lines are passed', () => {
    const view = sessionLaneView(CREDIT_CELLS, { tool: 'copilot-cli', rateLines: LINES })
    expect(view.lane_pricing).toBe('credits')
    expect(view.lane_pricing_note).toContain('bills in credits per request')
    expect(view.by_token_type.every((r) => r.cost_usd === null)).toBe(true)
  })

  it('a recorded per-lane session carries no note', () => {
    const view = sessionLaneView(CELLS, { tool: 'claude-code', rateLines: LINES })
    expect(view.lane_pricing).toBe('recorded')
    expect(view.lane_pricing_note).toBeNull()
  })
})
