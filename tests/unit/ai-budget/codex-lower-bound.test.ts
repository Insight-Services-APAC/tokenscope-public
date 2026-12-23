// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { codexUsdText, lowerBoundPctText, rowAmountText, toolAmountText } from '../../../app/components/ai-budget/view-state'
import { codexLowerBoundPct, codexLowerBoundUsd } from '../../../shared/usage/openai-surface'
import { codexMonth, codexOf } from '../../../server/ai-budget/summary'
import type { ForecastContext } from '../../../server/ai-budget/forecast-loader'

describe('a Codex lower bound is rounded down to the cent, never up', () => {
  it('floors to the cent and survives float noise in a sum', () => {
    expect(codexLowerBoundUsd(0.089)).toBe(0.08)
    expect(codexLowerBoundUsd(0.006)).toBe(0)
    expect(codexLowerBoundUsd(0.29)).toBe(0.29)
    expect(codexLowerBoundUsd(0.1 + 0.19)).toBe(0.29)
    expect(codexLowerBoundUsd(1.58)).toBe(1.58)
  })

  it('reads "at least" the floored cents, Unknown when under a cent is priced, and rounds a firm figure as usual', () => {
    expect(codexUsdText(0.089, true)).toBe('at least $0.08')
    expect(codexUsdText(0.006, true)).toBe('Unknown')
    expect(codexUsdText(0, true)).toBe('Unknown')
    expect(codexUsdText(null, false)).toBe('Unknown')
    expect(codexUsdText(0.006, false)).toBe('$0.01')
  })

  it('a share of a budget is floored too, and is unknown when under a cent is priced', () => {
    expect(codexLowerBoundPct(29.99, 100)).toBe(29)
    expect(codexLowerBoundPct(29, 100)).toBe(29)
    expect(codexLowerBoundPct(0.57, 1)).toBe(57)
    expect(lowerBoundPctText(106, 1000)).toBe('at least 10%')
    expect(lowerBoundPctText(1200, 1000)).toBe('at least 120%')
    expect(lowerBoundPctText(0.006, 1000)).toBe('Unknown share')
  })

  it('a Where it went tool entry with unpriced usage never reads $0.00', () => {
    expect(toolAmountText({ usd: '0.00', unpriced: true })).toBe('Unknown')
    expect(toolAmountText({ usd: '0.08', unpriced: true })).toBe('at least $0.08')
    expect(toolAmountText({ usd: '10.00' })).toBe('$10.00')
    expect(toolAmountText({ usd: '0.00', unpriced: false })).toBe('$0.00')
  })
})

const ctx = (monthUsd: Record<string, number>, unpricedMonths: string[]) =>
  ({
    year: 2026,
    today: '2026-12-18',
    codex: { daily: new Map(), monthUsd: new Map(Object.entries(monthUsd)), unpricedMonths, yearUsd: Math.round(Object.values(monthUsd).reduce((a, v) => a + v, 0) * 100) / 100 },
  }) as unknown as ForecastContext

describe('AI budget Codex figures from the server keep the lower bound', () => {
  it('a flagged month and year are rounded down, not to the nearest cent', () => {
    const c = ctx({ '2026-11': 0.006, '2026-12': 0.089 }, ['2026-12'])
    expect(codexMonth(c, '2026-12')).toBe(0.08)
    expect(codexOf(c).indicative_usd).toBe(0.09)
    expect(codexMonth(c, '2026-11')).toBe(0.01)
  })

  it('a flagged month or year with under a cent priced is unknown, never $0', () => {
    const c = ctx({ '2026-12': 0.004 }, ['2026-12'])
    expect(codexMonth(c, '2026-12')).toBeNull()
    expect(codexOf(c).indicative_usd).toBeNull()
  })

  it('says the bill has no prices yet, not that no bill is connected, once one is read', () => {
    const read = codexOf({ ...ctx({ '2026-12': 4 }, []), openaiBillUnpriced: true })
    expect(read).toMatchObject({ indicative_usd: 4, bill_unpriced: true })
    expect(read.note).toContain('it has no prices yet')
    expect(read.note).not.toContain('No OpenAI bill is connected')
    expect(codexOf(ctx({ '2026-12': 4 }, []))).not.toHaveProperty('bill_unpriced')
  })

  it('an unflagged year keeps its rounded figure', () => {
    expect(codexOf(ctx({ '2026-12': 0.006 }, [])).indicative_usd).toBe(0.01)
  })
})

describe('a "Where it went" row with unpriced Codex states the floored total of its own split', () => {
  const unpriced = [{ unpriced: true }]
  it('does not floor a figure that was already rounded up to the cent', () => {
    expect(rowAmountText('0.09', unpriced, '0.08')).toBe('at least $0.08')
    expect(rowAmountText('0.01', unpriced, '0.00')).toBe('Unknown')
  })
  it('keeps the firm figure when nothing is unpriced, and the row figure when no split total is given', () => {
    expect(rowAmountText('0.09', [{ unpriced: false }], '0.08')).toBe('$0.09')
    expect(rowAmountText('40.00', unpriced, null)).toBe('at least $40.00')
  })
})
