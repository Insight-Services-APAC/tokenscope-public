import { describe, it, expect } from 'vitest'
import {
  TAG_EXPERIMENT,
  cacheReuseShare,
  recapExperiments,
  recapMonthFor,
  recapSentence,
  rightSizedShare,
} from '../../../server/usage/month-recap'
import { habitTrend, recapForm, reviewTone, type ReviewHabit } from '../../../shared/usage/month-review'
import type { CatalogEntry, Finding, InsightCell } from '../../../server/usage/insights'

describe('recap window', () => {
  it('is open on days 1 to 7 of a UTC month and names the month before', () => {
    expect(recapMonthFor('2026-12-01')).toEqual({ month: '2026-11', open: true })
    expect(recapMonthFor('2026-12-07')).toEqual({ month: '2026-11', open: true })
    expect(recapMonthFor('2026-12-08').open).toBe(false)
  })
  it('crosses a year and a leap February', () => {
    expect(recapMonthFor('2027-01-03').month).toBe('2026-12')
    expect(recapMonthFor('2028-03-02').month).toBe('2028-02')
  })
})

const habit = (id: ReviewHabit['id'], share: number, previous_share: number | null): ReviewHabit => ({ id, share, previous_share })

describe('habit trend and the headline tone', () => {
  it('needs a move of at least 2 shown points', () => {
    expect(habitTrend(habit('on-project', 0.84, 0.7))).toBe('up')
    expect(habitTrend(habit('on-project', 0.61, 0.7))).toBe('down')
    expect(habitTrend(habit('on-project', 0.59, 0.58))).toBe('same')
    expect(habitTrend(habit('on-project', 0.5, null))).toBe('new')
  })
  it('is good with two or more up, steady with none worse, plain with one worse, first with no earlier month', () => {
    const up = habit('on-project', 0.84, 0.7)
    const up2 = habit('cache-reuse', 0.58, 0.31)
    const same = habit('right-sized', 0.18, 0.18)
    const down = habit('right-sized', 0.1, 0.18)
    expect(reviewTone([up, up2, up2])).toEqual({ tone: 'good', improved: 3 })
    expect(reviewTone([up, up2, same])).toEqual({ tone: 'good', improved: 2 })
    expect(reviewTone([up, same])).toEqual({ tone: 'steady', improved: 1 })
    expect(reviewTone([up, down])).toEqual({ tone: 'plain', improved: 1 })
    expect(reviewTone([habit('on-project', 0.5, null)], false)).toEqual({ tone: 'first', improved: 0 })
  })

  it('a thin month claims nothing about habits it does not show', () => {
    expect(reviewTone([], true, true)).toEqual({ tone: 'plain', improved: 0 })
    expect(reviewTone([], false, true)).toEqual({ tone: 'first', improved: 0 })
  })
})

describe('recap sentence', () => {
  it('names the spend and how many habits improved, never what got worse', () => {
    expect(recapSentence(4812.4, 'good', 2, 3)).toBe('You spent $4,812 on AI tools and got more out of it: two of your three habits improved.')
    expect(recapSentence(100, 'steady', 1, 3)).toBe('You spent $100 on AI tools, and one of your three habits improved.')
    expect(recapSentence(100, 'steady', 0, 2)).toBe('You spent $100 on AI tools, and your habits held steady.')
    expect(recapSentence(100, 'plain', 0, 3)).toBe('You spent $100 on AI tools.')
    expect(recapSentence(212, 'first', 0, 2)).toBe('You spent $212 on AI tools.')
    expect(recapSentence(212, 'first', 0, 2, true)).toBe('You spent at least $212 on AI tools.')
    expect(recapSentence(12.6, 'plain', 0, 3)).toBe('You spent $13 on AI tools.')
    expect(recapSentence(12.6, 'plain', 0, 3, true)).toBe('You spent at least $12 on AI tools.')
    expect(recapSentence(0.587, 'plain', 0, 3, true)).toBe('You spent at least $0.58 on AI tools.')
    expect(recapSentence(0.004, 'plain', 0, 3, true)).toBe("What you spent on AI tools isn't known yet.")
    expect(recapSentence(212, 'steady', 0, 0)).toBe('You spent $212 on AI tools.')
  })
})

const cell = (model: string, token_type: string, tokens: number, cost_usd: number): InsightCell => ({
  day: '2026-11-10',
  tool: 'claude-code',
  model,
  token_type,
  query_source: null,
  tokens,
  cost_usd,
})
const CATALOG: CatalogEntry[] = [
  { model_pattern: 'opus', tier: 'frontier', sort_order: 1 },
  { model_pattern: 'sonnet', tier: 'workhorse', sort_order: 2 },
]

describe('habit figures', () => {
  it('keeping context warm is cache-read dollars over cache-read plus cache-write dollars; none without cache spend', () => {
    expect(cacheReuseShare([cell('m', 'cache-read', 1_000_000, 3), cell('m', 'cache-write', 100_000, 1), cell('m', 'input', 42, 9), cell('m', 'output', 900, 5)])).toBe(0.75)
    expect(cacheReuseShare([cell('m', 'input', 42, 1), cell('m', 'output', 10, 1)])).toBeNull()
  })
  it('context rebuilt after idle gaps reads lower than steady reuse, even when almost every prompt token is read from cache', () => {
    const steady = [cell('m', 'input', 1_000, 0.01), cell('m', 'cache-read', 9_000_000, 2.7), cell('m', 'cache-write', 100_000, 0.375)]
    const rebuilt = [cell('m', 'input', 1_000, 0.01), cell('m', 'cache-read', 9_000_000, 2.7), cell('m', 'cache-write', 1_000_000, 3.75)]
    expect(cacheReuseShare(steady)!).toBeGreaterThan(cacheReuseShare(rebuilt)!)
    expect(cacheReuseShare(rebuilt)!).toBeLessThan(0.5)
  })
  it('right-sized is the classified spend below frontier; unclassified spend is left out', () => {
    expect(rightSizedShare([cell('claude-opus-4', 'output', 1, 82), cell('claude-sonnet-4', 'output', 1, 18), cell('mystery', 'output', 1, 500)], CATALOG)).toBe(0.18)
    expect(rightSizedShare([cell('mystery', 'output', 1, 5)], CATALOG)).toBeNull()
  })
})

const finding = (id: string, savings: string | null): Finding => ({
  id,
  severity: 'low',
  group: 'tool-mastery',
  headline: '',
  evidence: {},
  related_levers: [],
  estimated_monthly_savings_usd: savings,
})

describe('the experiment', () => {
  it('leads with the largest saving and links its playbook lever; the next ones are the other ideas', () => {
    const ex = recapExperiments([finding('cache-write-churn', '40.00'), finding('frontier-overreliance', '610.00'), finding('turn-churn', null)], 0)
    expect(ex.map((e) => e.id)).toEqual(['frontier-overreliance', 'cache-write-churn', 'turn-churn'])
    expect(ex[0]).toMatchObject({ href: '/usage/playbook#R1', savings_usd: '610.00' })
    expect(ex[0]!.text).toMatch(/^When /)
  })
  it('puts a finding about a habit that slipped first', () => {
    const ex = recapExperiments([finding('frontier-overreliance', '610.00'), finding('cache-write-churn', '40.00')], 0, new Set(['cache-reuse'] as const))
    expect(ex[0]!.id).toBe('cache-write-churn')
  })
  it('with no finding, asks for a repo tag at 10% or more on no project, else nothing to change', () => {
    expect(recapExperiments([], 0.1)).toEqual([TAG_EXPERIMENT])
    expect(TAG_EXPERIMENT.href).toBe('/account#tag-a-repo')
    expect(recapExperiments([], 0.09)).toEqual([])
    expect(recapExperiments([finding('unknown-finding', '99.00')], 0.5)).toEqual([TAG_EXPERIMENT])
  })
})

describe('which form Home shows', () => {
  it("follows the server's first view before the page latches, so the server HTML and the hydrated page agree", () => {
    expect(recapForm(null, true)).toBe('full')
    expect(recapForm(null, false)).toBe('line')
    expect(recapForm(null, undefined)).toBe('line')
  })
  it('keeps the latched form for the whole visit, so a refresh after the seen marker never folds the open review', () => {
    expect(recapForm(true, false)).toBe('full')
    expect(recapForm(false, true)).toBe('line')
  })
})
