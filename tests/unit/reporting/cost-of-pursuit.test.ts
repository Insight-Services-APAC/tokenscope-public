// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import { fetchCostOfPursuit, fetchCostOfPursuitForYear } from '../../../server/reporting/cost-of-pursuit'
import { resolveFinancialCalendar } from '../../../shared/reports/financial-year'

const FRAME = { yearLabel: 'FY27', from: '2026-07-01', to: '2026-12-02', settledThrough: '2026-12-02' }

function tx(rows: Record<string, unknown>[]) {
  const seen: string[] = []
  return {
    seen,
    execute: async (q: unknown) => {
      seen.push(new PgDialect().sqlToQuery(q as never).sql)
      return rows
    },
  }
}

describe('fetchCostOfPursuit windowing', () => {
  it('reads the live rollup in the window and counts a converted project only between its change to pursuit and its first change away', async () => {
    const t = tx([])
    await fetchCostOfPursuit(t as never, FRAME, null)
    const text = t.seen[0]!
    expect(text).toContain('usage_rollup_daily')
    expect(text).toContain('m365_usage_visible')
    expect(text).toContain("WHERE NOT h.created AND h.t <> 'pursuit' AND COALESCE(h.prev, 'pursuit') = 'pursuit'")
    expect(text).toContain("a.payload->'changed'->>'type' = 'pursuit'")
    expect(text).toContain('s.is_pursuit OR (u.day < s.changed_on AND (s.pursuit_from IS NULL OR u.day >= s.pursuit_from))')
    expect(text).toContain('p.pursuit_outcome IS NOT NULL')
  })

  it('counts each project once under its outcome and names the unpriced Microsoft months once', async () => {
    const t = tx([
      { outcome: 'won', usd: '500', m365_credits: '0', m365_unpriced_credits: '0', m365_unpriced_months: null },
      { outcome: 'lost', usd: '7', m365_credits: '10', m365_unpriced_credits: '10', m365_unpriced_months: ['2026-10'] },
      { outcome: null, usd: '3', m365_credits: '5', m365_unpriced_credits: '5', m365_unpriced_months: ['2026-10', '2026-11'] },
    ])
    const res = await fetchCostOfPursuit(t as never, FRAME, null)
    expect(res.rows.map((r) => [r.outcome, r.pursuits, r.usageUsd])).toEqual([['won', 1, 500], ['lost', 1, 7], ['withdrawn', 0, 0], ['open', 1, 3]])
    expect(res.dollarsIncomplete).toBe('dollars incomplete: no credit price for 2026-10, 2026-11')
  })
})

describe('fetchCostOfPursuitForYear', () => {
  it('answers no completed day, with no read, before the first day of the year has settled', async () => {
    const t = tx([])
    const res = await fetchCostOfPursuitForYear(t as never, resolveFinancialCalendar('2026-07-01', 7), '2026-06-30', null)
    expect(res.noCompletedDay).toBe(true)
    expect(res.rows.every((r) => r.pursuits === 0)).toBe(true)
    expect(t.seen).toHaveLength(0)
  })
})
