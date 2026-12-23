// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import BudgetByTool from '../../../app/components/ai-budget/BudgetByTool.vue'
import BudgetByUnit from '../../../app/components/ai-budget/BudgetByUnit.vue'
import BudgetOverview from '../../../app/components/ai-budget/BudgetOverview.vue'
import { spendText } from '../../../app/components/ai-budget/view-state'

const stubs = { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' }, BudgetChart: true } } }
const clock = { now: '2026-12-18T10:00:00Z', today: '2026-12-18', settled_through: '2026-12-15' }
const noForecast = { tool: 'openai', label: 'OpenAI Codex', estimated: false, status: 'none', reason: 'fewer-than-14-settled-days', settled_day_count: 3, settled_through: null, daily_mean_usd: null, months: [], year_usd: null, basis_current: '', basis_later: '', incomplete: [] }

describe('spendText', () => {
  it('is Unknown, at least, or the whole-dollar amount', () => {
    expect(spendText(null, true)).toBe('Unknown')
    expect(spendText(0, true)).toBe('Unknown')
    expect(spendText(0.4, true)).toBe('at least $0.40')
    expect(spendText(1234.9, true)).toBe('at least $1,234')
    expect(spendText(1234.9)).toBe('$1,235')
    expect(spendText(1234.9, 'may-fall')).toBe('$1,235 (incomplete)')
  })
})

describe('AI budget, By tool, with a read OpenAI bill', () => {
  const panel = (over: Record<string, unknown>) => ({
    tool: 'openai', label: 'OpenAI Codex', shape: 'metered', budget_year_usd: null, spent_year_usd: 412.3, no_bill: false, not_chargeable_note: null,
    forecast_year_usd: null, status: 'no-budget', over_by_usd: null, forecast: noForecast,
    month: { month: '2026-12', budget_usd: null, spent_usd: 412.3, days_left: 14 },
    chart: [{ month: '2026-11', spent_usd: null, budget_usd: null }, { month: '2026-12', spent_usd: 412.3, budget_usd: null }],
    ...over,
  })
  const footer = { company_budget_usd: null, tool_budgets_usd: 0, tools: [], difference_usd: null, direction: 'not-comparable', spent_usd: 412.3, forecast_usd: null, over_by_usd: null, left_out: [] }
  const mounted = (p: ReturnType<typeof panel>, foot: Record<string, unknown> = {}) =>
    mount(BudgetByTool, {
      props: { data: { view: 'by-tool', year: 2026, clock, selected_tool: null, panels: [p], footer: { ...footer, ...foot } } as never },
      ...stubs,
    })

  it('a bill with no prices is Unknown on the card, the month and the footer, and is not a missing bill', () => {
    const unknown = { month: '2026-12', budget_usd: null, spent_usd: null, spend_incomplete: true }
    const w = mounted(panel({ spent_year_usd: null, spend_incomplete: true, month: { ...unknown, days_left: 14 }, chart: [unknown] }), { spent_usd: null, spend_incomplete: true })
    expect(w.get('[data-testid="ai-budget-panel-spent-openai"]').text()).toBe('Unknown')
    expect(w.get('[data-testid="ai-budget-panel-month-openai"]').text()).toBe('Unknown')
    expect(w.get('[role="progressbar"]').attributes('aria-valuetext')).toBe('Unknown')
    expect(w.text()).toContain('Spent Unknown')
    expect(w.text()).not.toContain('No bill yet')
  })

  it('a partly priced bill says at least', () => {
    const w = mounted(panel({ spend_incomplete: true, month: { month: '2026-12', budget_usd: null, spent_usd: 412.3, spend_incomplete: true, days_left: 14 } }), { spend_incomplete: true })
    expect(w.get('[data-testid="ai-budget-panel-spent-openai"]').text()).toBe('at least $412')
    expect(w.get('[data-testid="ai-budget-panel-month-openai"]').text()).toBe('at least $412')
    expect(w.text()).toContain('Spent at least $412')
  })

  it('a bill read with no prices all year keeps the indicative figure and does not say that no bill is connected', () => {
    const note = "OpenAI's bill is read, but it has no prices yet."
    const w = mounted(panel({ shape: 'indicative-usage', indicative: true, codex: { indicative_usd: 4.5, unpriced_months: [], bill_unpriced: true, note }, spent_year_usd: 4.5 }))
    expect(w.text()).toContain('Bill read, no prices yet')
    expect(w.get('[data-testid="ai-budget-codex-note"]').text()).toBe(note)
    expect(w.text()).not.toMatch(/no( openai)? bill/i)
  })
})

describe('AI budget, Overview, with a read OpenAI bill', () => {
  const summary = (spent: number | null, incomplete: boolean) => {
    const f = incomplete ? { spend_incomplete: true } : {}
    return {
      view: 'overview', year: 2026, clock, lens: 'billed', consumption_note: 'n', settle_rule: 'r', budget: { set: true, year_usd: 4800, months_usd: [] },
      spent: { billed_usd: spent, microsoft_estimated_usd: null, codex_indicative_usd: null, total_usd: spent, ...f, includes_estimate: false, by_tool: [] },
      month: { month: '2026-12', budget_usd: 400, spent_usd: spent, ...f, forecast_usd: null, days_left: 14 },
      months: [{ month: '2026-12', state: 'current', budget_usd: 400, anthropic_usd: null, github_usd: null, microsoft_usd: null, openai_usd: spent, spent_usd: spent, ...f, forecast_usd: null }],
      chart: { days: [], forecast: [], notes: [] }, forecast: { year_usd: null, months: [], included: [], excluded: [], incomplete: [] },
      tools: [{ tool: 'openai', label: 'OpenAI Codex', estimated: false, budget_year_usd: null, spent_usd: spent, ...f, no_bill: false, forecast_year_usd: null, status: 'no-budget', over_by_usd: null, settled_through: null }],
      codex: null, company_status: { status: 'incomplete', over_by_usd: null }, drivers: [], drivers_unchecked: false, unsettled_days: [], incomplete: [],
      kind_of_work: { month: '2026-12', lens: 'usage', note: 'n', total_usd: 0, rows: [] }, selected_tool: null,
    }
  }

  it.each([
    [412.3, false, '$412'],
    [412.3, true, 'at least $412'],
    [null, true, 'Unknown'],
  ] as const)('%s, incomplete %s, reads %s everywhere', (usd, incomplete, words) => {
    const w = mount(BudgetOverview, { props: { data: summary(usd, incomplete) as never, canSetBudgets: false }, ...stubs })
    for (const id of ['ai-budget-spent', 'ai-budget-month-spent', 'ai-budget-tool-spent-openai', 'ai-budget-codex-month-2026-12']) {
      expect(w.get(`[data-testid="${id}"]`).text(), id).toBe(words)
    }
    expect(w.text()).toContain('OpenAI (billed)')
    expect(w.text()).not.toContain('OpenAI Codex (indicative')
  })
})

describe('AI budget, months before OpenAI\'s bill was read', () => {
  it('a month with Codex usage is Unknown and one without is a dash', () => {
    const month = (m: string, over: object) => ({ month: m, state: 'billed', budget_usd: 400, anthropic_usd: 10, github_usd: null, microsoft_usd: null, openai_usd: null, spent_usd: 10, forecast_usd: 10, ...over })
    const base = {
      view: 'overview', year: 2026, clock, lens: 'billed', consumption_note: 'n', settle_rule: 'r', budget: { set: true, year_usd: 4800, months_usd: [] },
      spent: { billed_usd: 32, microsoft_estimated_usd: null, codex_indicative_usd: null, total_usd: 32, spend_incomplete: true, includes_estimate: false, by_tool: [] },
      month: { month: '2026-12', budget_usd: 400, spent_usd: 12, forecast_usd: null, days_left: 14 },
      months: [month('2026-10', {}), month('2026-11', { spend_incomplete: true })],
      chart: { days: [], forecast: [], notes: [] }, forecast: { year_usd: null, months: [], included: [], excluded: [], incomplete: [] },
      tools: [], codex: null, openai_bill_from: '2026-12', company_status: { status: 'incomplete', over_by_usd: null }, drivers: [], drivers_unchecked: false, unsettled_days: [], incomplete: [],
      kind_of_work: { month: '2026-12', lens: 'usage', note: 'n', total_usd: 0, rows: [] }, selected_tool: null,
    }
    const w = mount(BudgetOverview, { props: { data: base as never, canSetBudgets: false }, ...stubs })
    expect(w.get('[data-testid="ai-budget-codex-month-2026-10"]').text()).toBe('–')
    expect(w.get('[data-testid="ai-budget-codex-month-2026-11"]').text()).toBe('Unknown')
    expect(w.get('[data-testid="ai-budget-spent"]').text()).toBe('at least $32')
  })
})

describe('AI budget, By unit, with a read OpenAI bill', () => {
  const unit = (over: Record<string, unknown>, fig: Record<string, unknown>) => ({
    unit_id: '9a1e0000-0000-4000-8000-000000000001', code: 'ex-a', name: 'Example unit', owners: [],
    figures: [{ tool: 'openai', label: 'OpenAI Codex', class: 'billed-homed', usd: 412.3, chargeable: false, unclassified_usd: 0, estimated: false, complete: false, ...fig }],
    billed_usd: 412.3, indicative_usd: 0, spent_usd: 412.3, spend_incomplete: true, own_budget_usd: null, project_budgets_usd: null, project_budgets_label: null,
    month_forecast_usd: null, status: 'no-budget', over_by_usd: null, ...over,
  })
  const text = (u: ReturnType<typeof unit>) =>
    mount(BudgetByUnit, {
      props: {
        data: {
          view: 'by-unit', year: 2026, period: { kind: 'year', month: null, from: '2026-01-01', to: '2027-01-01' }, clock, clamped_to_owned_units: false,
          copilot_mode: 'pool-utilisation', units: [u], unallocated: null, reconciliation: null, totals: null, incomplete: [], partial_months: [],
          microsoft_note: null, forecast_note: null, selected_unit: null,
        },
        fetchPeople: async () => Promise.reject(new Error('not used')),
      } as never,
      ...stubs,
    }).text()

  it('says at least or Unknown for OpenAI, and leaves an unfinished GitHub figure firm', () => {
    expect(text(unit({}, {})).match(/at least \$412/g)).toHaveLength(2)
    expect(text(unit({ billed_usd: null, spent_usd: null }, { usd: null })).match(/Unknown/g)).toHaveLength(2)
    expect(text(unit({ spend_incomplete: undefined }, { tool: 'github', label: 'GitHub Copilot', class: 'pooled' }))).not.toContain('at least')
  })
})
