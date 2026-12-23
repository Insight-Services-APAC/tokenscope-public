// @vitest-environment node
import { describe, it, expect } from 'vitest'
import {
  buildClassifiedOnlyReport,
  buildWorkItemsReport,
  medianOf,
  shareOf,
  weeklyTrend,
  WORK_ITEM_LIST_CAP,
  type ModelTier,
  type WorkItemFacts,
  type WorkScanRow,
} from '../../../shared/work/report'

const T1 = '9a1e0000-0000-4000-8000-000000000001'
const WINDOW = { startIso: '2026-12-01T00:00:00.000Z', endIso: '2027-01-01T00:00:00.000Z', from: '2026-12-01', to: '2026-12-31' }

const row = (over: Partial<WorkScanRow>): WorkScanRow => ({
  work_item: 'app#1',
  teammate_id: T1,
  activity: 'Development',
  use_case: null,
  work_source: 'person',
  tool: 'claude-code',
  model: 'claude-opus-4-7',
  cost_usd: 10,
  ...over,
})
const facts = (over: Partial<WorkItemFacts> = {}): WorkItemFacts => ({ first_from: null, released_stretch: false, marked_delivered: false, ...over })
const tierOf = (m: string | null): ModelTier => (m?.includes('opus') ? 'frontier' : m ? 'workhorse' : 'unclassified')
const vendorOf = (tool: string | null) => (tool === 'claude-code' ? 'claude' : tool === 'copilot-cli' ? 'copilot' : tool === 'codex' ? 'openai' : 'other')

function build(rows: WorkScanRow[], f: Record<string, WorkItemFacts> = {}, total = 1000) {
  return buildWorkItemsReport({
    rows,
    facts: new Map(Object.entries(f)),
    window: WINDOW,
    projectTotalUsd: total,
    activityOrder: ['Development', 'Rework', 'Release'],
    tierOf,
    vendorOf,
  })!
}

describe('medianOf and shareOf', () => {
  it('takes the middle, or the mean of the two middle values', () => {
    expect(medianOf([])).toBeNull()
    expect(medianOf([5])).toBe(5)
    expect(medianOf([9, 1, 5])).toBe(5)
    expect(medianOf([1, 2, 3, 10])).toBe(2.5)
  })
  it('has no share of nothing', () => {
    expect(shareOf(1, 0)).toBeNull()
    expect(shareOf(1, 4)).toBe(0.25)
  })
})

describe('buildWorkItemsReport', () => {
  it('is null without rows', () => {
    expect(buildWorkItemsReport({ rows: [], facts: new Map(), window: WINDOW, projectTotalUsd: 5, activityOrder: [], tierOf, vendorOf })).toBeNull()
  })

  it('computes rework share per item and overall, matching the activity case-insensitively', () => {
    const r = build([
      row({ cost_usd: 70 }),
      row({ activity: 'REWORK', cost_usd: 30 }),
      row({ work_item: 'app#2', cost_usd: 100 }),
    ])
    const one = r.items.find((i) => i.work_item === 'app#1')!
    expect(one.rework_share).toBeCloseTo(0.3, 6)
    expect(one.rework_warn).toBe(true)
    expect(r.items.find((i) => i.work_item === 'app#2')!.rework_warn).toBe(false)
    expect(r.tiles.rework_share).toBeCloseTo(30 / 200, 6)
    expect(r.tiles.rework_warn).toBe(false)
  })

  it('does not warn at exactly 20%', () => {
    const r = build([row({ cost_usd: 80 }), row({ activity: 'Rework', cost_usd: 20 })])
    expect(r.items[0]!.rework_share).toBeCloseTo(0.2, 6)
    expect(r.items[0]!.rework_warn).toBe(false)
  })

  it('counts an item delivered by release spend, a release stretch or a delivery mark', () => {
    const r = build(
      [
        row({ work_item: 'a', cost_usd: 10 }),
        row({ work_item: 'b', cost_usd: 20 }),
        row({ work_item: 'c', cost_usd: 30 }),
        row({ work_item: 'd', cost_usd: 40 }),
        row({ work_item: 'e', activity: 'release', cost_usd: 50 }),
      ],
      { b: facts({ released_stretch: true }), c: facts({ marked_delivered: true }) },
    )
    const delivered = Object.fromEntries(r.items.map((i) => [i.work_item, i.delivered]))
    expect(delivered).toEqual({ a: false, b: true, c: true, d: false, e: true })
    expect(r.tiles.delivered_items).toBe(3)
    expect(r.tiles.median_cost_per_delivered_usd).toBe('30.00')
  })

  it('states no middle cost when a delivered item has usage with no price, and ignores one not delivered', () => {
    const rows = (gap: string) => ['a', 'b', 'c'].map((i) => row({ work_item: i, cost_usd: 10, ...(i === gap ? { unpriced: true } : {}) }))
    const done = { a: facts({ marked_delivered: true }), b: facts({ marked_delivered: true }) }
    expect(build(rows('a'), done).tiles).toMatchObject({ delivered_items: 2, median_cost_per_delivered_usd: null })
    expect(build(rows('c'), done).tiles.median_cost_per_delivered_usd).toBe('10.00')
  })

  it('completion rate counts items started in the window and the spend on those not delivered', () => {
    const r = build(
      [
        row({ work_item: 'old', cost_usd: 100, activity: 'Release' }),
        row({ work_item: 'new-done', cost_usd: 10, activity: 'Release' }),
        row({ work_item: 'new-open', cost_usd: 25 }),
        row({ work_item: 'new-open2', cost_usd: 5 }),
        row({ work_item: 'unknown', cost_usd: 7 }),
      ],
      {
        old: facts({ first_from: '2026-11-20T10:00:00.000Z' }),
        'new-done': facts({ first_from: '2026-12-02T10:00:00.000Z' }),
        'new-open': facts({ first_from: '2026-12-01T00:00:00.000Z' }),
        'new-open2': facts({ first_from: '2026-12-20T10:00:00.000Z' }),
      },
    )
    expect(r.tiles.started_items).toBe(3)
    expect(r.tiles.started_delivered).toBe(1)
    expect(r.tiles.completion_rate).toBeCloseTo(1 / 3, 6)
    expect(r.tiles.started_not_delivered_usd).toBe('30.00')
  })

  it('has no completion rate when nothing started in the window', () => {
    const r = build([row({})], { 'app#1': facts({ first_from: '2026-10-01T00:00:00.000Z' }) })
    expect(r.tiles.completion_rate).toBeNull()
    expect(r.tiles.started_not_delivered_usd).toBe('0.00')
  })

  it('not tied is the project total less the items, never below zero', () => {
    expect(build([row({ cost_usd: 40 })], {}, 100).not_tied_usd).toBe('60.00')
    expect(build([row({ cost_usd: 40 })], {}, 30).not_tied_usd).toBe('0.00')
    expect(build([row({ cost_usd: 40 })], {}, 100).work_item_total_usd).toBe('40.00')
  })

  it('splits spend by harness', () => {
    const r = build([row({ cost_usd: 81 }), row({ tool: 'copilot-cli', cost_usd: 19 }), row({ tool: 'x', cost_usd: 5 })])
    expect(r.tiles.claude_usd).toBe('81.00')
    expect(r.tiles.copilot_usd).toBe('19.00')
    expect(r.tiles.other_usd).toBe('5.00')
  })

  it('gives Codex its own group, not Other tools', () => {
    const r = build([row({ tool: 'codex', cost_usd: 7 }), row({ tool: 'x', cost_usd: 5 })])
    expect(r.tiles.openai_usd).toBe('7.00')
    expect(r.tiles.other_usd).toBe('5.00')
  })

  it('shares inferred spend across assistant and detection sources', () => {
    const r = build([
      row({ cost_usd: 60, work_source: 'person' }),
      row({ cost_usd: 20, work_source: 'detection' }),
      row({ cost_usd: 20, work_source: 'assistant' }),
    ])
    expect(r.inferred_share).toBeCloseTo(0.4, 6)
    expect(r.items[0]!.inferred_usd).toBe('40.00')
  })

  it('sorts by cost and caps the list, naming what is left', () => {
    const rows = Array.from({ length: WORK_ITEM_LIST_CAP + 3 }, (_, i) => row({ work_item: `i${i}`, cost_usd: 100 - i }))
    const r = build(rows, {}, 10_000)
    expect(r.items).toHaveLength(WORK_ITEM_LIST_CAP)
    expect(r.items[0]!.work_item).toBe('i0')
    expect(r.items_total).toBe(WORK_ITEM_LIST_CAP + 3)
    expect(r.items_hidden).toBe(3)
    expect(r.hidden_usd).toBe((100 - 50 + 100 - 51 + 100 - 52).toFixed(2))
  })

  it('orders an item\'s activities by the page\'s order and keeps unlisted ones', () => {
    const r = build([row({ activity: 'Release', cost_usd: 1 }), row({ activity: 'Zebra', cost_usd: 99 }), row({ activity: 'Development', cost_usd: 5 })])
    expect(r.items[0]!.by_activity.map((a) => a.activity)).toEqual(['Development', 'Release', 'Zebra'])
    expect(r.activities).toEqual(['Development', 'Rework', 'Release', 'Zebra'])
  })

  it('folds use cases with their model tiers, unspecified for none, and marks mostly frontier', () => {
    const r = build([
      row({ use_case: 'dependency update', cost_usd: 80 }),
      row({ use_case: 'dependency update', model: 'claude-sonnet-4-6', cost_usd: 20 }),
      row({ work_item: 'app#2', use_case: 'dependency update', cost_usd: 0 }),
      row({ use_case: null, model: 'claude-sonnet-4-6', cost_usd: 10 }),
    ])
    const dep = r.use_cases.find((u) => u.use_case === 'dependency update')!
    expect(dep.cost_usd).toBe('100.00')
    expect(dep.work_items).toBe(2)
    expect(dep.frontier_share).toBeCloseTo(0.8, 6)
    expect(dep.mostly_frontier).toBe(true)
    expect(dep.tiers).toEqual([
      { tier: 'frontier', cost_usd: '80.00' },
      { tier: 'workhorse', cost_usd: '20.00' },
    ])
    const none = r.use_cases.find((u) => u.use_case === 'unspecified')!
    expect(none.mostly_frontier).toBe(false)
    expect(none.frontier_share).toBe(0)
  })
})

describe('weeklyTrend', () => {
  const W = { from: '2026-12-01', to: '2026-12-31' }
  it('buckets by UTC week (Monday), fills gaps, and leaves out days after the last settled day', () => {
    const weeks = weeklyTrend(
      [
        { day: '2026-12-01', cost_usd: 1 },
        { day: '2026-12-02', cost_usd: 2 },
        { day: '2026-12-08', cost_usd: 4 },
        { day: '2026-12-09', cost_usd: 8 },
        { day: '2026-12-10', cost_usd: 1000 },
      ],
      '2026-12-09',
      W,
    )
    expect(weeks).toEqual([
      { week: '2026-11-30', cost_usd: '3.00', partial: false },
      { week: '2026-12-07', cost_usd: '12.00', partial: true },
    ])
  })

  it('does not call a whole week partial when settled through its Sunday', () => {
    const weeks = weeklyTrend([{ day: '2026-12-06', cost_usd: 5 }], '2026-12-13', W)
    expect(weeks).toEqual([
      { week: '2026-11-30', cost_usd: '5.00', partial: false },
      { week: '2026-12-07', cost_usd: '0.00', partial: false },
    ])
  })

  it('ends a past window at its own last day, with no partial week', () => {
    const weeks = weeklyTrend([{ day: '2026-12-31', cost_usd: 5 }], '2027-02-01', W)
    expect(weeks.at(-1)).toEqual({ week: '2026-12-28', cost_usd: '5.00', partial: false })
  })

  it('is empty when no day has settled', () => {
    expect(weeklyTrend([{ day: '2026-12-10', cost_usd: 5 }], '2026-12-09', W)).toEqual([])
  })
})

describe('buildClassifiedOnlyReport', () => {
  const W2 = { from: '2026-12-01', to: '2026-12-31' }

  it('is one not-tied row split by activity, with the project total as that row', () => {
    const r = buildClassifiedOnlyReport({
      window: W2,
      projectTotalUsd: 120,
      byActivity: [
        { activity: 'Development', costUsd: 80 },
        { activity: null, costUsd: 30 },
        { activity: 'Testing', costUsd: 10 },
      ],
    })!
    expect(r.classified_only).toBe(true)
    expect(r.items).toEqual([])
    expect(r.not_tied_usd).toBe('120.00')
    expect(r.work_item_total_usd).toBe('0.00')
    expect(r.not_tied_by_activity).toEqual([
      { activity: 'Development', cost_usd: '80.00' },
      { activity: 'untagged', cost_usd: '30.00' },
      { activity: 'Testing', cost_usd: '10.00' },
    ])
  })

  it('is null when no activity was classified, so the section stays out of the page', () => {
    expect(buildClassifiedOnlyReport({ window: W2, projectTotalUsd: 30, byActivity: [{ activity: null, costUsd: 30 }] })).toBeNull()
    expect(buildClassifiedOnlyReport({ window: W2, projectTotalUsd: 0, byActivity: [] })).toBeNull()
    expect(buildClassifiedOnlyReport({ window: W2, projectTotalUsd: 0, byActivity: [{ activity: 'Development', costUsd: 0 }] })).toBeNull()
  })
})
