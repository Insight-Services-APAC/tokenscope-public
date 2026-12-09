import { describe, it, expect } from 'vitest'
import { buildCostOfPursuit, outcomeRow, PursuitOutcomeBody } from '../../../shared/schemas/pursuit-outcome'
import { costOfPursuitToCsv } from '../../../server/reporting/cost-of-pursuit'

const FRAME = { yearLabel: 'FY27', from: '2026-07-01', to: '2026-12-02', settledThrough: '2026-12-02' }

describe('outcomeRow', () => {
  it('puts no outcome and "not-decided" in the open row, and the three decided outcomes in their own', () => {
    expect(outcomeRow(null)).toBe('open')
    expect(outcomeRow('not-decided')).toBe('open')
    expect(outcomeRow('won')).toBe('won')
    expect(outcomeRow('lost')).toBe('lost')
    expect(outcomeRow('withdrawn')).toBe('withdrawn')
  })
})

describe('buildCostOfPursuit', () => {
  it('counts every pursuit once, sums usage and takes the mean per pursuit', () => {
    const t = buildCostOfPursuit(
      [
        { outcome: 'won', usageUsd: 100 },
        { outcome: 'won', usageUsd: 50 },
        { outcome: 'lost', usageUsd: 30 },
        { outcome: null, usageUsd: 10 },
        { outcome: 'not-decided', usageUsd: 20 },
      ],
      FRAME,
    )
    expect(t.rows.map((r) => [r.outcome, r.pursuits, r.usageUsd, r.perPursuitUsd])).toEqual([
      ['won', 2, 150, 75],
      ['lost', 1, 30, 30],
      ['withdrawn', 0, 0, null],
      ['open', 2, 30, 15],
    ])
    expect(t.rows.reduce((a, r) => a + r.pursuits, 0)).toBe(5)
  })

  it('always returns the four rows, even with no pursuits', () => {
    expect(buildCostOfPursuit([], FRAME).rows.map((r) => r.label)).toEqual([
      'Won',
      'Lost',
      'Withdrawn',
      'Still open or not decided',
    ])
  })
})

describe('costOfPursuitToCsv', () => {
  it('writes a heading line, a header and one row per outcome, with no person column', () => {
    const csv = costOfPursuitToCsv(buildCostOfPursuit([{ outcome: 'won', usageUsd: 12.5 }], FRAME))
    const lines = csv.trim().split('\n')
    expect(lines[0]).toContain('FY27 to date')
    expect(lines[1]).toBe('outcome,pursuits,ai_usage_usd,per_pursuit_usd')
    expect(lines[2]).toBe('Won,1,12.50,12.50')
    expect(lines[3]).toBe('Lost,0,0.00,')
    expect(lines).toHaveLength(6)
    expect(csv).not.toMatch(/teammate|email|person_/i)
  })
})

describe('PursuitOutcomeBody', () => {
  it('takes the four outcomes or null, and nothing else', () => {
    for (const v of ['won', 'lost', 'withdrawn', 'not-decided', null]) {
      expect(PursuitOutcomeBody.safeParse({ pursuit_outcome: v }).success).toBe(true)
    }
    expect(PursuitOutcomeBody.safeParse({ pursuit_outcome: 'open' }).success).toBe(false)
    expect(PursuitOutcomeBody.safeParse({ pursuit_outcome: 'won', extra: 1 }).success).toBe(false)
    expect(PursuitOutcomeBody.safeParse({}).success).toBe(false)
  })
})
