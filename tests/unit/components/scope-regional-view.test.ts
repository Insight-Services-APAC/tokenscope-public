// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ScopeRegionalView from '../../../app/components/reporting/ScopeRegionalView.vue'
import { makeReport, regionalViewGlobal } from './helpers/regional-report-fixture'
import type {
  RegionalDriversResp,
  RegionalTrendResp,
} from '../../../app/components/reporting/regional/regional-view-types'
import {
  computeConcentration,
  type ConcentrationStats,
} from '../../../shared/reports/concentration'
import type { ActiveTrend, Seasonality } from '../../../shared/reports/types'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { PLACEMENT_NOTE } from '../../../app/components/reporting/lane-captions'

const global = regionalViewGlobal




const drivers: RegionalDriversResp = {
  axis: 'teammate',
  width: 'region',
  region: null,
  headlineUsd: 50,
  rows: [
    { key: 'd', label: 'dave', usd: 30, sharePct: 0.6, spendClass: 'pooled-usage' },
    { key: 'a', label: 'alice', usd: 20, sharePct: 0.4, spendClass: 'indicative' },
  ],
}

const modelDrivers: RegionalDriversResp = {
  axis: 'model',
  width: 'region',
  region: null,
  headlineUsd: 50,
  rows: [
    { key: 'opus', label: 'claude-opus-4', usd: 32, sharePct: 0.64, spendClass: 'indicative' },
    { key: 'sonnet', label: 'claude-sonnet-4', usd: 18, sharePct: 0.36, spendClass: 'indicative' },
  ],
}

const trend: RegionalTrendResp = {
  width: 'region',
  region: null,
  window: { from: '2026-07-01', to: '2026-07-31' },
  windowDays: 31,
  series: [
    { day: '2026-07-02', key: 'claude-code', value: 20 },
    { day: '2026-07-03', key: 'copilot-cli', value: 8 },
  ],
  chargeSeries: [
    { day: '2026-07-02', chargeUsd: 6 },
    { day: '2026-07-03', chargeUsd: 6 },
  ],
  chargeLanes: [
    { day: '2026-07-02', lane: 'claude', chargeUsd: 6 },
    { day: '2026-07-03', lane: 'claude', chargeUsd: 4 },
    { day: '2026-07-03', lane: 'claude-ai', chargeUsd: 2 },
  ],
  usageWeeklyLanes: [
    { weekStart: '2026-06-29', lane: 'claude', usd: 30 },
    { weekStart: '2026-06-29', lane: 'claude-ai', usd: 12 },
    { weekStart: '2026-07-06', lane: 'claude', usd: 14 },
    { weekStart: '2026-07-06', lane: 'claude-ai', usd: 5 },
  ],
}

const concentration: ConcentrationStats = computeConcentration(
  Array.from({ length: 40 }, (_, i) => Math.round((10_000 / (i + 1)) * 100) / 100),
)

const activeTrend: ActiveTrend = {
  window: { from: '2026-07-01', to: '2026-07-31' },
  series: [
    { day: '2026-07-02', claudeCode: 2, copilot: 1 },
    { day: '2026-07-03', claudeCode: 2, copilot: 1 },
  ],
}

const seasonality: Seasonality = {
  window: { from: '2026-07-01', to: '2026-07-31' },
  weeks: ['2026-W27', '2026-W28'],
  cells: [
    { dow: 0, weekIdx: 0, value: 10 },
    { dow: 2, weekIdx: 1, value: 20 },
  ],
  chargeDow: [
    { dow: 0, chargeUsd: 8 },
    { dow: 1, chargeUsd: 0 },
    { dow: 2, chargeUsd: 4 },
    { dow: 3, chargeUsd: 0 },
    { dow: 4, chargeUsd: 0 },
    { dow: 5, chargeUsd: 0 },
    { dow: 6, chargeUsd: 0 },
  ],
}

const baseProps = {
  drivers,
  modelDrivers,
  concentration,
  trend,
  activeTrend,
  seasonality,
  driversAxis: 'teammate',
  exportParams: { scope: 'regional', report: 'drivers', axis: 'teammate', month: '2026-07' },
  exportFilename: 'tokenscope-regional-drivers-teammate-2026-07.csv',
}

const seen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="regional-data"]').exists(),
})

describe('ScopeRegionalView — the four exclusive states', () => {
  it('SKELETON while pending with no data', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: null, pending: true }, global })
    expect(seen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the fetch failed', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: null, pending: false, error: new Error('boom') }, global })
    const s = seen(w)
    expect(s.error).toBe(true)
    expect([s.skeleton, s.empty, s.data]).toEqual([false, false, false])
  })

  it('EMPTY when the period has no genuine/chargeable/active data', () => {
    const report = makeReport({
      kpis: { genuineUsd: 0, chargeableUsd: 0, anthropicChargeableUsd: 0, tokens: 0, activeUsers: 0, chargeMomDeltaPct: null },
      practices: [],
    })
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report, pending: false }, global })
    expect(seen(w)).toEqual({ skeleton: false, error: false, empty: true, data: false })
  })

  it('DATA renders hero KPIs + provider split + trend + practice rank + models + drivers + concentration + export, and NO seasonality card', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(seen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })

    const kpi = w.find('[data-testid="scope-kpi-genuine"]')
    expect(kpi.text()).toContain('Attributed usage')
    expect(kpi.text()).toContain('$50')
    expect(kpi.text()).toContain('every provider, tagged or not')
    expect(kpi.text().toLowerCase()).not.toContain('will be charged')
    expect(kpi.text().toLowerCase()).not.toContain('not an invoice')

    expect(w.find('[data-testid="scope-hero"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-hero-basis"]').text()).toContain('attributed usage · all surfaces · weekly')
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="across-active-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-seasonality"]').exists()).toBe(false)
    expect(w.find('[data-testid="regional-practice-rank"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-top-models"]').exists()).toBe(true)
    expect(w.find('[data-testid="drivers-table"]').exists()).toBe(true)
    expect(w.find('[data-testid="concentration-cohort-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(true)
  })

  it('opens with one sentence built from the tiles figures, and follows the range', () => {
    const month = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport({ meta: { ...makeReport().meta, settledThrough: '2026-07-09' }, kpis: { ...makeReport().kpis, momDeltaPct: 0.04 }, forecast: { dayOfMonth: 10, daysInMonth: 31 } as never }), pending: false },
      global,
    })
    expect(month.find('[data-testid="regional-opening"]').text()).toContain('Region A has used $50 so far in July 2026, 4% more than at the same day last month.')
    const range = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport({ meta: { ...makeReport().meta, range: { from: '2026-07-01', to: '2026-07-05' } } }), pending: false },
      global,
    })
    const text = range.find('[data-testid="regional-opening"]').text()
    expect(text).toContain('from 2026-07-01 to 2026-07-05')
    expect(text).not.toMatch(/more than|less than/)
  })

  it('the opening names the viewer\'s scope, reads the month from the server clock, and names leaders only on the headline basis', () => {
    const opening = (over: Parameters<typeof makeReport>[0]) =>
      mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(over), pending: false }, global }).find('[data-testid="regional-opening"]').text()
    const scoped = opening({ budgetCoverage: { ...makeReport().budgetCoverage, scopeLabel: 'Platform Engineering' } })
    expect(scoped.startsWith('Platform Engineering has used')).toBe(true)
    const noForecast = opening({ meta: { ...makeReport().meta, settledThrough: '2026-07-09' }, forecast: null as never })
    expect(noForecast).toContain('so far in July 2026')
    const past = opening({ meta: { ...makeReport().meta, asOfDate: '2026-07-31', settledThrough: '2026-08-20' }, kpis: { ...makeReport().kpis, momDeltaPct: 0.1 } })
    expect(past).toContain('in July 2026, 10% more than the month before')
    const shorter = opening({ meta: { ...makeReport().meta, month: '2026-06', asOfDate: '2026-06-30', settledThrough: '2026-08-20' }, kpis: { ...makeReport().kpis, momDeltaPct: 0.1 } })
    const early = opening({ meta: { ...makeReport().meta, month: '2026-07', asOfDate: '2026-07-05', settledThrough: '2026-08-20' }, kpis: { ...makeReport().kpis, momDeltaPct: 0.1 } })
    expect(early).toContain('10% more than the same days of the month before')
    expect(shorter).toContain('10% more than the same days of the month before')
    const unattributed = opening({
      practices: [
        { key: 'unattributed', label: 'Unattributed', value: 80, spendClass: 'indicative', isDefault: false },
        { key: 'a', label: 'Practice A', value: 12, spendClass: 'indicative', isDefault: false },
        { key: 'b', label: 'Practice B', value: 8, spendClass: 'indicative', isDefault: false },
      ] as never,
    })
    expect(unattributed).not.toMatch(/practices? makes? up/)
  })

  it('names no Business Unit leaders while the headline leaves out part-month Copilot charges the rank still holds', () => {
    const rank = [
      { key: 'x', label: 'Unit X', value: 980 },
      { key: 'y', label: 'Unit Y', value: 20 },
    ]
    const text = (partial: boolean, incomplete = false) =>
      mount(ScopeRegionalView, {
        props: {
          ...baseProps,
          lane: 'chargeback',
          pending: false,
          report: makeReport({
            chargebackByCostCentre: rank.map((r) => (incomplete ? { ...r, chargeIncomplete: true as const } : r)),
            copilot: { ...makeReport().copilot, partialMonthUnavailable: partial },
          }),
        },
        global,
      }).find('[data-testid="regional-opening"]').text()
    expect(text(false)).toContain('makes up 98% of it')
    expect(text(true)).not.toContain('makes up')
    expect(text(false, true)).not.toContain('makes up')
  })

  it('requirement 5: every provider clock survives, inside the ONE notes disclosure', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="regional-settling"]').exists()).toBe(true)
    const panel = w.find('[data-testid="report-header-notes-panel"]')
    expect(panel.exists()).toBe(true)
    expect(panel.find('[data-testid="notes-settling-anthropic"]').exists()).toBe(true)
    expect(panel.find('[data-testid="notes-settling-usage"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="report-header-notes"]')).toHaveLength(1)
    expect(w.find('[data-testid="report-header-notes-trigger"]').text().length).toBeGreaterThan(0)
    expect(w.find('[data-testid="lane-caption"]').exists()).toBe(false)
    expect(panel.find('[data-testid="notes-placement"]').text()).toBe(PLACEMENT_NOTE)
    expect(w.text()).not.toContain('point-in-time')
  })
})

describe('ScopeRegionalView — the Copilot chargeback chip', () => {
  it('shows the "pending" chip in pool-utilisation mode (pre-Wave-0 validation)', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const chip = w.find('[data-testid="scope-copilot-pending"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text().toLowerCase()).toContain('pending')
    expect(w.find('[data-testid="copilot-chargeback-chip"]').exists()).toBe(false)
  })

  it('drops the footer chip once chargeback mode is validated (no empty footer band; the sub conveys inclusion)', () => {
    const report = makeReport({
      copilot: { mode: 'chargeback', pending: false, chargeableUsd: 120 },
      kpis: { genuineUsd: 50, chargeableUsd: 132, anthropicChargeableUsd: 12, tokens: 1000, activeUsers: 2, chargeMomDeltaPct: null },
    })
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report, pending: false }, global })
    expect(w.find('[data-testid="scope-copilot-pending"]').exists()).toBe(false)
    expect(w.find('[data-testid="copilot-chargeback-chip"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-kpi-chargeable"]').text()).toContain(`reaches a ${BU_LABEL}`)
  })
})

describe('ScopeRegionalView — region selector + drill', () => {
  it('shows the region selector only when regionOptions are present (cross-region roles)', () => {
    const noSelector = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(noSelector.find('[data-testid="region-scope-selector"]').exists()).toBe(false)

    const withSelector = mount(ScopeRegionalView, {
      props: {
        ...baseProps,
        report: makeReport({
          regionOptions: [
            { id: 'r1', code: 'ra', displayName: 'Region A' },
            { id: 'r2', code: 'rb', displayName: 'Region B' },
          ],
        }),
        pending: false,
      },
      global,
    })
    expect(withSelector.find('[data-testid="region-scope-selector"]').exists()).toBe(true)
  })

  it('renders the breadcrumbed practice drill when `ou` (report.drill) is set', () => {
    const report = makeReport({ drill: { ouId: 'a', code: 'a', displayName: 'Practice A' } })
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report, pending: false }, global })

    const crumb = w.find('[data-testid="regional-drill-crumb"]')
    expect(crumb.exists()).toBe(true)
    expect(crumb.text()).toContain('Practice A')

    expect(w.find('[data-testid="regional-practice-rank"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-table"]').exists()).toBe(true)
  })

  it('keeps the breadcrumb on a drilled unit with nothing to report, so the reader can clear the drill', async () => {
    const base = makeReport()
    const report = makeReport({
      drill: { ouId: 'a', code: 'a', displayName: 'Practice A' },
      kpis: { ...base.kpis, genuineUsd: 0, chargeableUsd: 0, activeUsers: 0 },
    })
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report, pending: false }, global })

    expect(w.text()).toContain('Nothing to report for this region and period yet.')
    const crumb = w.find('[data-testid="regional-drill-crumb"]')
    expect(crumb.exists()).toBe(true)
    await crumb.find('button').trigger('click')
    expect(w.emitted('clearDrill')).toHaveLength(1)
  })
})

describe('ScopeRegionalView — the Concentration card', () => {
  it('renders the cohort card, never the retired people-noun one', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const card = w.find('[data-testid="concentration-cohort-card"]')
    expect(card.exists()).toBe(true)
    expect(w.find('[data-testid="concentration-card"]').exists()).toBe(false)
    const text = card.text()
    expect(text).toContain('Top 1%')
    expect(text).toContain('Bottom 50%')
    expect(text).not.toContain('Power users')
    expect(text).not.toContain('Light users')
  })

  it('is CUT identically to the whole-company width — one distribution, two widths', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const text = w.find('[data-testid="concentration-headline"]').text()
    expect(text).toContain('4 of 40')
    expect(concentration.cohorts![0]!.sharePct + concentration.cohorts![1]!.sharePct).toBeCloseTo(
      concentration.top10,
      12,
    )
  })

  it('renders NOTHING below 30 people — a decile there is a named individual', () => {
    const small = computeConcentration([500, 300, 200])
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport(), pending: false, concentration: small },
      global,
    })
    expect(w.find('[data-testid="concentration-cohort-card"]').exists()).toBe(false)
  })
})

describe('ScopeRegionalView — the §A/§B lane re-lens', () => {
  it('publishes the coverage denominator beside the §A total, naming THIS region', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const note = w.find('[data-testid="budget-coverage-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('Region A')
    expect(Number(note.attributes('data-total-usd'))).toBe(makeReport().kpis.genuineUsd)
  })

  it('inside an `ou` drill, it renders the DRILLED unit\'s name — not the region\'s', () => {
    const report = makeReport({
      drill: { ouId: 'a', code: 'a', displayName: 'Practice A' },
      budgetCoverage: { ...makeReport().budgetCoverage, scopeLabel: 'Practice A' },
    })
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report, pending: false }, global })
    const note = w.find('[data-testid="budget-coverage-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('Practice A')
    expect(note.text()).not.toContain('Region A')
  })

  it('for a SUBTREE-scoped caller it names the org unit, though the page is a region page', () => {
    const report = makeReport({
      budgetCoverage: { ...makeReport().budgetCoverage, scopeLabel: 'Platform Engineering' },
    })
    expect(report.region?.displayName).toBe('Region A')
    expect(report.drill).toBeNull()

    const note = mount(ScopeRegionalView, {
      props: { ...baseProps, report, pending: false },
      global,
    }).find('[data-testid="budget-coverage-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('of usage in Platform Engineering is on a project with a budget')
    expect(note.text()).not.toContain('Region A')
    expect(note.text()).not.toContain('this region')
  })

  it('withholds the §A coverage note under a CHARGEBACK headline', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="budget-coverage-note"]').exists()).toBe(false)
  })

  it('USAGE lane (default): the practice rank + §A analytics render; no usage-only placeholder', () => {
    const w = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="regional-practice-rank"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-chargeback-rank"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="lane-legend"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-hero-totals-legend"]').exists()).toBe(true)
    expect(w.find('[data-testid="usage-only-card"]').exists()).toBe(false)
  })

  it('CHARGEBACK lane: hero re-lenses, practice rank swaps to chargeback-by-cost-centre, §A cards grey/swap', () => {
    const report = makeReport({
      exceptions: [{ teammateId: 't1', name: 'Spiker', currentWeekUsd: 100, baselineMeanUsd: 40, deltaPct: 1.5 }],
    })
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report, pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="scope-hero-total"]').text()).toBe('$12.00')
    expect(w.find('[data-testid="scope-hero-context"]').text()).toContain('chargeable')

    expect(w.find('[data-testid="regional-practice-rank"]').exists()).toBe(false)
    const cbRank = w.find('[data-testid="regional-chargeback-rank"]')
    expect(cbRank.exists()).toBe(true)
    expect(cbRank.text()).toContain('Chargeback by Business Unit')

    expect(w.find('[data-testid="scope-kpi-tokens"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-kpi-avg"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-kpi-active"]').text()).toContain('Active people')
    expect(w.find('[data-testid="scope-kpi-row"]').text()).not.toContain('Billed tokens')
    expect(w.find('[data-testid="scope-chargeback-caveat"]').text()).toBe(
      'Active people and Median per person are attributed usage in both lenses.',
    )

    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="regional-trend-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="chargeback-split-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-dow-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="drivers-table"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-top-models"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="usage-only-card"]').length).toBe(1)
    expect(w.find('[data-testid="regional-signals"]').exists()).toBe(false)
  })

  it('CHARGEBACK lane renders ONE page-level LaneLegend (union of the cards\' lanes) and lane-mode cards', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.findAll('[data-testid="lane-legend"]')).toHaveLength(1)
    expect(w.find('[data-testid="regional-band-period"] [data-testid="lane-legend"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-claude"]').text()).toContain('Claude Code')
    expect(w.find('[data-testid="lane-legend-claude-ai"]').text()).toContain('Claude Chat')
    expect(w.find('[data-testid="chargeback-split-donut"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-weekly"]').exists()).toBe(true)
    const usage = mount(ScopeRegionalView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(usage.find('[data-testid="lane-legend"]').exists()).toBe(false)
    expect(usage.find('[data-testid="surface-hero-total-copilot-license"]').exists()).toBe(false)
  })

  it('CHARGEBACK lane surfaces the copilot-unclassified badge (visible, never chargeable)', () => {
    const report = makeReport({
      chargebackLanes: [
        { lane: 'claude', chargeUsd: 10 },
        { lane: 'claude-ai', chargeUsd: 2 },
        { lane: 'copilot-license', chargeUsd: 100 },
        { lane: 'copilot-usage', chargeUsd: 20 },
        { lane: 'copilot-unclassified', chargeUsd: 7 },
      ],
      chargebackProviderSplit: { anthropicUsd: 12, copilotUsd: 120 },
    })
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report, pending: false, lane: 'chargeback' },
      global,
    })
    const badge = w.find('[data-testid="chargeback-split-unclassified"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text().toLowerCase()).toContain('needs mapping')
    expect(w.find('[data-testid="lane-legend-copilot-unclassified"]').exists()).toBe(false)
    expect(w.find('[data-testid="lane-legend-copilot-license"]').exists()).toBe(true)
  })

  it('CHARGEBACK lane, $0 Anthropic + non-zero pooled Copilot: BOTH cards stay in lane mode (r3-6)', () => {
    const report = makeReport({
      chargebackLanes: [
        { lane: 'copilot-license', chargeUsd: 100 },
        { lane: 'copilot-usage', chargeUsd: 20 },
      ],
      chargebackProviderSplit: { anthropicUsd: 0, copilotUsd: 120 },
    })
    const zeroTrend: RegionalTrendResp = {
      ...trend,
      chargeSeries: [
        { day: '2026-07-02', chargeUsd: 0 },
        { day: '2026-07-03', chargeUsd: 0 },
      ],
      chargeLanes: [],
    }
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, trend: zeroTrend, report, pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="lane-legend"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-copilot-license"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-split-donut"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-card"]').text()).toContain('by surface')
    expect(w.find('[data-testid="chargeback-trend-lane-empty"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-lanes"]').exists()).toBe(false)
  })

  it('CHARGEBACK lane + partial-month range, Copilot ON: pooled net WITHHELD — caveat, not a silent $0', () => {
    const report = makeReport({
      copilot: { mode: 'chargeback', pending: false, chargeableUsd: null, partialMonthUnavailable: true },
      chargebackProviderSplit: { anthropicUsd: 12, copilotUsd: null, partialMonthUnavailable: true },
    })
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report, pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="scope-chargeback-partial-month-note"]').exists()).toBe(true)
    expect(w.find('[data-testid="regional-chargeback-pending-note"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-kpi-chargeable"]').text().toLowerCase()).not.toContain(
      'copilot pooled net',
    )
    expect(w.find('[data-testid="chargeback-split-copilot-partial"]').exists()).toBe(true)
    expect(w.find('[data-testid="scope-copilot-pending"]').exists()).toBe(false)
  })
})

describe('ScopeRegionalView — the period band and the rolling band', () => {
  const banded = (over: Record<string, unknown> = {}) =>
    mount(ScopeRegionalView, {
      props: {
        ...baseProps,
        report: makeReport(),
        pending: false,
        trendWindowLabel: 'Last 60 days',
        ...over,
      },
      global,
    })

  it('states the period window ONCE — on the hero, not also on a band header above it', () => {
    const w = banded()
    const period = w.find('[data-testid="regional-band-period"]')
    expect(period.find('[data-testid="report-band-window"]').exists()).toBe(false)
    expect(period.find('[data-testid="report-band-basis"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-hero-period"]').text()).toBe('July 2026')
  })

  it('names the rolling window and says it does not sum into the month', () => {
    const w = banded()
    expect(w.find('[data-testid="regional-band-rolling"] [data-testid="report-band-window"]').text()).toBe(
      'Last 60 days',
    )
    expect(w.find('[data-testid="regional-band-rolling"] [data-testid="report-band-note"]').text()).toBe(
      'does not sum into July',
    )
  })

  it('names the SUBTREE the server clamped to, never the region above it (C11)', () => {
    const report = makeReport({
      budgetCoverage: { ...makeReport().budgetCoverage, scopeLabel: 'Platform Engineering' },
    })
    const context = banded({ report }).find('[data-testid="scope-hero-context"]').text()
    expect(context).toContain('Platform Engineering')
    expect(context).not.toContain('Region A')
  })

  it('puts the rolling cards in the rolling band and the period cards in the period one', () => {
    const w = banded()
    const rolling = w.find('[data-testid="regional-band-rolling"]')
    for (const id of [
      'surface-hero-card',
      'across-active-trend-card',
      'regional-trend-card',
      'spend-per-developer-card',
      'tier-exposure-card',
    ]) {
      expect(rolling.find(`[data-testid="${id}"]`).exists(), `${id} belongs to the rolling band`).toBe(true)
    }
    const period = w.find('[data-testid="regional-band-period"]')
    expect(period.find('[data-testid="scope-hero"]').exists()).toBe(true)
    expect(period.find('[data-testid="regional-practice-rank"]').exists()).toBe(true)
    expect(rolling.find('[data-testid="scope-hero"]').exists()).toBe(false)
  })

  it('does not print a "does not sum" note when NO rolling window was supplied', () => {
    const w = mount(ScopeRegionalView, {
      props: { ...baseProps, report: makeReport(), pending: false },
      global,
    })
    expect(w.find('[data-testid="regional-band-rolling"] [data-testid="report-band-note"]').text()).toBe(
      'same window as the band above',
    )
  })
})
