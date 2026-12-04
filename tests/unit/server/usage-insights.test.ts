// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  blendedCostPerTurn,
  compoundSavings,
  detectFindings,
  resolveTier,
  THRESHOLDS,
  type CatalogEntry,
  type InsightCell,
  type RateLineLite,
  type SignalCell,
} from '../../../server/usage/insights'

const CATALOG: CatalogEntry[] = [
  { model_pattern: 'fable', tier: 'frontier', sort_order: 10 },
  { model_pattern: 'opus', tier: 'frontier', sort_order: 20 },
  { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 30 },
  { model_pattern: 'haiku', tier: 'lightweight', sort_order: 40 },
]

const WILDCARD_LINES: RateLineLite[] = [
  { unit: 'input', model: null, unit_qty: 1_000_000, unit_cost_usd: 3 },
  { unit: 'output', model: null, unit_qty: 1_000_000, unit_cost_usd: 15 },
  { unit: 'cache-read', model: null, unit_qty: 1_000_000, unit_cost_usd: 0.3 },
  { unit: 'cache-write', model: null, unit_qty: 1_000_000, unit_cost_usd: 3.75 },
]

const cell = (over: Partial<InsightCell>): InsightCell => ({
  day: '2026-06-01',
  tool: 'claude-code',
  model: 'claude-fable-5',
  token_type: 'input',
  query_source: 'main',
  tokens: 0,
  cost_usd: 0,
  ...over,
})

const byId = (cells: InsightCell[], lines = WILDCARD_LINES) =>
  new Map(detectFindings(cells, CATALOG, lines).map((f) => [f.id, f]))

describe('resolveTier', () => {
  it('substring-matches with sort_order tie-break; unknown → null', () => {
    expect(resolveTier('claude-fable-5', CATALOG)).toBe('frontier')
    expect(resolveTier('us.anthropic.claude-sonnet-4-6', CATALOG)).toBe('workhorse')
    expect(resolveTier('claude-3-5-haiku-20241022', CATALOG)).toBe('lightweight')
    expect(resolveTier('mystery-model-x', CATALOG)).toBeNull()
  })
})

describe('compoundSavings (AEUF port)', () => {
  it('compounds multiplicatively, not additively', () => {
    expect(compoundSavings([0.3, 0.15])).toBeCloseTo(0.405, 6)
    expect(compoundSavings([])).toBe(0)
    expect(compoundSavings([1.5])).toBe(1)
  })
})

describe('blendedCostPerTurn', () => {
  it('5k in / 1k out / 40% cached over the rate lines', () => {
    expect(blendedCostPerTurn(WILDCARD_LINES, 'any')).toBeCloseTo(0.0246, 6)
  })
  it('null when the card lacks rates', () => {
    expect(blendedCostPerTurn([], 'any')).toBeNull()
  })
})

describe('cache-hit-starvation', () => {
  const mk = (input: number, cacheRead: number) => [
    cell({ token_type: 'input', tokens: input, cost_usd: (input / 1e6) * 3 }),
    cell({ token_type: 'cache-read', tokens: cacheRead, cost_usd: (cacheRead / 1e6) * 0.3 }),
    cell({ model: 'claude-haiku-4-5', token_type: 'output', tokens: 1000, cost_usd: 30 }),
  ]

  it('fires just under the ratio threshold with enough volume', () => {
    const f = byId(mk(1_900_000, 600_000)).get('cache-hit-starvation')!
    expect(f).toBeDefined()
    expect(f.evidence.cache_hit_ratio).toBeCloseTo(0.24, 2)
    expect(f.related_levers).toEqual(['R2', 'R3'])
    const moved = (0.5 - 0.24) * 2_500_000
    const expected = ((moved * 2.7) / 1e6) * 0.5 * (30 / 28)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(expected, 1)
  })

  it('silent at/above the ratio threshold or under the volume floor', () => {
    expect(byId(mk(1_500_000, 500_000)).get('cache-hit-starvation')).toBeUndefined()
    expect(byId(mk(190_000, 60_000)).get('cache-hit-starvation')).toBeUndefined()
  })
})

describe('cache-write-churn', () => {
  const mk = (write: number, read: number) => [
    cell({ token_type: 'cache-write', tokens: write, cost_usd: (write / 1e6) * 3.75 }),
    cell({ token_type: 'cache-read', tokens: read, cost_usd: (read / 1e6) * 0.3 }),
  ]

  it('fires when writes exceed 1.5× reads on ≥2M cache tokens', () => {
    const f = byId(mk(2_000_000, 500_000)).get('cache-write-churn')!
    expect(f).toBeDefined()
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(7.5 * 0.75 * 0.5 * (30 / 28), 2)
    expect(f.related_levers).toContain('R6')
  })

  it('silent at the boundary (write == 1.5×read) and under volume', () => {
    expect(byId(mk(1_500_000, 1_000_000)).get('cache-write-churn')).toBeUndefined()
    expect(byId(mk(1_500_000, 100_000)).get('cache-write-churn')).toBeUndefined()
  })
})

describe('frontier-overreliance', () => {
  const mk = (frontierUsd: number, workhorseUsd: number, unknownUsd = 0) => [
    cell({ model: 'claude-fable-5', cost_usd: frontierUsd, tokens: 1 }),
    cell({ model: 'claude-sonnet-4-6', cost_usd: workhorseUsd, tokens: 1 }),
    ...(unknownUsd > 0 ? [cell({ model: 'mystery-x', cost_usd: unknownUsd, tokens: 1 })] : []),
  ]

  it('fires above 80% frontier share at ≥$50 with wildcard fallback ratio', () => {
    const f = byId(mk(81, 19)).get('frontier-overreliance')!
    expect(f).toBeDefined()
    expect(f.evidence.frontier_share).toBeCloseTo(0.81, 4)
    expect(f.evidence.rate_ratio).toBeCloseTo(THRESHOLDS.LIST_RATIO_FALLBACK, 4)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(81 * 0.8 * 0.5 * (30 / 28), 1)
  })

  it('uses the real rate ratio when the card has model-specific lines', () => {
    const lines: RateLineLite[] = [
      ...WILDCARD_LINES,
      { unit: 'input', model: 'claude-fable-5', unit_qty: 1_000_000, unit_cost_usd: 15 },
      { unit: 'output', model: 'claude-fable-5', unit_qty: 1_000_000, unit_cost_usd: 75 },
      { unit: 'cache-read', model: 'claude-fable-5', unit_qty: 1_000_000, unit_cost_usd: 1.5 },
    ]
    const f = byId(mk(81, 19), lines).get('frontier-overreliance')!
    expect(f.evidence.estimate_method).toContain('blended $/turn')
    expect(Number(f.evidence.rate_ratio)).toBeLessThan(0.25)
  })

  it('guards: silent at the share boundary, under the spend floor, and under 50% classified', () => {
    expect(byId(mk(80, 20)).get('frontier-overreliance')).toBeUndefined()
    expect(byId(mk(40, 9)).get('frontier-overreliance')).toBeUndefined()
    expect(byId(mk(45, 4, 51)).get('frontier-overreliance')).toBeUndefined()
  })

  it('publishes NOTHING when the catalog classifies no model', () => {
    expect(
      new Map(
        detectFindings(mk(81, 19), [], WILDCARD_LINES).map((f) => [f.id, f]),
      ).get('frontier-overreliance'),
    ).toBeUndefined()
  })
})

describe('model-concentration', () => {
  it('fires on >90% single-model share with ≤2 distinct models and ≥$50', () => {
    const f = byId([
      cell({ model: 'claude-fable-5', cost_usd: 95, tokens: 1 }),
      cell({ model: 'claude-haiku-4-5', cost_usd: 4, tokens: 1 }),
    ]).get('model-concentration')!
    expect(f).toBeDefined()
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })

  it('silent with 3 distinct models or at the share boundary', () => {
    expect(
      byId([
        cell({ model: 'claude-fable-5', cost_usd: 95, tokens: 1 }),
        cell({ model: 'claude-haiku-4-5', cost_usd: 3, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 2, tokens: 1 }),
      ]).get('model-concentration'),
    ).toBeUndefined()
    expect(
      byId([
        cell({ model: 'claude-fable-5', cost_usd: 90, tokens: 1 }),
        cell({ model: 'claude-haiku-4-5', cost_usd: 10, tokens: 1 }),
      ]).get('model-concentration'),
    ).toBeUndefined()
  })
})

describe('aux-overhead', () => {
  const mk = (main: number, aux: number, unknown = 0) => [
    cell({ query_source: 'main', tokens: main, cost_usd: 1 }),
    cell({ query_source: 'compact', tokens: aux, cost_usd: 2 }),
    ...(unknown > 0 ? [cell({ query_source: null, tokens: unknown, cost_usd: 5 })] : []),
  ]

  it('fires above 15% aux share on ≥1M known tokens', () => {
    const f = byId(mk(800_000, 200_000)).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.aux_share).toBeCloseTo(0.2, 4)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo(2 * 0.25 * (30 / 28), 2)
  })

  it('NULL query_source rows are excluded — legacy data cannot fabricate a finding', () => {
    expect(byId(mk(750_000, 150_000, 10_000_000)).get('aux-overhead')).toBeUndefined()
  })

  it('silent at the share boundary', () => {
    expect(byId(mk(850_000, 150_000)).get('aux-overhead')).toBeUndefined()
  })

  it("counts Claude Code's real conversation tokens as MAIN, not overhead", () => {
    const claude = [
      cell({ query_source: 'repl_main_thread', tokens: 800_000, cost_usd: 1 }),
      cell({ query_source: 'repl_main_thread:outputStyle:Concise', tokens: 500_000, cost_usd: 1 }),
      cell({ query_source: 'agent:custom', tokens: 500_000, cost_usd: 1 }),
      cell({ query_source: 'sdk', tokens: 200_000, cost_usd: 1 }),
      cell({ query_source: 'compact', tokens: 1_000_000, cost_usd: 8 }),
    ]
    const f = byId(claude).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.main_tokens).toBe(2_000_000)
    expect(f.evidence.aux_tokens).toBe(1_000_000)
    expect(f.evidence.aux_share).toBeCloseTo(1 / 3, 4)
  })

  it('publishes NOTHING when the main lane is empty (main = 0, aux > 0)', () => {
    const degenerate = [cell({ query_source: 'compact', tokens: 16_888_592_916, cost_usd: 13_396.81 })]
    expect(byId(degenerate).get('aux-overhead')).toBeUndefined()
  })

  it('publishes NOTHING when the main lane is below the denominator floor', () => {
    const nearlyDegenerate = [
      cell({ query_source: 'repl_main_thread', tokens: THRESHOLDS.AUX_MIN_MAIN_TOKENS - 1, cost_usd: 1 }),
      cell({ query_source: 'compact', tokens: 5_000_000, cost_usd: 40 }),
    ]
    expect(byId(nearlyDegenerate).get('aux-overhead')).toBeUndefined()
  })

  it('still fires on a GENUINE high-aux window once the main lane is real', () => {
    const genuine = [
      cell({ query_source: 'repl_main_thread', tokens: 2_000_000, cost_usd: 10 }),
      cell({ query_source: 'compact', tokens: 6_000_000, cost_usd: 40 }),
    ]
    const f = byId(genuine).get('aux-overhead')!
    expect(f).toBeDefined()
    expect(f.evidence.main_tokens).toBe(2_000_000)
    expect(f.evidence.aux_share).toBeCloseTo(0.75, 4)
    expect(Number(f.estimated_monthly_savings_usd)).toBeGreaterThan(0)
  })
})

const sigCell = (over: Partial<SignalCell>): SignalCell => ({
  tool: 'copilot-cli',
  signal_name: 'tool_count',
  sample_count: 50,
  sum_value: 0,
  min_value: 0,
  max_value: 0,
  ...over,
})
const withAvg = (over: Partial<SignalCell> & { avg: number }): SignalCell => {
  const { avg, ...rest } = over
  const count = rest.sample_count ?? 50
  return sigCell({ ...rest, sample_count: count, sum_value: avg * count })
}
const sigById = (signalCells: SignalCell[]) =>
  new Map(detectFindings([], CATALOG, WILDCARD_LINES, signalCells).map((f) => [f.id, f]))

describe('tool-surface-bloat', () => {
  it('fires on high avg tool_count (informational, lever R7)', () => {
    const f = sigById([withAvg({ signal_name: 'tool_count', avg: 35, max_value: 41 })]).get('tool-surface-bloat')!
    expect(f).toBeDefined()
    expect(f.severity).toBe('low')
    expect(f.estimated_monthly_savings_usd).toBeNull()
    expect(f.related_levers).toEqual(['R7'])
    expect(f.evidence.avg_tool_count).toBeCloseTo(35, 1)
  })
  it('fires on high avg mcp_count alone', () => {
    expect(sigById([withAvg({ signal_name: 'mcp_count', avg: 8 })]).get('tool-surface-bloat')).toBeDefined()
  })
  it('silent below the tool threshold', () => {
    expect(sigById([withAvg({ signal_name: 'tool_count', avg: 20 })]).get('tool-surface-bloat')).toBeUndefined()
  })
  it('silent below the min-sample floor (too little data)', () => {
    expect(
      sigById([withAvg({ signal_name: 'tool_count', avg: 40, sample_count: 5 })]).get('tool-surface-bloat'),
    ).toBeUndefined()
  })
})

describe('context-saturation', () => {
  it('fires when BOTH peak and average are high (lever R2)', () => {
    const f = sigById([withAvg({ signal_name: 'ctx_pct', avg: 70, max_value: 96 })]).get('context-saturation')!
    expect(f).toBeDefined()
    expect(f.related_levers).toEqual(['R2'])
    expect(f.evidence.max_ctx_pct).toBe(96)
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })
  it('silent when peak is high but average is low (single outlier)', () => {
    expect(sigById([withAvg({ signal_name: 'ctx_pct', avg: 30, max_value: 96 })]).get('context-saturation')).toBeUndefined()
  })
  it('silent when average is high but peak never crosses the ceiling', () => {
    expect(sigById([withAvg({ signal_name: 'ctx_pct', avg: 70, max_value: 85 })]).get('context-saturation')).toBeUndefined()
  })
  it('an out-of-range max still FIRES (keys off raw value) but DISPLAYS clamped at 100', () => {
    const f = sigById([withAvg({ signal_name: 'ctx_pct', avg: 95, max_value: 140 })]).get('context-saturation')!
    expect(f).toBeDefined()
    expect(f.evidence.max_ctx_pct).toBe(100)
    expect(f.headline).not.toMatch(/140/)
  })
})

describe('turn-churn', () => {
  it('fires on high avg turn_count (lever R8, informational)', () => {
    const f = sigById([withAvg({ signal_name: 'turn_count', avg: 11, max_value: 22, sample_count: 30 })]).get('turn-churn')!
    expect(f).toBeDefined()
    expect(f.related_levers).toEqual(['R8'])
    expect(f.evidence.avg_turn_count).toBeCloseTo(11, 1)
    expect(f.estimated_monthly_savings_usd).toBeNull()
  })
  it('silent below the churn threshold', () => {
    expect(sigById([withAvg({ signal_name: 'turn_count', avg: 4, sample_count: 30 })]).get('turn-churn')).toBeUndefined()
  })
})

describe('signal detectors integrate with the token findings', () => {
  it('signal findings (low) sort AFTER a $-bearing token medium', () => {
    const findings = detectFindings(
      [
        cell({ model: 'claude-fable-5', cost_usd: 500, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 50, tokens: 1 }),
      ],
      CATALOG,
      WILDCARD_LINES,
      [withAvg({ signal_name: 'tool_count', avg: 40, max_value: 50 })],
    )
    const ids = findings.map((f) => f.id)
    expect(ids).toContain('tool-surface-bloat')
    const firstMediumIdx = findings.findIndex((f) => f.severity === 'medium')
    const sigIdx = ids.indexOf('tool-surface-bloat')
    expect(firstMediumIdx).toBeLessThan(sigIdx)
  })
})

describe('detectFindings ordering', () => {
  it('medium severity first, then estimate desc', () => {
    const findings = detectFindings(
      [
        cell({ model: 'claude-fable-5', cost_usd: 500, tokens: 1 }),
        cell({ model: 'claude-sonnet-4-6', cost_usd: 50, tokens: 1 }),
        cell({ token_type: 'cache-write', tokens: 3_000_000, cost_usd: 11.25 }),
        cell({ token_type: 'cache-read', tokens: 100_000, cost_usd: 0.03 }),
      ],
      CATALOG,
      WILDCARD_LINES,
    )
    expect(findings.length).toBeGreaterThanOrEqual(2)
    const sevRank = findings.map((f) => f.severity)
    expect([...sevRank].sort((a, b) => (a === b ? 0 : a === 'medium' ? -1 : 1))).toEqual(sevRank)
  })
})

describe('thinking-on-routine-work (lever R5)', () => {
  const month = (outputUsd: number, inputUsd: number) => [
    cell({ token_type: 'output', cost_usd: outputUsd, tokens: 1 }),
    cell({ token_type: 'input', cost_usd: inputUsd, tokens: 1 }),
  ]
  const find = (cells: InsightCell[], signals: SignalCell[] = []) =>
    detectFindings(cells, CATALOG, WILDCARD_LINES, signals).find((f) => f.id === 'thinking-on-routine-work')

  it('fires when the model output is 35% or more of conversation spend on short tasks, with its saving', () => {
    const f = find(month(60, 40), [withAvg({ signal_name: 'turn_count', avg: 3, sample_count: 30 })])!
    expect(f.related_levers).toEqual(['R5'])
    expect(f.evidence.output_share).toBe(0.6)
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo((0.6 - 0.2) * 100 * 0.5 * THRESHOLDS.MONTHLY_SCALE, 2)
    expect(f.headline).toContain('60% of your conversation spend')
  })

  it('stays silent below the share, below the minimum spend, or on long multi-turn tasks', () => {
    expect(find(month(30, 70))).toBeUndefined()
    expect(find(month(30, 10))).toBeUndefined()
    expect(find(month(60, 40), [withAvg({ signal_name: 'turn_count', avg: 9, sample_count: 30 })])).toBeUndefined()
  })

  const cohort = { tier: 'frontier' as const, people: 24, median: 0.42, p75: 0.5 }
  const withPeers = (cells: InsightCell[], c = cohort) =>
    detectFindings(cells, CATALOG, WILDCARD_LINES, [], THRESHOLDS.MONTHLY_SCALE, c).find((f) => f.id === 'thinking-on-routine-work')

  it("a code-heavy person at their peers' typical output share does not fire", () => {
    expect(withPeers(month(45, 55))).toBeUndefined()
  })

  it('an outlier against peers on the same tier fires, and saves only the share above the peer median', () => {
    const f = withPeers(month(70, 30))!
    expect(f.evidence.compared_with_peers).toBe('yes')
    expect(Number(f.estimated_monthly_savings_usd)).toBeCloseTo((0.7 - 0.42) * 100 * 0.5 * THRESHOLDS.MONTHLY_SCALE, 2)
    expect(f.headline).toContain('try it off for routine edits')
  })

  it('subagent output is not counted as your conversation', () => {
    const cells = [...month(30, 70), ...month(500, 0).map((c) => ({ ...c, query_source: 'agent:Explore' }))]
    expect(detectFindings(cells, CATALOG, WILDCARD_LINES, []).find((f) => f.id === 'thinking-on-routine-work')).toBeUndefined()
  })

  it('with fewer than 10 peers it falls back to the absolute 35%', () => {
    expect(withPeers(month(45, 55), { ...cohort, people: 9 })).toBeDefined()
  })

  it('leaves background lanes out of the conversation spend', () => {
    expect(find([...month(20, 40), cell({ token_type: 'output', cost_usd: 200, query_source: 'compact' })])).toBeUndefined()
  })
})

describe('subagents-on-frontier (lever R9)', () => {
  const find = (cells: InsightCell[]) => byId(cells).get('subagents-on-frontier')

  it('fires when most subagent spend runs on frontier models, priced like model routing', () => {
    const f = find([
      cell({ query_source: 'agent:custom', model: 'claude-fable-5', cost_usd: 40 }),
      cell({ query_source: 'agent:Explore', model: 'claude-sonnet-4', cost_usd: 10 }),
      cell({ query_source: 'repl_main_thread', model: 'claude-sonnet-4', cost_usd: 500 }),
    ])!
    expect(f.related_levers).toEqual(['R9'])
    expect(f.evidence.frontier_share).toBe(0.8)
    expect(f.evidence.subagent_spend_usd).toBe('50.00')
    expect(Number(f.estimated_monthly_savings_usd)).toBeGreaterThan(0)
  })

  it('stays silent when subagents already run lighter, or spend too little', () => {
    expect(find([cell({ query_source: 'agent:x', model: 'claude-fable-5', cost_usd: 10 }), cell({ query_source: 'agent:x', model: 'claude-haiku-4', cost_usd: 30 })])).toBeUndefined()
    expect(find([cell({ query_source: 'agent:x', model: 'claude-fable-5', cost_usd: 15 })])).toBeUndefined()
  })
})
