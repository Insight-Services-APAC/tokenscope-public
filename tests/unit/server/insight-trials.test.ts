// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { settledDaysSince, trialVerdict, addUtcDays, TRIAL_DAYS } from '../../../shared/usage/insight-trial'
import { buildTrial, trialWindows, TRIAL_FINDING_IDS, type DaySignalCell } from '../../../server/usage/insight-trials'
import { FINDING_IDS, type CatalogEntry, type InsightCell } from '../../../server/usage/insights'

const CATALOG = [
  { model_pattern: 'opus', tier: 'frontier' },
  { model_pattern: 'sonnet', tier: 'balanced' },
] as unknown as CatalogEntry[]

const cell = (day: string, model: string, cost: number, extra: Partial<InsightCell> = {}): InsightCell => ({
  day,
  tool: 'claude-code',
  model,
  token_type: 'output',
  query_source: 'main',
  tokens: 1000,
  cost_usd: cost,
  ...extra,
})

describe('trial arithmetic', () => {
  it('counts settled days inclusively and never below zero', () => {
    expect(settledDaysSince('2026-11-01', '2026-11-01')).toBe(1)
    expect(settledDaysSince('2026-11-01', '2026-11-14')).toBe(14)
    expect(settledDaysSince('2026-11-05', '2026-11-01')).toBe(0)
  })

  it('compares at most the first 28 days, so a long trial settles on a fixed answer', () => {
    expect(trialWindows('2026-06-01', '2026-11-28').after).toEqual({ from: '2026-06-01', to: '2026-06-29' })
  })

  it('compares the fortnight before the start with the days since', () => {
    expect(trialWindows('2026-11-15', '2026-11-28')).toEqual({
      before: { from: '2026-11-01', to: '2026-11-15' },
      after: { from: '2026-11-15', to: '2026-11-29' },
    })
  })

  it('a share needs two shown points and a count a tenth before it is called anything', () => {
    expect(trialVerdict({ unit: 'share', better: 'down', before: 0.6, after: 0.59 })).toBe('not-moved')
    expect(trialVerdict({ unit: 'share', better: 'down', before: 0.6, after: 0.5 })).toBe('working')
    expect(trialVerdict({ unit: 'share', better: 'up', before: 0.6, after: 0.5 })).toBe('worse')
    expect(trialVerdict({ unit: 'count', better: 'down', before: 10, after: 9.5 })).toBe('not-moved')
    expect(trialVerdict({ unit: 'count', better: 'down', before: 10, after: 8 })).toBe('working')
  })

  it('every insight a person can try is one the detector can raise', () => {
    for (const id of TRIAL_FINDING_IDS) expect(FINDING_IDS).toContain(id)
  })
})

describe('buildTrial', () => {
  const start = '2026-11-15'

  it('before 14 settled days it reports progress only', () => {
    const t = buildTrial({ finding_id: 'frontier-overreliance', started_on: start }, addUtcDays(start, 5), [], [], CATALOG, [])
    expect(t).toMatchObject({ ready: false, settled_days: 6, measure: null, verdict: null, saved_usd: null })
  })

  it('a frontier share that fell reads as working, with a saving only on the after window', () => {
    const settled = addUtcDays(start, TRIAL_DAYS - 1)
    const cells = [
      cell('2026-11-05', 'claude-opus-4', 90),
      cell('2026-11-05', 'claude-sonnet-4', 10),
      cell('2026-11-20', 'claude-opus-4', 40),
      cell('2026-11-20', 'claude-sonnet-4', 60),
    ]
    const t = buildTrial({ finding_id: 'frontier-overreliance', started_on: start }, settled, cells, [], CATALOG, [])
    expect(t.ready).toBe(true)
    expect(t.measure).toMatchObject({ before: 0.9, after: 0.4, better: 'down' })
    expect(t.verdict).toBe('working')
    expect(Number(t.saved_usd)).toBeGreaterThan(0)
  })

  it('a habit that did not move gets no saving', () => {
    const settled = addUtcDays(start, TRIAL_DAYS - 1)
    const cells = [cell('2026-11-05', 'claude-opus-4', 90), cell('2026-11-05', 'claude-sonnet-4', 10), cell('2026-11-20', 'claude-opus-4', 900), cell('2026-11-20', 'claude-sonnet-4', 100)]
    const t = buildTrial({ finding_id: 'frontier-overreliance', started_on: start }, settled, cells, [], CATALOG, [])
    expect(t.verdict).toBe('not-moved')
    expect(t.saved_usd).toBeNull()
  })

  it('a signal habit compares averages, not totals', () => {
    const settled = addUtcDays(start, TRIAL_DAYS - 1)
    const sig = (day: string, n: number, sum: number): DaySignalCell => ({ day, tool: 'claude-code', signal_name: 'turn_count', sample_count: n, sum_value: sum, min_value: 1, max_value: 9 })
    const t = buildTrial({ finding_id: 'turn-churn', started_on: start }, settled, [], [sig('2026-11-03', 10, 80), sig('2026-11-18', 40, 160)], CATALOG, [])
    expect(t.measure).toMatchObject({ before: 8, after: 4, unit: 'count' })
    expect(t.verdict).toBe('working')
    expect(t.saved_usd).toBeNull()
  })

  it('with no data on one side it says nothing rather than guess', () => {
    const settled = addUtcDays(start, TRIAL_DAYS - 1)
    const t = buildTrial({ finding_id: 'frontier-overreliance', started_on: start }, settled, [cell('2026-11-20', 'claude-opus-4', 10)], [], CATALOG, [])
    expect(t).toMatchObject({ ready: true, measure: null, verdict: null })
  })
})

describe('trial measures follow their insight', () => {
  const start = '2026-11-15'
  const settled = addUtcDays(start, TRIAL_DAYS - 1)

  it('model-concentration reads the top model share on any tier, with no price', () => {
    const cells = [
      cell('2026-11-05', 'claude-sonnet-4', 95),
      cell('2026-11-05', 'claude-haiku-4', 5),
      cell('2026-11-20', 'claude-sonnet-4', 50),
      cell('2026-11-20', 'claude-haiku-4', 30),
      cell('2026-11-20', 'claude-opus-4', 20),
    ]
    const t = buildTrial({ finding_id: 'model-concentration', started_on: start }, settled, cells, [], CATALOG, [])
    expect(t.measure).toMatchObject({ label: 'Spend on your most-used model', before: 0.95, after: 0.5 })
    expect(t.verdict).toBe('working')
    expect(t.saved_usd).toBeNull()
  })

  it('a frontier saving is priced from the model used before, even when none is used after', () => {
    const lines = [
      { unit: 'input', model: 'claude-opus-4', unit_qty: 1_000_000, unit_cost_usd: 10 },
      { unit: 'output', model: 'claude-opus-4', unit_qty: 1_000_000, unit_cost_usd: 50 },
      { unit: 'input', model: 'claude-sonnet', unit_qty: 1_000_000, unit_cost_usd: 5 },
      { unit: 'output', model: 'claude-sonnet', unit_qty: 1_000_000, unit_cost_usd: 25 },
    ]
    const cells = [cell('2026-11-05', 'claude-opus-4', 100), cell('2026-11-20', 'claude-sonnet-4', 100)]
    const t = buildTrial({ finding_id: 'frontier-overreliance', started_on: start }, settled, cells, [], CATALOG, lines)
    expect(t.verdict).toBe('working')
    expect(t.saved_usd).toBe('50.00')
  })

  it('the thinking trial reads your own conversation only, not subagents', () => {
    const cells = [
      cell('2026-11-05', 'claude-opus-4', 60),
      cell('2026-11-05', 'claude-opus-4', 40, { token_type: 'input' }),
      cell('2026-11-20', 'claude-opus-4', 30),
      cell('2026-11-20', 'claude-opus-4', 70, { token_type: 'input' }),
      cell('2026-11-20', 'claude-opus-4', 500, { query_source: 'agent:Explore' }),
    ]
    const t = buildTrial({ finding_id: 'thinking-on-routine-work', started_on: start }, settled, cells, [], CATALOG, [])
    expect(t.measure).toMatchObject({ before: 0.6, after: 0.3 })
  })
})
