// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import FinanceBillCompare from '../../../app/components/reporting/finance/FinanceBillCompare.vue'
import BudgetOverview from '../../../app/components/ai-budget/BudgetOverview.vue'
import FinancePanel from '../../../app/components/m365/FinancePanel.vue'
import DiagnosticsRow from '../../../app/components/m365/DiagnosticsRow.vue'

const BADGE = '[data-testid="m365-preview-badge"]'
const stubs = { global: { stubs: { NuxtLink: { template: '<a><slot /></a>' }, BudgetChart: true } } }

const microsoft = {
  countedCredits: 1200, countedUsd: 12, countedIncomplete: null, fundingUsd: 14, fundingIncomplete: [], gapUsd: 2, fundingCaughtUp: true, chargedUsd: 0 as const,
}
const check = (over: Record<string, unknown> = {}) => ({
  chargebackUsd: 0, billUsd: 0, deltaUsd: 0, matched: true, unsettled: false, copilotChargebackUsd: 0, copilotLanes: [], anthropicLanes: [], providers: [], ...over,
})

describe('Finance bill-vs-chargeback row', () => {
  it('carries the Preview API badge on the Microsoft row', () => {
    const w = mount(FinanceBillCompare, { props: { check: check({ microsoft }) as never, copilotPending: false }, ...stubs })
    const row = w.find('[data-testid="finance-compare-microsoft"]')
    expect(row.exists()).toBe(true)
    expect(row.find(BADGE).exists()).toBe(true)
  })

  it('shows no badge on the providers that are not previews', () => {
    const w = mount(
      FinanceBillCompare,
      { props: { check: check({ chargebackUsd: 100, billUsd: 100, providers: [{ provider: 'anthropic', billUsd: 100, unsettled: false }] }) as never, copilotPending: false }, ...stubs },
    )
    expect(w.find('[data-testid="finance-compare-microsoft"]').exists()).toBe(false)
    expect(w.find(BADGE).exists()).toBe(false)
  })
})

const tool = (key: string, label: string) => ({
  tool: key, label, estimated: key === 'microsoft', budget_year_usd: 1000, spent_usd: 500, no_bill: false, forecast_year_usd: 900, status: 'on-track', over_by_usd: null, settled_through: '2026-10-26',
})
const summary = (ms: boolean) => ({
  view: 'overview', year: 2026, clock: { now: '2026-10-29T10:00:00Z', today: '2026-10-29', settled_through: '2026-10-26' }, lens: 'billed',
  consumption_note: 'n', settle_rule: 'r', budget: { set: true, year_usd: 4800, months_usd: [] },
  spent: { billed_usd: 300, microsoft_estimated_usd: ms ? 86 : null, total_usd: 386, includes_estimate: ms, by_tool: [] },
  month: { month: '2026-10', budget_usd: 420, spent_usd: 394, forecast_usd: 437, days_left: 3 },
  months: [{ month: '2026-10', state: 'current', budget_usd: 420, anthropic_usd: 1, github_usd: 2, microsoft_usd: ms ? 3 : null, spent_usd: 6, forecast_usd: 7 }],
  chart: { days: [], forecast: [], notes: [] },
  forecast: { year_usd: 4896, months: [], included: ['anthropic'], excluded: [], incomplete: [] },
  tools: ms ? [tool('anthropic', 'Claude'), tool('microsoft', 'Microsoft 365 Copilot')] : [tool('anthropic', 'Claude')],
  company_status: { status: 'on-track', over_by_usd: null }, drivers: [], drivers_unchecked: false, unsettled_days: [], incomplete: [],
  kind_of_work: { month: '2026-10', lens: 'usage', note: 'n', total_usd: 0, rows: [] }, selected_tool: null,
})

describe('AI budget Microsoft figures', () => {
  it('badges the spent line, the table column and the Microsoft tool card', () => {
    const w = mount(BudgetOverview, { props: { data: summary(true) as never, canSetBudgets: false }, ...stubs })
    expect(w.find('[data-testid="ai-budget-spent-split"]').find(BADGE).exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-month-table"]').find(BADGE).exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-tool-microsoft"]').find(BADGE).exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-tool-anthropic"]').find(BADGE).exists()).toBe(false)
  })

  it('badges nothing on the spent line or the cards when Microsoft is not in the figures', () => {
    const w = mount(BudgetOverview, { props: { data: summary(false) as never, canSetBudgets: false }, ...stubs })
    expect(w.find('[data-testid="ai-budget-spent-split"]').find(BADGE).exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-tool-status"]').find(BADGE).exists()).toBe(false)
  })
})

let replies: Record<string, { status: string; body?: unknown; code?: number }>
beforeEach(() => {
  replies = {}
  vi.stubGlobal('useLazyFetch', (url: string) => {
    if (url === '/api/v1/me/capabilities') return { data: ref({ features: ['m365-copilot'] }), error: ref(null), status: ref('success'), refresh: async () => {} }
    const r = replies[url] ?? { status: 'idle' }
    return {
      data: ref(r.body ?? null),
      error: ref(r.code ? { statusCode: r.code } : null),
      status: ref(r.status),
      refresh: async () => {},
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('Finance Microsoft card', () => {
  it('shows a loading state, not nothing, until the figures arrive', async () => {
    replies['/api/v1/m365/finance'] = { status: 'pending' }
    const w = mount(FinancePanel, { props: { month: '2026-11' }, ...stubs })
    await flushPromises()
    expect(w.find('[data-testid="m365-finance-loading"]').exists()).toBe(true)
    expect(w.find('[data-testid="m365-finance-loading"]').attributes('aria-busy')).toBe('true')
    expect(w.find('[data-testid="m365-finance"]').exists()).toBe(false)
  })

  it('keeps the loading state while a refresh is pending even with the previous figures in hand', async () => {
    replies['/api/v1/m365/finance'] = { status: 'pending', body: { connected: true, month: '2026-10' } }
    const w = mount(FinancePanel, { props: { month: '2026-11' }, ...stubs })
    await flushPromises()
    expect(w.find('[data-testid="m365-finance-loading"]').exists()).toBe(true)
  })

  it('replaces the loading state with the figures, and with the not-connected line once disconnected', async () => {
    replies['/api/v1/m365/finance'] = {
      status: 'success',
      body: { connected: false, month: '2026-11', days: [], services: [], serviceCredits: 0, missingDays: [], provisionalDays: [], funding: [], otherFundingClasses: [], chargeback: { credits: 0, usd: null, incomplete: ['Microsoft 365 is not connected'], repricedOn: null }, serviceMinusFunding: null, runout: null, balance: { day: null, prepaidRemaining: null }, seats: null, stale: [] },
    }
    const w = mount(FinancePanel, { props: { month: '2026-11' }, ...stubs })
    await flushPromises()
    expect(w.find('[data-testid="m365-finance-loading"]').exists()).toBe(false)
    expect(w.find('[data-testid="m365-finance-not-connected"]').exists()).toBe(true)
    expect(w.find('[data-testid="m365-finance-line"]').exists()).toBe(false)
  })

  it('shows nothing when the preview is off (404)', async () => {
    replies['/api/v1/m365/finance'] = { status: 'error', code: 404 }
    const w = mount(FinancePanel, { props: { month: '2026-11' }, ...stubs })
    await flushPromises()
    expect(w.find('[data-testid="m365-finance-loading"]').exists()).toBe(false)
    expect(w.find('[data-testid="m365-finance"]').exists()).toBe(false)
  })
})

describe('Diagnostics sums', () => {
  it('lists both sums by month with the days loaded and the repeated rows dropped, and the difference as shown', async () => {
    replies['/api/v1/admin/diagnostics/m365'] = {
      status: 'success',
      body: {
        connected: true, reads: [], month: '2026-11', missingDays: [], provisionalDays: 0, otherFundingClasses: [], serviceMinusFunding: -250, seats: null, reconciliation: null, perPerson: null,
        sums: {
          months: [{ month: '2026-11', daysLoaded: 19, serviceCredits: 750, fundingCredits: 1000, difference: -250, repeatedRowsDropped: 4 }],
          days: [{ day: '2026-11-01', state: 'complete', serviceCredits: 40, repeatedRowsDropped: 1 }],
        },
      },
    }
    const w = mount(DiagnosticsRow, stubs)
    await flushPromises()
    const row = w.find('[data-testid="diag-m365-sums-2026-11"]').text()
    expect(row).toContain('19')
    expect(row).toContain('750 credits')
    expect(row).toContain('1,000 credits')
    expect(row).toContain('-250 credits')
    expect(row).toContain('4')
    expect(w.find('[data-testid="diag-m365-sums-days"]').text()).toContain('1 repeated row(s) dropped')
  })
})
