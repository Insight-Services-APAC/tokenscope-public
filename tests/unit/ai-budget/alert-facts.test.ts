import { describe, it, expect } from 'vitest'
import { budgetAlertFactsOf, unusedSeatsFactOf } from '../../../server/ai-budget/alert-facts'
import type { UnitRow } from '../../../shared/ai-budget/types'

const run = (tool: 'anthropic' | 'github', over: { year?: number | null; incomplete?: string[] } = {}) =>
  ({
    tool,
    incomplete: over.incomplete ?? [],
    forecast: { year_usd: over.year === undefined ? 1200 : over.year },
  }) as never

const company = (over: Partial<{ excluded: unknown[]; incomplete: string[] }> = {}) =>
  ({ year_usd: 2400, excluded: [], incomplete: [], ...over }) as never

const unit = (over: Partial<UnitRow> = {}): UnitRow =>
  ({ unit_id: 'u1', name: 'Unit', own_budget_usd: 100, spent_usd: 150, status: 'over', ...over }) as UnitRow

const facts = (a: { runs: unknown[]; company: unknown; units?: UnitRow[] }) =>
  budgetAlertFactsOf({
    ctx: { runs: a.runs as never, company: a.company as never, github: null },
    units: a.units ?? [unit()],
    companyBudget: 1000,
    toolBudgetOf: () => 500,
  })

describe('budget alert facts use complete inputs only', () => {
  it('complete inputs: tool, company and unit facts are all present', () => {
    const f = facts({ runs: [run('anthropic'), run('github')], company: company() })
    expect(f.tools?.map((t) => t.tool)).toEqual(['anthropic', 'github'])
    expect(f.company).toEqual({ forecastYearCents: 240000, budgetYearCents: 100000 })
    expect(f.units).toHaveLength(1)
  })

  it('a tool with an incomplete input raises nothing, and the company forecast that rests on it neither', () => {
    const f = facts({ runs: [run('anthropic', { incomplete: ['1 day is not covered'] }), run('github')], company: company({ incomplete: ['1 day is not covered'] }) })
    expect(f.tools?.map((t) => t.tool)).toEqual(['github'])
    expect(f.company).toBeNull()
  })

  it('a company forecast that leaves a tool out is not an alert', () => {
    const f = facts({ runs: [run('anthropic'), run('github', { year: null })], company: company({ excluded: [{ tool: 'github' }] }) })
    expect(f.company).toBeNull()
    expect(f.tools?.map((t) => t.tool)).toEqual(['anthropic'])
  })

  it('a unit whose figures are incomplete, or that has no budget of its own, is left out', () => {
    const f = facts({
      runs: [run('anthropic')],
      company: company(),
      units: [unit(), unit({ unit_id: 'u2', status: 'incomplete' }), unit({ unit_id: 'u3', own_budget_usd: null, status: 'no-budget' })],
    })
    expect(f.units?.map((u) => u.unitId)).toEqual(['u1'])
  })
})

describe('unused-seat fact covers both seat-based tools and never reads a missing price as $0', () => {
  const gh = (over: { count?: number; usd?: number; priced?: boolean } = {}) =>
    ({
      unused: {
        unusedCount: over.count ?? 0,
        unusedMonthlyCostUsd: over.usd ?? 0,
        unused: Array.from({ length: over.count ?? 0 }, () => ({ monthlyCostUsd: over.priced === false ? null : 39 })),
      },
    }) as never
  const ms = (seats: { idle: number | null; idleMonthlyUsd: number | null } | null) => ({ month: { seats } }) as never

  it('Microsoft idle seats alert when GitHub has none, and the two add up when both have some', () => {
    expect(unusedSeatsFactOf({ github: gh(), microsoft: ms({ idle: 4, idleMonthlyUsd: 120 }) })).toEqual({ count: 4, monthlyCostCents: 12000 })
    expect(unusedSeatsFactOf({ github: gh({ count: 2, usd: 78 }), microsoft: ms({ idle: 4, idleMonthlyUsd: 120 }) })).toEqual({ count: 6, monthlyCostCents: 19800 })
  })

  it('a tool whose switch is off contributes nothing', () => {
    expect(unusedSeatsFactOf({ github: gh({ count: 2, usd: 78 }), microsoft: null })).toEqual({ count: 2, monthlyCostCents: 7800 })
    expect(unusedSeatsFactOf({ github: null, microsoft: null })).toBeNull()
  })

  it('an unpriced GitHub seat, an unknown Microsoft idle count or an unpriced Microsoft idle seat withholds the fact', () => {
    expect(unusedSeatsFactOf({ github: gh({ count: 2, usd: 0, priced: false }), microsoft: null })).toBeUndefined()
    expect(unusedSeatsFactOf({ github: gh(), microsoft: ms({ idle: null, idleMonthlyUsd: null }) })).toBeUndefined()
    expect(unusedSeatsFactOf({ github: gh(), microsoft: ms({ idle: 3, idleMonthlyUsd: null }) })).toBeUndefined()
    expect(unusedSeatsFactOf({ github: gh(), microsoft: ms(null) })).toBeUndefined()
  })

  it('an unknown input leaves the unusedSeats key out of the alert facts, so the open alert is neither raised nor cleared', () => {
    const base = { runs: [run('anthropic')], company: company(), github: null }
    const unknown = budgetAlertFactsOf({ ctx: { ...base, microsoft: { month: { seats: { idle: null, idleMonthlyUsd: null } } } } as never, units: [], companyBudget: 1, toolBudgetOf: () => 1 })
    expect('unusedSeats' in unknown).toBe(false)
    const none = budgetAlertFactsOf({ ctx: base as never, units: [], companyBudget: 1, toolBudgetOf: () => 1 })
    expect(none.unusedSeats).toBeNull()
  })

  it('an estimated Microsoft idle count is flagged; an exact one is not', () => {
    const est = { idle: 4, idleMonthlyUsd: 120, idleIsEstimate: true }
    expect(unusedSeatsFactOf({ github: gh(), microsoft: { month: { seats: est } } as never })).toEqual({ count: 4, monthlyCostCents: 12000, estimated: true })
    expect(unusedSeatsFactOf({ github: gh(), microsoft: { month: { seats: { ...est, idleIsEstimate: false } } } as never })).toEqual({ count: 4, monthlyCostCents: 12000 })
  })
})
