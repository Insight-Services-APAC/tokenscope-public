// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import BudgetUnitChanges from '../../../app/components/ai-budget/BudgetUnitChanges.vue'
import type { UnitChanges } from '../../../shared/ai-budget/unit-changes'

const UNIT = '9a1e0000-0000-4000-8000-0000000000d1'

const series = (anyOn: boolean): UnitChanges['series'] => [
  ...['2026-07', '2026-08', '2026-09', '2026-10'].map((month) => ({ month, kind: 'actual' as const, actualUsd: 1500, baseUsd: null, withChangesUsd: null, budgetUsd: null })),
  ...['2026-12', '2027-01', '2027-02', '2027-03'].map((month) => ({ month, kind: 'forecast' as const, actualUsd: null, baseUsd: 1600, withChangesUsd: anyOn ? 1500 : 1600, budgetUsd: 1400 })),
]

const body = (chosen: string[]): UnitChanges => ({
  unit: { id: UNIT, name: 'Germany' },
  month: '2026-11',
  today: '2026-11-20',
  sentence: chosen.length ? 'Without change Germany runs over budget every month to Mar, by $200 in Mar. The changes switched on bring it to within $100 of its budget from Dec.' : 'Without change Germany runs over budget every month to Mar, by $200 in Mar. Switch on a change to see what it does.',
  forecast: { available: true, reason: null },
  series: series(chosen.length > 0),
  offers: [
    {
      key: 'model-share', kind: 'model-share', title: 'Move work to a cheaper model', detail: 'Claude only: GitHub Copilot spend carries no model, so it is not in this figure.',
      who: 'The managers of the projects with the most frontier-model spend: Mira Chen (Kestrel).', fromMonth: '2026-12', inBars: true, unavailable: null,
      choices: [25, 50].map((s) => ({ value: `model:${s}`, label: `${s}% of frontier-model work`, monthlyUsd: -s * 2, people: null, on: chosen.includes(`model:${s}`) })),
    },
    {
      key: 'microsoft-limit', kind: 'microsoft-limit', title: 'A Microsoft limit per person', detail: 'Not in this budget line.', who: "Set in Microsoft's admin centre.",
      fromMonth: null, inBars: false, unavailable: null,
      choices: [{ value: 'limit:150', label: '$150 a person', monthlyUsd: -50, people: 1, on: false }],
    },
  ],
  applied: chosen,
  anyOn: chosen.length > 0,
  note: 'Forecasts are estimates from recent usage. Trying a change here changes nothing in the product or at Microsoft.',
})

let calls: { url: string; query: Record<string, string> }[]
let respond: (query: Record<string, string>) => unknown
const live: { unmount: () => void }[] = []

beforeEach(() => {
  calls = []
  respond = (q) => body(q.changes ? q.changes.split(',') : [])
  vi.stubGlobal('$fetch', async (url: string, opts: { query: Record<string, string> }) => {
    calls.push({ url, query: opts.query })
    const r = respond(opts.query)
    if (r instanceof Error) throw r
    return r
  })
})
afterEach(() => {
  for (const w of live.splice(0)) w.unmount()
  vi.unstubAllGlobals()
})

function mountIt() {
  const w = mount(BudgetUnitChanges, { props: { unitId: UNIT, unitName: 'Germany' } })
  live.push(w)
  return w
}

describe('What could we change?', () => {
  it('asks the server for the unit with no changes, then shows the server sentence above the chart', async () => {
    const w = mountIt()
    expect(w.find('[data-testid="ai-budget-unit-changes-loading"]').exists()).toBe(true)
    await flushPromises()
    expect(calls).toEqual([{ url: '/api/v1/ai-budget/unit-changes', query: { unit: UNIT } }])
    expect(w.get('[data-testid="ai-budget-unit-changes-sentence"]').text()).toBe(body([]).sentence)
    expect(w.find('[data-testid="ai-budget-unit-changes-bar-2026-12-base"]').exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-unit-changes-bar-2026-12-with"]').exists()).toBe(false)
  })

  it('says what trying a change does not do', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-unit-changes-note"]').text()).toContain('changes nothing in the product or at Microsoft')
  })

  it('switching a change on asks the server again with that change, and draws the second bar', async () => {
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="ai-budget-unit-change-choice-model:50"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.query).toEqual({ unit: UNIT, changes: 'model:50' })
    expect(w.get('[data-testid="ai-budget-unit-change-choice-model:50"]').attributes('aria-pressed')).toBe('true')
    expect(w.get('[data-testid="ai-budget-unit-changes-sentence"]').text()).toContain('The changes switched on bring it to within $100')
    expect(w.find('[data-testid="ai-budget-unit-changes-bar-2026-12-with"]').exists()).toBe(true)
  })

  it('choosing another share replaces the first; choosing the same one again switches it off', async () => {
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="ai-budget-unit-change-choice-model:25"]').trigger('click')
    await flushPromises()
    await w.get('[data-testid="ai-budget-unit-change-choice-model:50"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.query.changes).toBe('model:50')
    await w.get('[data-testid="ai-budget-unit-change-choice-model:50"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.query).toEqual({ unit: UNIT })
  })

  it('shows the Microsoft limit as figures to read, with no button, and who sets it', async () => {
    const w = mountIt()
    await flushPromises()
    const card = w.get('[data-testid="ai-budget-unit-change-microsoft-limit"]')
    expect(card.find('button').exists()).toBe(false)
    expect(card.text()).toContain('$150 a person')
    expect(card.text()).toContain('1 person would reach it')
    expect(card.text()).toContain("Set in Microsoft's admin centre.")
  })

  it('gives the chart a sentence for a label and a table of the same figures', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('svg[role="img"]').attributes('aria-label')).toContain(body([]).sentence)
    expect(w.findAll('[data-testid="ai-budget-unit-changes-table"] tbody tr')).toHaveLength(8)
  })

  it('says why a change is unavailable instead of drawing buttons', async () => {
    respond = () => {
      const b = body([])
      b.offers[0] = { ...b.offers[0]!, choices: [], unavailable: 'No frontier-model Claude work in the last 3 complete months.' }
      return b
    }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-unit-change-model-share-unavailable"]').text()).toContain('No frontier-model Claude work')
  })

  it('shows an error with a retry', async () => {
    respond = () => Object.assign(new Error('boom'), { statusCode: 500 })
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('the what-ifs')
    respond = (q) => body(q.changes ? q.changes.split(',') : [])
    const retry = w.findAll('button').find((b) => /try again|retry/i.test(b.text()))
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-unit-changes-sentence"]').exists()).toBe(true)
  })

  it('shows the not-available state for a 404', async () => {
    respond = () => Object.assign(new Error('nope'), { statusCode: 404 })
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-unit-changes-unavailable"]').exists()).toBe(true)
  })

  it('a forecast that cannot be made shows the sentence with the reason and no bars for the future', async () => {
    respond = () => {
      const b = body([])
      b.sentence = 'There is no forecast for Germany yet. Claude has 9 settled, complete days; 14 are needed.'
      b.forecast = { available: false, reason: 'Claude has 9 settled, complete days; 14 are needed.' }
      b.series = b.series.map((m) => ({ ...m, baseUsd: null, withChangesUsd: null }))
      return b
    }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-unit-changes-sentence"]').text()).toContain('14 are needed')
    expect(w.find('[data-testid="ai-budget-unit-changes-bar-2026-12-base"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-unit-changes-bar-2026-10-actual"]').exists()).toBe(true)
  })
})
