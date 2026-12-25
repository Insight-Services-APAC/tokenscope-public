import { describe, it, expect } from 'vitest'
import { byStanding, projectRow, projectsTotal, type ProjectClock } from '../../../app/components/projects/list/model'
import { projectCard as card } from '../../helpers/project-card'

const clock: ProjectClock = { today: '2026-08-15', settled: '2026-08-14', daysInMonth: 31, lastMonth: null }
const last: ProjectClock = { ...clock, lastMonth: { last_day: '2026-07-31', days_in_month: 31 } }
const word = (over: Parameters<typeof card>[0], c = clock) => {
  const { standing } = projectRow(card(over), c)
  return standing.label ?? standing.state
}

describe('a project row’s month end is the server’s', () => {
  it('takes forecast_end_usd as sent, whatever the spend would project to', () => {
    expect(projectRow(card({ forecast_end_usd: '199.99' }), clock).forecast).toBe(199.99)
  })
  it('has none when the server sends null: no estimate of its own', () => {
    const row = projectRow(card({ forecast_end_usd: null }), clock)
    expect(row.forecast).toBeNull()
    expect(word({ forecast_end_usd: null })).toBe('Too early to say')
  })
  it('has none for last month', () => {
    expect(projectRow(card(), last).forecast).toBeNull()
    const rising = card({ velocity: { ...card().velocity, is_flagged: true } })
    expect(projectRow(rising, last).rising).toBe(false)
    expect(projectRow(rising, clock).rising).toBe(true)
  })
})

describe('where a project stands', () => {
  it('reads the server’s month end against the budget', () => {
    expect(word({ forecast_end_usd: '250.00' })).toBe('heading-over')
    expect(word({ forecast_end_usd: '180.00' })).toBe('on-budget')
    expect(word({ forecast_end_usd: '120.00' })).toBe('under')
    expect(word({ mtd_cost_usd: '300.00' })).toBe('over')
    expect(word({ allocation_usd: '0.00' })).toBe('No budget')
    expect(word({ ended: true })).toBe('Ended')
  })
  it('states no status for an incomplete or unpriced total, except over', () => {
    expect(word({ agent_incomplete: true, mtd_cost_usd: '300.00' })).toBe('Incomplete')
    expect(word({ lower_bound: true })).toBe('Incomplete')
    expect(word({ lower_bound: true, mtd_cost_usd: '250.00' })).toBe('over')
    expect(word({ agent_incomplete: true }, last)).toBe('Incomplete')
    expect(projectRow(card({ lower_bound: true }), clock).atLeast).toBe(true)
  })
  it('orders over first, then the rest by standing and code', () => {
    const rows = [
      card({ code: 'NS', mtd_cost_usd: '0.00', forecast_end_usd: null }),
      card({ code: 'OK' }),
      card({ code: 'INC', agent_incomplete: true }),
      card({ code: 'OVER', mtd_cost_usd: '250.00' }),
    ].map((c) => projectRow(c, clock))
    expect(rows.sort(byStanding).map((r) => r.card.code)).toEqual(['OVER', 'OK', 'INC', 'NS'])
  })
})

describe('the total across my projects', () => {
  const rows = (...cards: Parameters<typeof card>[0][]) => cards.map((c) => projectRow(card(c), clock))
  it('adds the server’s month ends, and has none when one is missing', () => {
    expect(projectsTotal(rows({}, { forecast_end_usd: '80.00' })).forecast).toBe(200)
    expect(projectsTotal(rows({}, { forecast_end_usd: null })).forecast).toBeNull()
  })
  it('keeps spend with no budget out of the figure set against budgets', () => {
    const t = projectsTotal(rows({}, { allocation_usd: '0.00', mtd_cost_usd: '10.00' }))
    expect(t).toMatchObject({ used: 60, budget: 200, unbudgeted: 10 })
  })
})

describe('the card’s days', () => {
  const days = (n: number) => Array.from({ length: n }, (_, i) => ({ day: `2026-08-${String(i + 1).padStart(2, '0')}`, cost_usd: '10.00' }))
  it('draws the settled days only when today carries nothing', () => {
    const row = projectRow(card({ spark: days(1) }), clock)
    expect(row.days).toHaveLength(14)
    expect(row.days[13]).toBe(0)
    expect(row.partialLast).toBe(false)
  })
  it('admits today when it carries spend, as the partial point', () => {
    const row = projectRow(card({ spark: days(15) }), clock)
    expect(row.days).toHaveLength(15)
    expect(row.partialLast).toBe(true)
  })
  it('closes on the first still-filling day as the one partial point, not a dip', () => {
    const spark = [...days(12), { day: '2026-08-13', cost_usd: '3.00' }]
    const row = projectRow(card({ spark, agent_still_filling: ['2026-08-13', '2026-08-14'] }), clock)
    expect(row.days).toHaveLength(13)
    expect(row.partialLast).toBe(true)
  })
})
