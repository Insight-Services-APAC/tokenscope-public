import { describe, it, expect } from 'vitest'
import { composeChanges, endingProjects, sentenceOf, type UnitChangeFacts } from '../../../server/ai-budget/unit-changes'
import { parseChanges, changeKey } from '../../../shared/ai-budget/unit-changes'
import { AiBudgetUnitChangesQuery } from '../../../shared/schemas/ai-budget-views'
import type { UnitForecast } from '../../../shared/ai-budget/unit-forecast'
import type { UnitChangeSeriesMonth } from '../../../shared/ai-budget/unit-changes'

const UNIT = '9a1e0000-0000-4000-8000-0000000000c1'
const HARBOUR = '9a1e0000-0000-4000-8000-0000000000c2'
const NEXT = ['2026-12', '2027-01', '2027-02', '2027-03']
const OPUS = 'anthropic:claude-code/claude-opus-4'

function forecast(over: Partial<UnitForecast> = {}, base: (number | null)[] = [1500, 1500, 1500, 1500], budget: (number | null)[] = [1400, 1400, 1400, 1400]): UnitForecast {
  return {
    unitId: UNIT,
    month: { month: '2026-11', today: '2026-11-20', settledThrough: '2026-11-17', budgetUsd: 1400, spentUsd: 900, forecastUsd: 1500, passesBudgetOn: null, byTool: [] },
    daily: { days: [], lastMonthCumulative: [] },
    months: {
      past: ['2026-07', '2026-08', '2026-09', '2026-10'].map((month) => ({ month, actualUsd: 1500, budgetUsd: null })),
      next: NEXT.map((month, i) => ({ month, baseForecastUsd: base[i]!, budgetUsd: budget[i]! })),
    },
    modelMix: {
      window: { from: '2026-08-01', to: '2026-11-01' }, windowMonths: 3, totalUsd: 900, frontierUsd: 450, frontierMonthlyUsd: 150, frontierShare: 0.5,
      topFrontierModel: 'claude-opus-4', pricedFrontierUsd: 450, cheaperModelPriceRatio: 0.2, frontierGaps: { [OPUS]: 0.8 }, ratioMethod: 'rate card', notPriced: null, rows: [],
    },
    typicalPerActivePersonUsd: [{ tool: 'anthropic', medianUsd: 200, people: 3 }, { tool: 'github', medianUsd: 50, people: 2 }],
    incomplete: [],
    ...over,
  }
}

const facts = (over: Partial<UnitChangeFacts> = {}): UnitChangeFacts => ({
  unitName: 'Germany',
  frontierProjects: [{ name: 'Kestrel', managers: ['Mira Chen'] }, { name: 'Harbour', managers: ['Jo Park'] }],
  ending: [{ projectId: HARBOUR, name: 'Harbour', lastDay: '2027-01-31', monthlyUsd: 300, frontierSavingMonthlyUsd: 0 }],
  limit: null,
  ...over,
})

const compose = (chosen: string[], f = forecast(), fx = facts()) => composeChanges({ forecast: f, facts: fx, chosen: parseChanges(chosen.join(','))!, unitId: UNIT })
const withs = (r: ReturnType<typeof compose>) => r.series.slice(4).map((s) => s.withChangesUsd)

describe('parseChanges', () => {
  it('reads each kind and nothing else', () => {
    expect(parseChanges('')).toEqual([])
    expect(parseChanges(`model:50, end:${HARBOUR} ,people:github:20`)!.map(changeKey)).toEqual(['model:50', `end:${HARBOUR}`, 'people:github:20'])
  })

  it.each(['model:30', 'model:50,model:25', 'people:anthropic:10,people:github:10', 'people:microsoft:10', 'end:nope', `end:${HARBOUR},end:${HARBOUR}`, 'limit:150', 'a,b'])('refuses %s', (raw) => {
    expect(parseChanges(raw)).toBeNull()
  })
})

describe('the query schema', () => {
  it('takes a unit id and a change list, defaulting to none', () => {
    expect(AiBudgetUnitChangesQuery.parse({ unit: UNIT })).toEqual({ unit: UNIT, changes: [] })
    expect(AiBudgetUnitChangesQuery.parse({ unit: UNIT, changes: 'model:25' }).changes).toEqual([{ kind: 'model', share: 25 }])
  })

  it('refuses a missing unit and a bad list with a message naming the field', () => {
    expect(AiBudgetUnitChangesQuery.safeParse({}).success).toBe(false)
    const bad = AiBudgetUnitChangesQuery.safeParse({ unit: UNIT, changes: 'model:30' })
    expect(bad.success).toBe(false)
    expect(bad.error!.issues[0]!.path).toEqual(['changes'])
  })
})

describe('composeChanges: what each change is worth', () => {
  it('moves frontier work: 150 a month x 50% x (1 - 0.2) = 60 less, from the first forecast month', () => {
    const r = compose(['model:50'])
    const c = r.offers.find((o) => o.kind === 'model-share')!.choices.find((x) => x.value === 'model:50')!
    expect(c).toMatchObject({ monthlyUsd: -60, on: true })
    expect(withs(r)).toEqual([1440, 1440, 1440, 1440])
    expect(r.offers.find((o) => o.kind === 'model-share')!.choices.map((x) => x.monthlyUsd)).toEqual([-30, -60, -90])
  })

  it('names the managers of the two projects with the most frontier spend and says Copilot carries no model', () => {
    const o = compose([]).offers.find((x) => x.kind === 'model-share')!
    expect(o.who).toContain('Mira Chen (Kestrel)')
    expect(o.who).toContain('Jo Park (Harbour)')
    expect(o.detail).toContain('GitHub Copilot spend carries no model')
  })

  it('says a frontier project has no manager rather than inventing one', () => {
    const o = compose([], forecast(), facts({ frontierProjects: [{ name: 'Kestrel', managers: [] }] })).offers.find((x) => x.kind === 'model-share')!
    expect(o.who).toBe('Kestrel has no manager named; the Business Unit owner raises it with the teams.')
  })

  it('removes a project spend only in the months that start after its last day', () => {
    const r = compose([`end:${HARBOUR}`])
    expect(withs(r)).toEqual([1500, 1500, 1200, 1200])
    const o = r.offers.find((x) => x.kind === 'project-end')!
    expect(o).toMatchObject({ title: 'Harbour ends on 31 Jan 2027', fromMonth: '2027-02', who: "Already in the project's dates." })
  })

  it('a model share is worked out on the frontier spend a project end has not already removed', () => {
    const ending = [{ projectId: HARBOUR, name: 'Harbour', lastDay: '2027-01-31', monthlyUsd: 300, frontierSavingMonthlyUsd: 80 }]
    const r = compose(['model:50', `end:${HARBOUR}`], forecast(), facts({ ending }))
    expect(withs(r)).toEqual([1440, 1440, 1180, 1180])
  })

  it('a project end takes its own models with it: ending the project holding all the priced work leaves no model-share cut', () => {
    const cells = (model: string, usd: number) => ({ tool: 'claude-code', model, usd: String(usd) })
    const row = (frontier: { tool: string; model: string; usd: string }[]) => [{ id: HARBOUR, name: 'Harbour', last_day: '2027-01-31', usd: '900', frontier_cells: frontier }]
    const gaps = { [OPUS]: 0.4 }
    const mixed = forecast()
    mixed.modelMix = { ...mixed.modelMix!, frontierUsd: 300, frontierMonthlyUsd: 100, pricedFrontierUsd: 150, cheaperModelPriceRatio: 0.6, frontierGaps: gaps }
    expect(compose(['model:50'], mixed).offers.find((o) => o.kind === 'model-share')!.choices.find((c) => c.value === 'model:50')!.monthlyUsd).toBe(-10)

    const holdsPriced = endingProjects(row([cells('claude-opus-4', 150)]), gaps)
    expect(holdsPriced[0]).toMatchObject({ monthlyUsd: 300, frontierSavingMonthlyUsd: 20 })
    expect(withs(compose(['model:50', `end:${HARBOUR}`], mixed, facts({ ending: holdsPriced })))).toEqual([1490, 1490, 1200, 1200])

    const holdsUnpriced = endingProjects(row([cells('claude-opus-9', 150)]), gaps)
    expect(holdsUnpriced[0]!.frontierSavingMonthlyUsd).toBe(0)
    expect(withs(compose(['model:50', `end:${HARBOUR}`], mixed, facts({ ending: holdsUnpriced })))).toEqual([1490, 1490, 1190, 1190])
  })

  it('a project whose last day is the first of a month still spends that month', () => {
    const r = compose([`end:${HARBOUR}`], forecast(), facts({ ending: [{ projectId: HARBOUR, name: 'Harbour', lastDay: '2027-02-01', monthlyUsd: 300, frontierSavingMonthlyUsd: 0 }] }))
    expect(withs(r)).toEqual([1500, 1500, 1500, 1200])
  })

  it('a project ending at 1 Mar 00:00 has 28 Feb as its last day: labelled so, its spend gone from March', () => {
    const r = compose([`end:${HARBOUR}`], forecast(), facts({ ending: [{ projectId: HARBOUR, name: 'Harbour', lastDay: '2027-02-28', monthlyUsd: 300, frontierSavingMonthlyUsd: 0 }] }))
    expect(withs(r)).toEqual([1500, 1500, 1500, 1200])
    expect(r.offers.find((x) => x.kind === 'project-end')).toMatchObject({ title: 'Harbour ends on 28 Feb 2027', fromMonth: '2027-03' })
  })

  it('a project that ends after the last forecast month is not offered', () => {
    const o = compose([], forecast(), facts({ ending: [{ projectId: HARBOUR, name: 'Harbour', lastDay: '2027-03-15', monthlyUsd: 300, frontierSavingMonthlyUsd: 0 }] })).offers
    expect(o.some((x) => x.kind === 'project-end')).toBe(false)
  })

  it('adds N people at the median spend per active person of the tool chosen, for every forecast month', () => {
    const r = compose(['people:github:40'])
    const o = r.offers.find((x) => x.kind === 'more-people')!
    expect(o.choices.find((c) => c.value === 'people:github:40')).toMatchObject({ monthlyUsd: 2000, on: true })
    expect(o.choices.find((c) => c.value === 'people:anthropic:10')!.monthlyUsd).toBe(2000)
    expect(withs(r)).toEqual([3500, 3500, 3500, 3500])
    expect(o.who).toBe('The Business Unit owner.')
  })

  it('offers people only for a tool the unit has active people on', () => {
    const o = compose([], forecast({ typicalPerActivePersonUsd: [{ tool: 'github', medianUsd: 50, people: 2 }] })).offers.find((x) => x.kind === 'more-people')!
    expect(o.choices.every((c) => c.value.startsWith('people:github:'))).toBe(true)
    const none = compose([], forecast({ typicalPerActivePersonUsd: [] })).offers.find((x) => x.kind === 'more-people')!
    expect(none.choices).toEqual([])
    expect(none.unavailable).toMatch(/No one in this Business Unit was active/)
  })

  it('adds the changes together and never takes a month below zero', () => {
    const r = compose(['model:75', `end:${HARBOUR}`], forecast({}, [100, 100, 100, 100]))
    expect(withs(r)).toEqual([10, 10, 0, 0])
  })

  it('drops a change that is not on offer and does not apply it', () => {
    const r = compose([`end:${UNIT}`, 'model:50'])
    expect(r.applied).toEqual(['model:50'])
  })

  it('leaves the model change unavailable, with the reason, when no frontier work ran', () => {
    const o = compose([], forecast({ modelMix: null })).offers.find((x) => x.kind === 'model-share')!
    expect(o.unavailable).toBe('No Claude work in the last 3 complete months.')
    expect(o.choices).toEqual([])
  })

  const mixOf = (over: Partial<NonNullable<UnitForecast['modelMix']>>) => forecast({ modelMix: { ...forecast().modelMix!, ...over } })

  it('claims no saving, and says why, when no frontier model has a rate line', () => {
    const notPriced = 'Not priced: no rate line for claude-opus-4'
    const o = compose(['model:50'], mixOf({ pricedFrontierUsd: 0, cheaperModelPriceRatio: null, notPriced })).offers.find((x) => x.kind === 'model-share')!
    expect(o.unavailable).toBe(notPriced)
    expect(o.choices).toEqual([])
  })

  it('moves frontier work at its priced share only, and names the unpriced spend', () => {
    const r = compose(['model:50'], mixOf({ pricedFrontierUsd: 150 }))
    const o = r.offers.find((x) => x.kind === 'model-share')!
    expect(o.choices.find((x) => x.value === 'model:50')!.monthlyUsd).toBe(-20)
    expect(o.detail).toContain('$100 a month of it is on models with no rate line, not counted.')
    expect(withs(r)).toEqual([1480, 1480, 1480, 1480])
  })
})

describe('composeChanges: the Microsoft limit', () => {
  const limit: UnitChangeFacts['limit'] = { month: '2026-10', people: 40, caps: [{ capUsd: 100, people: 12, worthUsd: 900 }, { capUsd: 150, people: 5, worthUsd: 0 }] }

  it('lists each cap with its worth and the people who would reach it, outside the bars', () => {
    const r = compose([], forecast(), facts({ limit }))
    const o = r.offers.find((x) => x.kind === 'microsoft-limit')!
    expect(o.inBars).toBe(false)
    expect(o.who).toBe("Set in Microsoft's admin centre.")
    expect(o.choices.map((c) => [c.value, c.monthlyUsd, c.people, c.on])).toEqual([['limit:100', -900, 12, false], ['limit:150', 0, 5, false]])
    expect(Object.is(o.choices[1]!.monthlyUsd, 0)).toBe(true)
    expect(o.detail).toContain('does not move the bars')
    expect(withs(r)).toEqual([1500, 1500, 1500, 1500])
  })

  it('is absent when there is nothing to say and says so when the credit has no price', () => {
    expect(compose([]).offers.some((x) => x.kind === 'microsoft-limit')).toBe(false)
    const o = compose([], forecast(), facts({ limit: 'unpriced' })).offers.find((x) => x.kind === 'microsoft-limit')!
    expect(o.choices).toEqual([])
    expect(o.unavailable).toMatch(/No credit price/)
  })
})

const month = (m: string, base: number | null, withC: number | null, budget: number | null): UnitChangeSeriesMonth => ({ month: m, kind: 'forecast', actualUsd: null, baseUsd: base, withChangesUsd: withC, budgetUsd: budget })

describe('the sentence', () => {
  const over = [month('2026-12', 160, 160, 100), month('2027-01', 170, 170, 100), month('2027-02', 190, 190, 100), month('2027-03', 224, 224, 100)]

  it('over every month: names the last month and the peak', () => {
    expect(sentenceOf('Germany', over, false, null)).toBe('Without change Germany runs over budget every month to Mar, by $124 in Mar. Switch on a change to see what it does.')
  })

  it('over in some months: lists them and names the peak', () => {
    const some = [month('2026-12', 90, 90, 100), month('2027-01', 130, 130, 100), month('2027-02', 90, 90, 100), month('2027-03', 120, 120, 100)]
    expect(sentenceOf('Germany', some, false, null)).toMatch(/^Without change Germany runs over budget in Jan and Mar, by \$30 in Jan\./)
  })

  it('inside the budget in every month', () => {
    const inside = [month('2026-12', 90, 90, 100), month('2027-01', 80, 80, 100), month('2027-02', 90, 90, 100), month('2027-03', 70, 70, 100)]
    expect(sentenceOf('Germany', inside, false, null)).toBe('Without change Germany stays inside its budget to Mar. Switch on a change to see what it does.')
  })

  it('changes that bring it near the budget name the month and the gap', () => {
    const on = [month('2026-12', 160, 160, 100), month('2027-01', 170, 170, 100), month('2027-02', 190, 102, 100), month('2027-03', 224, 102, 100)]
    expect(sentenceOf('Germany', on, true, null)).toMatch(/The changes switched on bring it to within \$2 of its budget from Feb\.$/)
  })

  it('changes that bring it inside say from when', () => {
    const on = [month('2026-12', 160, 160, 100), month('2027-01', 170, 170, 100), month('2027-02', 190, 90, 100), month('2027-03', 224, 90, 100)]
    expect(sentenceOf('Germany', on, true, null)).toMatch(/The changes switched on keep it inside its budget from Feb\.$/)
  })

  it('changes that make no difference, or make it worse, say they do not bring it back', () => {
    const worse = over.map((m) => ({ ...m, withChangesUsd: (m.baseUsd as number) + 50 }))
    expect(sentenceOf('Germany', worse, true, null)).toMatch(/do not bring it back inside its budget\.$/)
  })

  it('changes that take a unit inside its budget over it say so', () => {
    const inside = [month('2026-12', 90, 90, 100), month('2027-01', 80, 150, 100), month('2027-02', 90, 160, 100), month('2027-03', 70, 140, 100)]
    expect(sentenceOf('Germany', inside, true, null)).toMatch(/Without change Germany stays inside its budget to Mar\. The changes switched on take it over budget from Jan, by up to \$60 a month\.$/)
  })

  it('a budget for only some months limits the claim to those months and says so', () => {
    const some = [month('2026-12', 90, 90, 100), month('2027-01', 80, 80, null), month('2027-02', 90, 90, null), month('2027-03', 70, 70, null)]
    expect(sentenceOf('Germany', some, false, null)).toBe('Without change Germany stays inside its budget to Dec. Only 1 of the 4 months have a budget. Switch on a change to see what it does.')
  })

  it('a unit with no budget gives the monthly figure instead of a gap', () => {
    const none = over.map((m) => ({ ...m, budgetUsd: null }))
    expect(sentenceOf('Germany', none, false, null)).toBe('Germany has no monthly budget to compare with. Without change it runs about $186 a month to Mar. Switch on a change to see what it does.')
    expect(sentenceOf('Germany', none.map((m) => ({ ...m, withChangesUsd: 100 })), true, null)).toMatch(/With the changes switched on, about \$100 a month\.$/)
  })

  it('no forecast says why', () => {
    expect(sentenceOf('Germany', over, false, 'Claude has 9 settled, complete days; 14 are needed.')).toBe('There is no forecast for Germany yet. Claude has 9 settled, complete days; 14 are needed.')
  })

  it('composeChanges words the no-forecast case from the forecast reason', () => {
    const none = [null, null, null, null]
    const r = compose([], forecast({ incomplete: [{ tool: 'anthropic', kind: 'too-few-settled-days', reason: 'Claude has 9 settled, complete days; 14 are needed.' }] }, none))
    expect(r.forecast).toEqual({ available: false, reason: 'Claude has 9 settled, complete days; 14 are needed.' })
    expect(r.sentence).toBe('There is no forecast for Germany yet. Claude has 9 settled, complete days; 14 are needed.')
    expect(withs(r)).toEqual([null, null, null, null])
  })
})
