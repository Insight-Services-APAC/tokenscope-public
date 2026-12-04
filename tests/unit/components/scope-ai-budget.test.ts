// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { reactive } from 'vue'
import { stubServerClock } from '../../helpers/server-clock'
import ScopeAiBudget from '../../../app/components/reporting/ScopeAiBudget.vue'

const UNIT = '9a1e0000-0000-4000-8000-000000000001'
const UNIT_B = '9a1e0000-0000-4000-8000-000000000002'
const CLOCK = { now: '2026-10-29T10:00:00Z', today: '2026-10-29', settled_through: '2026-10-26' }

const route = reactive<{ query: Record<string, string> }>({ query: { scope: 'ai-budget' } })
const replace = vi.fn(async ({ query }: { query: Record<string, string> }) => {
  route.query = query
})
let calls: { url: string; query: Record<string, string> }[]
let respond: (url: string, query: Record<string, string>) => unknown

const tool = (key: string, label: string, over: Record<string, unknown> = {}) => ({
  tool: key, label, estimated: key === 'microsoft', budget_year_usd: 100000, spent_usd: 50000, no_bill: false,
  forecast_year_usd: 90000, status: 'on-track', over_by_usd: null, settled_through: '2026-10-26', ...over,
})
const summary = (over: Record<string, unknown> = {}) => ({
  view: 'overview', year: 2026, clock: CLOCK, lens: 'billed', consumption_note: 'Budgets count credits used, not cash bought.',
  settle_rule: 'A day is settled two full days after it ends.',
  budget: { set: true, year_usd: 480000, months_usd: [] },
  spent: { billed_usd: 300000, microsoft_estimated_usd: 86200, total_usd: 386200, includes_estimate: true, by_tool: [] },
  month: { month: '2026-10', budget_usd: 42000, spent_usd: 39480, forecast_usd: 43700, days_left: 3 },
  months: [{ month: '2026-10', state: 'current', budget_usd: 42000, anthropic_usd: 1, github_usd: 2, microsoft_usd: 3, spent_usd: 6, forecast_usd: 7 }],
  chart: {
    days: [
      { day: '2026-10-25', settled: true, anthropic: 100, github: 50, microsoft: 20, budget_line_usd: 200 },
      { day: '2026-10-28', settled: false, anthropic: 120, github: 60, microsoft: 25, budget_line_usd: 230 },
    ],
    forecast: [{ tool: 'anthropic', from_day: '2026-10-26', points: [{ day: '2026-10-30', cumulative_usd: 140 }] }],
    notes: [],
  },
  forecast: { year_usd: 489600, months: [], included: ['anthropic', 'github'], excluded: [], incomplete: [] },
  tools: [tool('anthropic', 'Claude'), tool('github', 'GitHub Copilot'), tool('microsoft', 'Microsoft 365 Copilot')],
  company_status: { status: 'over', over_by_usd: 9600 },
  drivers: [{ kind: 'unused-seats', tool: 'github', title: '38 unused GitHub Copilot seats cost $570 a month', detail: 'No use in the last 30 days', effect_usd: 570, figure: '$570' }],
  drivers_unchecked: false,
  unsettled_days: [{ tool: 'anthropic', days: ['2026-10-27', '2026-10-28'] }],
  incomplete: [],
  kind_of_work: { month: '2026-10', lens: 'usage', note: 'It will not equal the billed total.', total_usd: 100, rows: [{ activity: 'eng', label: 'Engineering', usd: 60 }] },
  selected_tool: null,
  ...over,
})
const figure = (t: string, label: string, cls: string, usd: number, over: Record<string, unknown> = {}) => ({
  tool: t, label, class: cls, usd, chargeable: t !== 'microsoft', estimated: t === 'microsoft', complete: true, ...over,
})
const unitRow = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  unit_id: id, code: name, name, owners: ['Hana Whitlock'],
  figures: [figure('anthropic', 'Claude', 'billed-homed', 1180), figure('microsoft', 'Microsoft 365 Copilot', 'indicative', 6640)],
  billed_usd: 1180, indicative_usd: 6640, spent_usd: 7820, own_budget_usd: 7000, project_budgets_usd: null,
  project_budgets_label: null, month_forecast_usd: 9200, status: 'over', over_by_usd: 1300, ...over,
})
const panel = (over: Record<string, unknown> = {}) => ({
  unit_id: UNIT, month: '2026-10', window: { from: '2026-10-01', to: '2026-10-31' },
  figures: [figure('anthropic', 'Claude', 'billed-homed', 1180)], lens_note: 'Project and people figures are usage.',
  projects: [{ project_id: 'p1', code: 'tcr', name: 'Tenant Copilot Rollout', usd: 3120 }], projects_total: 5,
  people: { visible: true, reason: null, rows: [{ teammate_id: 't1', name: 'Priya Raman', usd: 1420 }], total: 3, next_cursor: 'c1' },
  ...over,
})
const units = (over: Record<string, unknown> = {}) => ({
  view: 'by-unit', year: 2026, period: { kind: 'month', month: '2026-10', from: '2026-10-01', to: '2026-10-31' }, clock: CLOCK,
  clamped_to_owned_units: false, copilot_mode: 'pool-utilisation',
  units: [unitRow(UNIT, 'Modern Workplace APAC'), unitRow(UNIT_B, 'Security Services', { own_budget_usd: null, project_budgets_usd: 4000, project_budgets_label: 'project budgets (usage)', status: 'no-budget', over_by_usd: null })],
  unallocated: [{ tool: 'microsoft', label: 'Microsoft 365 Copilot', usd: 0, class: 'company-line-remainder', estimated: true, funding_report_behind: true, signed_usd: -5 }],
  reconciliation: [{ tool: 'anthropic', label: 'Claude', total_usd: 1180, units_usd: 1180, unallocated_usd: 0 }],
  totals: { billed_usd: 1180, indicative_usd: 6640, spent_usd: 7820, budget_usd: 7000 },
  incomplete: [], partial_months: [], microsoft_note: 'Microsoft 365 Copilot dollars are estimated.', forecast_note: null, selected_unit: null, ...over,
})
const tools = (over: Record<string, unknown> = {}) => ({
  view: 'by-tool', year: 2026, clock: CLOCK, selected_tool: null,
  panels: [
    {
      tool: 'github', label: 'GitHub Copilot', shape: 'seats-plus-credits', budget_year_usd: 96000, spent_year_usd: 78300, no_bill: false, forecast_year_usd: null,
      status: 'no-forecast', over_by_usd: null,
      forecast: { tool: 'github', label: 'GitHub Copilot', estimated: false, status: 'none', reason: 'fewer-than-14-settled-days', settled_day_count: 9, settled_through: null, daily_mean_usd: null, months: [], year_usd: null, basis_current: '', basis_later: '', incomplete: [] },
      month: { month: '2026-10', budget_usd: 8000, spent_usd: 7460, days_left: 3 }, chart: [],
      seats: { paid: 400, active: 362, unused: 38, age_unknown: 0, price_usd: 15, monthly_base_usd: 6000, unused_monthly_usd: 570, window_days: 30 },
      seats_usd_year: 60000, credits_usd_year: 18300,
      unused_list: { rows: [{ person: 'Mateo Okafor', teammate_id: 't2', last_activity_at: '2026-09-01T00:00:00Z', monthly_cost_usd: 15 }], total: 38, shown: 1 },
    },
    {
      tool: 'microsoft', label: 'Microsoft 365 Copilot', shape: 'prepaid-then-payg', estimated: true, budget_year_usd: 120000, spent_year_usd: 102000, no_bill: false, forecast_year_usd: 144800,
      status: 'over', over_by_usd: 24800,
      forecast: { tool: 'microsoft', label: 'Microsoft 365 Copilot', estimated: true, status: 'forecast', reason: null, settled_day_count: 20, settled_through: '2026-10-26', daily_mean_usd: 1, months: [], year_usd: 144800, basis_current: 'Mean of 14 days.', basis_later: '', incomplete: [] },
      month: { month: '2026-10', budget_usd: 10000, spent_usd: 13380, days_left: 3 }, chart: [],
      month_funding: { month: '2026-10', credits: 1338000, charged_usd: 13380, split: [{ funding_class: 'prepaid', credits: 1000000, charged: true }] },
      pool: { prepaid_remaining: 414000, balance_day: '2026-10-28', burn_per_day: 46000, run_out_in_days: 9, run_out_day: '2026-11-06', runout_kind: 'projection' },
      services: [{ service_id: 'cowork', credits: 800000 }], idle: null, missing_days: [],
    },
  ],
  footer: { company_budget_usd: 480000, tool_budgets_usd: 216000, tools: [{ tool: 'github', label: 'GitHub Copilot', budget_usd: 96000 }], difference_usd: 264000, direction: 'company-not-given-to-tools', spent_usd: 100, forecast_usd: null, over_by_usd: null, left_out: [] },
  ...over,
})

const live: { unmount: () => void }[] = []
function mountIt(props: Record<string, unknown> = {}) {
  const w = mount(ScopeAiBudget, { props, global: { stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } } } })
  live.push(w)
  return w
}

beforeEach(() => {
  route.query = { scope: 'ai-budget' }
  calls = []
  replace.mockClear()
  respond = (url) => (url.endsWith('/summary') ? summary() : url.endsWith('/tools') ? tools() : units())
  stubServerClock('2026-10-29T10:00:00Z')
  vi.stubGlobal('useRoute', () => route)
  vi.stubGlobal('useRouter', () => ({ replace }))
  vi.stubGlobal('$fetch', async (url: string, opts: { query: Record<string, string> }) => {
    calls.push({ url, query: opts.query })
    const r = respond(url, opts.query)
    if (r instanceof Error) throw r
    return r
  })
})
afterEach(() => {
  for (const w of live.splice(0)) w.unmount()
  vi.unstubAllGlobals()
})

describe('AI budget tab: deep links', () => {
  it('lands on the overview by default and asks the summary endpoint', async () => {
    const w = mountIt({ canSetBudgets: true })
    await flushPromises()
    expect(calls[0]).toMatchObject({ url: '/api/v1/ai-budget/summary' })
    expect(w.find('[data-testid="ai-budget-overview"]').exists()).toBe(true)
    expect(w.get('[data-testid="ai-budget-view-overview"]').attributes('aria-current')).toBe('page')
  })

  it('view=by-tool&tool=github opens By tool and asks for that tool', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool', tool: 'github' }
    const w = mountIt()
    await flushPromises()
    expect(calls[0]).toMatchObject({ url: '/api/v1/ai-budget/tools', query: { view: 'by-tool', tool: 'github' } })
    expect(w.find('[data-testid="ai-budget-by-tool"]').exists()).toBe(true)
  })

  it('view=by-unit&unit=<id> opens By Business Unit with that unit selected', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit', unit: UNIT }
    respond = () => units({ selected_unit: panel() })
    const w = mountIt()
    await flushPromises()
    expect(calls[0]).toMatchObject({ url: '/api/v1/ai-budget/units', query: { view: 'by-unit', unit: UNIT, month: '2026-10' } })
    expect(w.get(`[data-testid="ai-budget-unit-${UNIT}"]`).attributes('data-selected')).toBe('true')
    expect(w.get('[data-testid="ai-budget-unit-panel"]').text()).toContain('Tenant Copilot Rollout')
  })

  it('switching view writes the view to the address and drops the old tool and unit', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool', tool: 'github' }
    const w = mountIt()
    await flushPromises()
    await w.get('[data-testid="ai-budget-view-by-unit"]').trigger('click')
    expect(replace).toHaveBeenCalledWith({ query: { scope: 'ai-budget', view: 'by-unit' } })
  })

  it('"See in detail" on the overview opens By tool for that tool', async () => {
    const w = mountIt()
    await flushPromises()
    await w.findAll('[data-testid="ai-budget-tool-status"] button')[1]!.trigger('click')
    expect(replace).toHaveBeenCalledWith({ query: expect.objectContaining({ view: 'by-tool', tool: 'github' }) })
  })
})

describe('AI budget tab: the settled label comes from the tools, not the calendar', () => {
  it('names the day every tool has settled', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-settled"]').text()).toContain('settled through')
  })

  it('says nothing when a tool has no settled day', async () => {
    respond = () => summary({ clock: { ...CLOCK, settled_through: null } })
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-settled"]').exists()).toBe(false)
  })
})

describe('AI budget tab: honest reconciliation and unclassified money', () => {
  const rec = [
    { tool: 'anthropic', label: 'Claude', total_usd: 1180, units_usd: 1180, unallocated_usd: 0 },
    { tool: 'microsoft', label: 'Microsoft 365 Copilot', total_usd: 100, units_usd: 130, unallocated_usd: 0 },
  ]

  it('a negative Microsoft remainder shows the funding-report state and never the equality', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    respond = () => units({ reconciliation: rec })
    const w = mountIt()
    await flushPromises()
    const ms = w.get('[data-testid="ai-budget-reconciliation-microsoft"]').text()
    expect(ms).toContain('funding report has not caught up')
    expect(ms).not.toContain('=')
    expect(w.get('[data-testid="ai-budget-reconciliation-anthropic"]').text()).toContain('=')
  })

  it('a caught-up funding report keeps the equality', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    respond = () => units({ reconciliation: rec, unallocated: [{ tool: 'microsoft', label: 'Microsoft 365 Copilot', usd: 0, class: 'company-line-remainder', estimated: true, funding_report_behind: false, signed_usd: 0 }] })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-reconciliation-microsoft"]').text()).toContain('=')
  })

  it('a Copilot figure with unclassified dollars says they are never charged', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    respond = () => units({ units: [unitRow(UNIT, 'X', { figures: [figure('github', 'GitHub Copilot', 'chargeback', 900, { chargeable: false, unclassified_usd: 55 })] })] })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-unclassified"]').text()).toContain('never charged')
  })
})

describe('AI budget tab: a Business Unit owner', () => {
  it('is clamped to By Business Unit, with no view switcher and no company calls', async () => {
    route.query = { scope: 'ai-budget', view: 'overview', tool: 'github' }
    respond = () => units({ clamped_to_owned_units: true, units: [unitRow(UNIT, 'Modern Workplace APAC')], unallocated: null, reconciliation: null, totals: null, selected_unit: null })
    const w = mountIt({ audience: 'owner', canSetBudgets: true })
    await flushPromises()
    expect(calls.every((c) => c.url === '/api/v1/ai-budget/units')).toBe(true)
    expect(calls[0]!.query.tool).toBeUndefined()
    expect(w.find('[data-testid="ai-budget-views"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-overview"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-clamped"]').exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-unallocated-microsoft"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-units-totals"]').exists()).toBe(false)
  })

  it('states why an owner sees no month forecast', async () => {
    respond = () => units({ clamped_to_owned_units: true, forecast_note: 'A month forecast is not shown for your Business Units.', units: [unitRow(UNIT, 'X', { month_forecast_usd: null })] })
    const w = mountIt({ audience: 'owner' })
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-forecast-note"]').text()).toContain('not shown')
  })

  it('opens their only unit by itself', async () => {
    respond = () => units({ clamped_to_owned_units: true, units: [unitRow(UNIT, 'Modern Workplace APAC')] })
    mountIt({ audience: 'owner' })
    await flushPromises()
    expect(replace).toHaveBeenCalledWith({ query: expect.objectContaining({ unit: UNIT }) })
  })

  it('does not offer Export of the company summary', async () => {
    respond = () => units({ clamped_to_owned_units: true, units: [unitRow(UNIT, 'X')] })
    const w = mountIt({ audience: 'owner' })
    await flushPromises()
    expect(w.get('[data-testid="export-csv-button"]').attributes('title')).toContain('units')
  })
})

describe('AI budget tab: states', () => {
  it('shows loading, then the page', async () => {
    const w = mountIt()
    expect(w.find('[data-testid="ai-budget-loading"]').exists()).toBe(true)
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-loading"]').exists()).toBe(false)
  })

  it('shows an error with a retry that asks again', async () => {
    let fail = true
    respond = () => (fail ? Object.assign(new Error('boom'), { statusCode: 500 }) : summary())
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="fetch-error-banner"]').exists()).toBe(true)
    fail = false
    await w.get('[data-testid="fetch-error-retry"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-overview"]').exists()).toBe(true)
    expect(calls).toHaveLength(2)
  })

  it('shows the normal not-available state when the server says 404 (switch off)', async () => {
    respond = () => Object.assign(new Error('nope'), { statusCode: 404 })
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-not-available"]').exists()).toBe(true)
    expect(w.find('[data-testid="fetch-error-banner"]').exists()).toBe(false)
  })

  it('a unit the owner cannot see is a notice with a way back, not the not-available state', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit', unit: UNIT }
    respond = () => Object.assign(new Error('nope'), { statusCode: 404 })
    const w = mountIt({ audience: 'owner' })
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-unit-gone"]').exists()).toBe(true)
    expect(w.find('[data-testid="ai-budget-not-available"]').exists()).toBe(false)
  })

  it('no budget set prompts those who may set one, and only names the admin to the rest', async () => {
    respond = () => summary({ budget: { set: false, year_usd: null, months_usd: [] }, company_status: { status: 'no-budget', over_by_usd: null } })
    const w = mountIt({ canSetBudgets: true })
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-no-budget"]').text()).toContain('Set an AI budget to see how you are tracking')
    expect(w.find('[data-testid="ai-budget-set-link"]').attributes('href')).toBe('/reporting/budgets')
    const r = mountIt({ canSetBudgets: false })
    await flushPromises()
    expect(r.find('[data-testid="ai-budget-set-link"]').exists()).toBe(false)
    expect(r.find('[data-testid="ai-budget-set-budgets"]').exists()).toBe(false)
  })

  it('names why a tool has no forecast, and leaves it out of the company forecast', async () => {
    respond = () =>
      summary({
        forecast: { year_usd: 1, months: [], included: ['anthropic'], excluded: [{ tool: 'github', label: 'GitHub Copilot', reason: 'GitHub Copilot has 9 settled, complete days; 14 are needed.' }], incomplete: [] },
        tools: [tool('github', 'GitHub Copilot', { status: 'no-forecast', forecast_year_usd: null })],
      })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-no-forecast"]').text()).toContain('9 settled, complete days; 14 are needed')
    expect(w.get('[data-testid="ai-budget-forecast-excluded"]').text()).toContain('GitHub Copilot')
  })

  it('by tool: the reason in the panel states the 14 settled days', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool' }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-panel-no-forecast"]').text()).toBe('No forecast yet: needs 14 settled days (9 so far).')
  })

  it('shows incomplete totals and unsettled days', async () => {
    respond = () => summary({ incomplete: ['Claude is missing 2 days of billing.'] })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-incomplete"]').text()).toContain('Claude is missing 2 days')
    expect(w.get('[data-testid="ai-budget-unsettled"]').text()).toContain('2 days not settled yet')
  })
})

describe('AI budget tab: nothing is said that is not true (issue 849)', () => {
  const noBillSummary = () =>
    summary({
      tools: [tool('anthropic', 'Claude'), tool('github', 'GitHub Copilot', { spent_usd: 0, no_bill: true, status: 'incomplete', forecast_year_usd: null })],
      incomplete: ['GitHub Copilot: no bill received for 2026'],
      months: [{ month: '2026-10', state: 'current', budget_usd: 42000, anthropic_usd: 1, github_usd: null, microsoft_usd: 3, spent_usd: 4, forecast_usd: 7 }],
      forecast: { year_usd: 9000, months: [], included: ['anthropic'], excluded: [{ tool: 'github', label: 'GitHub Copilot', reason: 'GitHub Copilot: no bill received yet.' }], incomplete: [] },
    })

  it('overview: a tool with no bill says "No bill yet", not $0, and the company figures say they leave it out', async () => {
    respond = noBillSummary
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-incomplete"]').text()).toContain('GitHub Copilot: no bill received for 2026')
    expect(w.get('[data-testid="ai-budget-no-bill-github"]').text()).toBe('No bill yet')
    expect(w.get('[data-testid="ai-budget-tool-github"]').text()).not.toContain('$0')
    expect(w.get('[data-testid="ai-budget-spent-left-out"]').text()).toContain('Leaves out GitHub Copilot')
    expect(w.get('[data-testid="ai-budget-forecast-excluded"]').text()).toContain('leaves it out')
    expect(w.get('[data-testid="ai-budget-month-table"]').text()).toContain('No bill yet')
    expect(w.get('[data-testid="ai-budget-month-table"]').text()).not.toContain('$0')
  })

  it('overview: a tool with a bill is not marked, and no line claims a bill is missing', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-no-bill-github"]').exists()).toBe(false)
    expect(w.find('[data-testid="ai-budget-spent-left-out"]').exists()).toBe(false)
  })

  it('overview: a tool with no unsettled days gets no unsettled line', async () => {
    respond = () => summary({ unsettled_days: [{ tool: 'anthropic', days: [] }] })
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-unsettled"]').exists()).toBe(false)
  })

  it('by tool: the panel says "No bill yet", hides the seat and credit dollars, and the footer says what it leaves out', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool' }
    respond = () => {
      const t = tools()
      const panels = (t.panels as { tool: string }[]).map((p) => (p.tool === 'github' ? { ...p, no_bill: true, spent_year_usd: 0, month: { month: '2026-10', budget_usd: 8000, spent_usd: null, days_left: 3 }, chart: [{ month: '2026-10', spent_usd: null, budget_usd: 8000 }] } : p))
      return { ...t, panels, footer: { ...t.footer, left_out: ['GitHub Copilot'] } }
    }
    const w = mountIt()
    await flushPromises()
    const gh = w.get('[data-testid="ai-budget-panel-github"]')
    expect(gh.get('[data-testid="ai-budget-panel-no-bill"]').text()).toBe('No bill yet')
    expect(gh.text()).not.toContain('credits $')
    expect(gh.text().match(/No bill yet/g)!.length).toBeGreaterThanOrEqual(3)
    expect(gh.text()).not.toContain('$0')
    expect(w.get('[data-testid="ai-budget-by-tool-footer"]').text()).toContain('leaves out GitHub Copilot')
  })

  it('by tool: an unpriced seat says the price is not set instead of $0 a month', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool' }
    respond = () => {
      const t = tools()
      const panels = (t.panels as { tool: string; seats?: object }[]).map((p) => (p.tool === 'github' ? { ...p, seats: { ...p.seats, price_usd: null, monthly_base_usd: null, unused_monthly_usd: null, unused: 31 } } : p))
      return { ...t, panels }
    }
    const w = mountIt()
    await flushPromises()
    const text = w.get('[data-testid="ai-budget-github-unused"]').text()
    expect(text).toContain('31 unused seats; seat price not set')
    expect(text).not.toContain('$0')
  })

  it('overview: the empty drivers copy does not claim there are no unused seats', async () => {
    respond = () => summary({ drivers: [] })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-drivers"]').text()).not.toContain('no seats sit unused')
    expect(w.get('[data-testid="ai-budget-drivers"]').text()).toContain('no unused seat has a cost to report')
  })

  it('overview: when history or Microsoft data was missing, an empty list says it could not check, not that nothing is wrong', async () => {
    respond = () => summary({ drivers: [], drivers_unchecked: true })
    const w = mountIt()
    await flushPromises()
    const text = w.get('[data-testid="ai-budget-drivers"]').text()
    expect(text).toContain('Not enough data to check yet')
    expect(text).not.toContain('no prepaid pool runs out early')
    expect(text).not.toContain('Nothing stands out')
  })
})

describe('AI budget tab: honest labels', () => {
  it('marks Microsoft as estimated and keeps it apart from the billed figure', async () => {
    const w = mountIt()
    await flushPromises()
    const split = w.get('[data-testid="ai-budget-spent-split"]')
    expect(split.text()).toContain('Billed $300,000')
    expect(split.text()).toContain('Microsoft 365 Copilot $86,200')
    expect(split.find('[data-testid="m365-estimated-badge"]').exists()).toBe(true)
  })

  it('labels the kind of work as usage, not the bill', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-kind-of-work"]').text()).toContain('Usage, not the bill')
  })

  it('draws unsettled days as a partial area and keeps a text table of the months', async () => {
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="ai-budget-chart-partial"]').exists()).toBe(true)
    expect(w.get('svg[role="img"]').attributes('aria-label')).toContain('$386,200')
    expect(w.get('[data-testid="ai-budget-month-table"] table').text()).toContain('Oct 2026')
  })

  it('status is a word and a mark, not colour alone', async () => {
    const w = mountIt()
    await flushPromises()
    const chip = w.get('[data-testid="ai-budget-status"]')
    expect(chip.text()).toContain('Over by $9,600')
    expect(chip.find('[aria-hidden="true"]').text()).not.toBe('')
  })

  it('by tool: the GitHub unused seats list states its window; Microsoft is marked estimated', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool' }
    const w = mountIt()
    await flushPromises()
    const list = w.get('[data-testid="ai-budget-unused-list"]')
    expect(list.text()).toContain('Mateo Okafor')
    expect(list.text()).toContain('last 30 days')
    expect(w.get('[data-testid="ai-budget-panel-microsoft"] [data-testid="m365-estimated-badge"]').exists()).toBe(true)
    expect(w.get('[data-testid="ai-budget-by-tool-footer"]').text()).toContain('not given to any tool')
  })

  it('by tool: marks the selected tool and the Microsoft panel is absent when the tool is absent', async () => {
    route.query = { scope: 'ai-budget', view: 'by-tool', tool: 'github' }
    respond = () => {
      const t = tools({ selected_tool: 'github' })
      return { ...t, panels: (t.panels as { tool: string }[]).filter((p) => p.tool !== 'microsoft') }
    }
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-panel-github"]').attributes('data-selected')).toBe('true')
    expect(w.find('[data-testid="ai-budget-panel-microsoft"]').exists()).toBe(false)
  })
})

describe('AI budget tab: By Business Unit', () => {
  it('shows a status only for a unit with its own budget, and labels project budgets as usage otherwise', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    const w = mountIt()
    await flushPromises()
    const own = w.get(`[data-testid="ai-budget-unit-${UNIT}"]`)
    expect(own.find('[data-testid="ai-budget-status"]').text()).toContain('Over by $1,300')
    const other = w.get(`[data-testid="ai-budget-unit-${UNIT_B}"]`)
    expect(other.find('[data-testid="ai-budget-status"]').exists()).toBe(false)
    expect(other.get('[data-testid="ai-budget-project-budgets"]').text()).toBe('project budgets (usage)')
  })

  it('labels each figure by class and marks Microsoft estimated, apart from billed', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    const w = mountIt()
    await flushPromises()
    const row = w.get(`[data-testid="ai-budget-unit-${UNIT}"]`)
    expect(row.get('[data-testid="ai-budget-figure-anthropic"]').text()).toContain('billed, homed to the unit')
    expect(row.get('[data-testid="ai-budget-figure-microsoft"]').text()).toContain('indicative')
    expect(row.find('[data-testid="m365-estimated-badge"]').exists()).toBe(true)
  })

  it('shows the unallocated line, and says the funding report is behind instead of a negative', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    const w = mountIt()
    await flushPromises()
    const line = w.get('[data-testid="ai-budget-unallocated-microsoft"]')
    expect(line.text()).toContain('The funding report has not caught up')
    expect(line.text()).not.toContain('-5')
  })

  it('selecting a unit writes it to the address; Year writes the period', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit' }
    const w = mountIt()
    await flushPromises()
    await w.get(`[data-testid="ai-budget-unit-${UNIT}"] [data-testid="ai-budget-unit-select"]`).trigger('click')
    expect(replace).toHaveBeenLastCalledWith({ query: expect.objectContaining({ unit: UNIT }) })
    await w.get('[data-testid="ai-budget-period-year"]').trigger('click')
    expect(replace).toHaveBeenLastCalledWith({ query: expect.objectContaining({ period: 'year' }) })
  })

  it('year period asks without a month', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit', period: 'year' }
    respond = () => units({ period: { kind: 'year', month: null, from: '2026-01-01', to: '2026-12-31' } })
    const w = mountIt()
    await flushPromises()
    expect(calls[0]!.query.month).toBeUndefined()
    expect(w.get('[data-testid="ai-budget-unit-title"]').text()).toBe('2026 by Business Unit')
  })

  it('pages the top people with the cursor', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit', unit: UNIT }
    respond = (_u, q) =>
      q.people_cursor
        ? units({ selected_unit: panel({ people: { visible: true, reason: null, rows: [{ teammate_id: 't9', name: 'Jonas Petrov', usd: 960 }], total: 3, next_cursor: null } }) })
        : units({ selected_unit: panel() })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-unit-people"]').text()).toContain('Priya Raman')
    await w.get('[data-testid="ai-budget-people-more"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1)!.query.people_cursor).toBe('c1')
    const text = w.get('[data-testid="ai-budget-unit-people"]').text()
    expect(text).toContain('Priya Raman')
    expect(text).toContain('Jonas Petrov')
    expect(w.find('[data-testid="ai-budget-people-more"]').exists()).toBe(false)
  })

  it('says why people are hidden when the viewer may not see them', async () => {
    route.query = { scope: 'ai-budget', view: 'by-unit', unit: UNIT }
    respond = () => units({ selected_unit: panel({ people: { visible: false, reason: 'People are shown to the unit owner and admins.', rows: [], total: 0, next_cursor: null } }) })
    const w = mountIt()
    await flushPromises()
    expect(w.get('[data-testid="ai-budget-people-hidden"]').text()).toContain('unit owner and admins')
  })
})
