// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ScopeAcrossRegionsView from '../../../app/components/reporting/ScopeAcrossRegionsView.vue'
import type {
  AcrossReport,
  AcrossDriversResp,
} from '../../../app/components/reporting/across-report-types'
import type { AcrossTrend, Seasonality, ActiveTrend } from '../../../shared/reports/types'

const global = {
  stubs: {
    DateRangeControl: true,
    LaneToggle: true,
    LaneSwitchLink: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
    ReportingLineCard: true,
  },
}

const meta = {
  month: '2026-07',
  monthFloor: '2026-01',
  asOfDate: '2026-07-10',
  providerStates: [
    { vendor: 'anthropic' as const, state: 'settling' as const, settlesAt: '2026-08-30', closeRun: false as const },
    { vendor: 'usage' as const, state: 'settling' as const, settlesAt: '2026-09-04', closeRun: false as const },
  ],
  coverage: { applicable: true, denominator: 5, connected: 4, nonConnected: 1, stale: false },
  scope: 'across' as const,
}

const dailyMetrics = [
  { day: '2026-07-08', genuineUsd: 30, tokens: 2000, activeUsers: 2 },
  { day: '2026-07-09', genuineUsd: 28, tokens: 2000, activeUsers: 3 },
]

function makeReport(over: Partial<AcrossReport> = {}): AcrossReport {
  return {
    meta,
    width: 'all-regions',
    region: null,
    regionOptions: [
      { id: 'r1', code: 'ra', displayName: 'Region A' },
      { id: 'r2', code: 'rb', displayName: 'Region B' },
    ],
    allRegionsAvailable: true,
    kpis: {
      genuineUsd: 58,
      chargeableUsd: 12,
      anthropicChargeableUsd: 12,
      tokens: 4000,
      activeUsers: 3,
      momDeltaPct: 28 / 30,
      chargeMomDeltaPct: null,
      avgPerUserUsd: 58 / 3,
      billedTeammates: 2,
      billedTokens: 3000,
      avgChargePerBilledUser: 6,
    },
    copilot: { mode: 'pool-utilisation', pending: true, chargeableUsd: null },
    forecast: null,
    actualUsd: 58,
    dailyMetrics,
    budgetCoverage: {
      scopeLabel: 'the whole company',
      totalUsd: 58,
      budgetedUsd: 6,
      taggedNoBudgetUsd: 14,
      untaggedUsd: 30,
      untaggableUsd: 8,
    },
    chargeDaily: [
      { day: '2026-07-08', chargeUsd: 6 },
      { day: '2026-07-09', chargeUsd: 6 },
    ],
    perPerson: {
      medianUsd: 20,
      top1: 30 / 58,
      top5: 30 / 58,
      top10: 30 / 58,
      emittingPeople: 2,
      peopleMomDelta: 1,
      medianMomDeltaPct: 0.25,
    },
    chargebackProviderSplit: { anthropicUsd: 12, copilotUsd: null },
    chargebackLanes: [
      { lane: 'claude', chargeUsd: 10 },
      { lane: 'claude-ai', chargeUsd: 2 },
    ],
    providerSplit: {
      claudeCode: { spendUsd: 40, activeUsers: 2 },
      copilotCli: { spendUsd: 15, activeUsers: 2 },
      copilotAgent: { spendUsd: 0, activeUsers: 0 },
      other: { spendUsd: 3, activeUsers: 1 },
    },
    regionCards: [
      { regionId: 'ra', code: 'ra', displayName: 'Region A', genuineUsd: 50, anthropicChargeableUsd: 12, copilotChargeableUsd: 120, chargeableUsd: 12, activeUsers: 2, avgPerUserUsd: 25, sharePct: 50 / 58 },
      { regionId: 'rb', code: 'rb', displayName: 'Region B', genuineUsd: 8, anthropicChargeableUsd: 0, copilotChargeableUsd: 0, chargeableUsd: 0, activeUsers: 1, avgPerUserUsd: 8, sharePct: 8 / 58 },
    ],
    chargebackByRegion: [
      { regionId: 'ra', label: 'Region A', chargeableUsd: 12 },
      { regionId: 'rb', label: 'Region B', chargeableUsd: 0 },
    ],
    ...over,
  }
}

const drivers: AcrossDriversResp = {
  axis: 'teammate',
  headlineUsd: 58,
  rows: [
    { key: 'd', label: 'dave', usd: 30, sharePct: 30 / 58, spendClass: 'pooled-usage' },
    { key: 'a', label: 'alice', usd: 20, sharePct: 20 / 58, spendClass: 'indicative' },
    { key: 'b', label: 'bob', usd: 8, sharePct: 8 / 58, spendClass: 'indicative' },
  ],
  concentration: {
    activeUsers: 3,
    totalUsd: 58,
    top1: 30 / 58,
    top5: 30 / 58,
    top10: 50 / 58,
    segments: [
      { key: 'power', label: 'Power users', count: 1, totalUsd: 30, sharePct: 30 / 58, avgUsd: 30, medianUsd: 30 },
      { key: 'heavy', label: 'Heavy users', count: 1, totalUsd: 20, sharePct: 20 / 58, avgUsd: 20, medianUsd: 20 },
      { key: 'typical', label: 'Typical users', count: 0, totalUsd: 0, sharePct: 0, avgUsd: 0, medianUsd: 0 },
      { key: 'light', label: 'Light users', count: 1, totalUsd: 8, sharePct: 8 / 58, avgUsd: 8, medianUsd: 8 },
    ],
  },
}

const modelDrivers: AcrossDriversResp = {
  axis: 'model',
  headlineUsd: 58,
  rows: [
    { key: 'opus', label: 'claude-opus-4', usd: 38, sharePct: 38 / 58, spendClass: 'indicative' },
    { key: 'sonnet', label: 'claude-sonnet-4', usd: 20, sharePct: 20 / 58, spendClass: 'indicative' },
  ],
  concentration: drivers.concentration,
}

const trend: AcrossTrend = {
  window: { from: '2026-05-12', to: '2026-07-10' },
  series: [
    { day: '2026-07-08', key: 'claude-code', value: 12 },
    { day: '2026-07-09', key: 'copilot-cli', value: 6 },
  ],
  chargeSeries: [
    { day: '2026-07-08', chargeUsd: 6 },
    { day: '2026-07-09', chargeUsd: 6 },
  ],
  chargeLanes: [
    { day: '2026-07-08', lane: 'claude', chargeUsd: 6 },
    { day: '2026-07-09', lane: 'claude', chargeUsd: 4 },
    { day: '2026-07-09', lane: 'claude-ai', chargeUsd: 2 },
  ],
  usageWeeklyLanes: [
    { weekStart: '2026-06-29', lane: 'claude', usd: 40 },
    { weekStart: '2026-06-29', lane: 'claude-ai', usd: 18 },
    { weekStart: '2026-07-06', lane: 'claude', usd: 22 },
    { weekStart: '2026-07-06', lane: 'claude-ai', usd: 9 },
  ],
}

const seasonality: Seasonality = {
  window: { from: '2026-05-12', to: '2026-07-10' },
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

const activeTrend: ActiveTrend = {
  window: { from: '2026-05-12', to: '2026-07-10' },
  series: [
    { day: '2026-07-08', claudeCode: 2, copilot: 1 },
    { day: '2026-07-09', claudeCode: 3, copilot: 2 },
  ],
}

const baseProps = {
  drivers,
  modelDrivers,
  trend,
  seasonality,
  activeTrend,
  driversAxis: 'teammate',
  trendWindowLabel: 'Last 60 days',
  exportParams: { scope: 'across-regions', report: 'drivers', axis: 'teammate', month: '2026-07' },
  exportFilename: 'tokenscope-across-regions-drivers-teammate-2026-07.csv',
}

const seen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="across-data"]').exists(),
})

describe('ScopeAcrossRegionsView — the four exclusive states', () => {
  it('SKELETON while pending with no data', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: null, pending: true }, global })
    expect(seen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the fetch failed', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: null, pending: false, error: new Error('boom') }, global })
    const s = seen(w)
    expect(s.error).toBe(true)
    expect([s.skeleton, s.empty, s.data]).toEqual([false, false, false])
  })

  it('EMPTY when the period has no genuine/chargeable/active data', () => {
    const report = makeReport({ kpis: { genuineUsd: 0, chargeableUsd: 0, anthropicChargeableUsd: 0, tokens: 0, activeUsers: 0, momDeltaPct: null, chargeMomDeltaPct: null, avgPerUserUsd: 0 }, regionCards: [] })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    expect(seen(w)).toEqual({ skeleton: false, error: false, empty: true, data: false })
  })

  it('DATA renders KPIs + surface hero + trends + region + drivers + models + export, and NO seasonality card', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(seen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    const kpi = w.find('[data-testid="scope-kpi-genuine"]')
    expect(kpi.text()).toContain('Attributed usage')
    expect(kpi.text()).toContain('$58')
    expect(kpi.text().toLowerCase()).not.toContain('will be charged')
    expect(w.find('[data-testid="scope-kpi-chargeable"]').text().toLowerCase()).toContain('copilot pending')
    expect(w.find('[data-testid="scope-hero"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-hero-basis"]').text()).toContain('attributed usage · all surfaces · weekly')
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="across-active-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-seasonality-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="across-region-rank"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-drivers-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="drivers-table"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-top-models"]').exists()).toBe(true)
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(true)
  })

  it('mounts the reporting-line card against the region route with region all', () => {
    const exportParams = { ...baseProps.exportParams, region: 'all', lane: 'chargeback', from: '2026-06-01', to: '2026-06-30' }
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, exportParams, report: makeReport(), pending: false }, global })
    const card = w.findComponent({ name: 'ReportingLineCard' })
    expect(card.exists()).toBe(true)
    expect(card.props('endpoint')).toBe('/api/v1/reports/region/reporting-lines')
    expect(card.props('params')).toEqual(exportParams)
  })

  it('requirement 5: every provider clock and the coverage marker survive, inside the ONE notes disclosure', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const panel = w.find('[data-testid="report-header-notes-panel"]')
    expect(panel.exists()).toBe(true)
    expect(panel.find('[data-testid="notes-settling-anthropic"]').exists()).toBe(true)
    expect(panel.find('[data-testid="notes-settling-usage"]').exists()).toBe(true)
    const coverage = panel.find('[data-testid="coverage-marker"]')
    expect(coverage.exists()).toBe(true)
    expect(coverage.text()).toContain('4')
    expect(coverage.text()).toContain('5')
    expect(panel.find('[data-testid="notes-lane-caption"]').text()).toContain('Provider usage truth')
    expect(w.find('[data-testid="lane-caption"]').exists()).toBe(false)
  })

  it('the notes TRIGGER states the provisional/coverage state without being opened', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const trigger = w.find('[data-testid="report-header-notes-trigger"]')
    expect(trigger.exists()).toBe(true)
    expect(trigger.text()).toContain('Settling')
    expect(w.findAll('[data-testid="report-header-notes"]')).toHaveLength(1)
  })

  it('the collapsed settling word follows the WEAKEST clock, not the majority', () => {
    const report = makeReport({
      meta: {
        ...meta,
        providerStates: [
          { vendor: 'anthropic' as const, state: 'settling' as const, settlesAt: '2026-08-30', closeRun: false as const },
          { vendor: 'usage' as const, state: 'estimated' as const, settlesAt: '2026-09-04', closeRun: false as const },
        ],
      },
    })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    expect(w.find('[data-testid="report-header-notes-trigger"]').text()).toContain('Estimated')
  })

  it('collapses to exactly ONE chip, and drops the separate link', () => {
    const report = makeReport({
      meta: { ...meta, coverage: { applicable: true, denominator: null, connected: 4, nonConnected: 0, stale: false } },
    })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    const trigger = w.find('[data-testid="report-header-notes-trigger"]')
    expect(trigger.text()).toBe('Settling')
    expect(trigger.text()).not.toContain('Coverage')
    expect(w.html()).not.toContain('What these figures are')
    expect(w.find('[data-testid="report-header-notes-panel"] [data-testid="coverage-marker"]').text())
      .toContain('Coverage unknown')
  })

  it('an unclaimed denominator with no settling clock still raises the chip', () => {
    const report = makeReport({
      meta: {
        ...meta,
        providerStates: [],
        coverage: { applicable: true, denominator: null, connected: 4, nonConnected: 0, stale: false },
      },
    })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    expect(w.find('[data-testid="report-header-notes-trigger"]').text()).toBe('Coverage unknown')
  })

  it('renders NO chip when nothing is provisional and coverage is claimed', () => {
    const report = makeReport({
      meta: {
        ...meta,
        providerStates: [],
        coverage: { applicable: true, denominator: 5, connected: 5, nonConnected: 0, stale: false },
      },
    })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    expect(w.find('[data-testid="report-header-notes"]').exists()).toBe(false)
  })
})

describe('ScopeAcrossRegionsView — every KPI tile carries its OWN delta (no standalone MoM card)', () => {
  it('rising: the attributed-usage tile carries an up arrow, no RAG-green tint', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const t = w.find('[data-testid="scope-kpi-genuine"]')
    const delta = t.find('[data-testid="kpi-delta"]')
    expect(delta.exists()).toBe(true)
    expect(delta.text()).toContain('\u2191')
    expect(delta.text()).toContain('93%')
    expect(delta.text()).toContain('vs last month')
    expect(t.html()).not.toContain('rag-green')
    expect(t.html()).not.toContain('rag-red')
  })

  it('falling: down arrow, no RAG-red tint', () => {
    const report = makeReport({ kpis: { ...makeReport().kpis, momDeltaPct: -0.2 } })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    const delta = w.find('[data-testid="scope-kpi-genuine"]').find('[data-testid="kpi-delta"]')
    expect(delta.text()).toContain('\u2193')
    expect(delta.text()).toContain('20%')
    expect(delta.html()).not.toContain('rag-red')
    expect(delta.html()).not.toContain('rag-green')
  })

  it('there is no standalone "MoM change" tile to be ambiguous about its lane', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="scope-kpi-mom"]').exists()).toBe(false)
    expect(w.find('[data-testid="scope-kpi-row"]').text()).not.toContain('MoM')
  })

  it('withholds the delta (never hides the figure) when there is no prior operand', () => {
    const report = makeReport({ kpis: { ...makeReport().kpis, momDeltaPct: null } })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    const t = w.find('[data-testid="scope-kpi-genuine"]')
    expect(t.exists()).toBe(true)
    expect(t.find('[data-testid="kpi-delta"]').exists()).toBe(false)
    expect(t.find('[data-testid="kpi-delta-empty"]').text()).toBe('too early to compare')
  })
})

describe('ScopeAcrossRegionsView — Concentration is folded into the Median KPI (fix 6)', () => {
  it('renders NO standalone Concentration card, in either lane', () => {
    for (const lane of ['usage', 'chargeback'] as const) {
      const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false, lane }, global })
      expect(w.find('[data-testid="concentration-card"]').exists()).toBe(false)
      expect(w.find('[data-testid="across-drivers-section"]').text()).not.toContain('Spend concentration')
    }
  })

  it('and does not re-publish the percentiles anywhere else on the page', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="scope-kpi-median"]').exists()).toBe(false)
    expect(w.text()).not.toContain('top 10%')
    expect(w.text()).not.toContain('Power users')
  })
})

describe('ScopeAcrossRegionsView — the Copilot chargeback marker', () => {
  it('shows the "pending" chip in pool-utilisation mode (pre-Wave-0 validation)', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const chip = w.find('[data-testid="scope-copilot-pending"]')
    expect(chip.exists()).toBe(true)
    expect(chip.text().toLowerCase()).toContain('pending')
  })

  it('hides the pending chip once chargeback mode is validated', () => {
    const report = makeReport({ copilot: { mode: 'chargeback', pending: false, chargeableUsd: 120 }, kpis: { genuineUsd: 58, chargeableUsd: 132, anthropicChargeableUsd: 12, tokens: 4000, activeUsers: 3, momDeltaPct: 28 / 30, chargeMomDeltaPct: null, avgPerUserUsd: 58 / 3 } })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false }, global })
    expect(w.find('[data-testid="scope-copilot-pending"]').exists()).toBe(false)
  })
})

describe('ScopeAcrossRegionsView — the §A/§B lane re-lens', () => {
  it('publishes the coverage denominator beside the §A total, naming the whole company', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const note = w.find('[data-testid="budget-coverage-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('the whole company')
    expect(Number(note.attributes('data-total-usd'))).toBe(makeReport().kpis.genuineUsd)
  })

  it('withholds the §A coverage note under a CHARGEBACK headline', () => {
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="budget-coverage-note"]').exists()).toBe(false)
  })

  it('USAGE lane (default): the §A analytics render full-fidelity, region rank reads "Usage by region"', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="across-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-drivers-section"]').exists()).toBe(true)
    expect(w.find('[data-testid="usage-only-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="lane-legend"]').exists()).toBe(false)
    const totals = w.find('[data-testid="surface-hero-totals-legend"]')
    expect(totals.exists()).toBe(true)
    expect(totals.text()).toContain('Claude Code')
    expect(w.find('[data-testid="across-region-rank"]').text()).toContain(
      'Attributed usage by region',
    )
    expect(w.find('[data-testid="scope-kpi-genuine"]').exists()).toBe(true)
    expect(w.find('[data-testid="scope-kpi-tokens"]').exists()).toBe(false)
  })

  it('CHARGEBACK lane: the HEADLINE re-lenses; the tile row does not; §A cards swap to §B', () => {
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    const hero = w.find('[data-testid="scope-hero"]')
    expect(hero.find('[data-testid="scope-hero-total"]').text()).toBe('$12.00')
    expect(hero.find('[data-testid="scope-hero-context"]').text()).toContain('chargeable')

    expect(w.find('[data-testid="scope-kpi-genuine"]').exists()).toBe(true)
    expect(w.find('[data-testid="scope-kpi-chargeable"]').exists()).toBe(true)
    const active = w.find('[data-testid="scope-kpi-active"]')
    expect(active.text()).toContain('Active people')
    expect(active.text()).not.toContain('Billed teammates')
    expect(w.find('[data-testid="scope-kpi-row"]').text()).not.toContain('Billed tokens')
    const caveat = w.find('[data-testid="scope-chargeback-caveat"]').text()
    expect(caveat).toBe('Active people and Median per person are attributed usage in both lenses.')

    expect(w.find('[data-testid="surface-hero-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="surface-donut-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="across-trend-card"]').exists()).toBe(false)
    expect(w.find('[data-testid="chargeback-split-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-dow-card"]').exists()).toBe(false)

    expect(w.find('[data-testid="across-drivers-section"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-drivers-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-top-models"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="usage-only-card"]').length).toBe(0)

    expect(w.find('[data-testid="across-region-rank"]').text()).toContain('Chargeback by region')
  })

  it('CHARGEBACK lane renders ONE page-level LaneLegend (union of the cards\' lanes) and lane-mode cards', () => {
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    const legend = w.find('[data-testid="lane-legend"]')
    expect(legend.exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-claude"]').text()).toContain('Claude Code')
    expect(w.find('[data-testid="lane-legend-claude-ai"]').text()).toContain('Claude Chat')
    expect(w.find('[data-testid="chargeback-split-donut"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-weekly"]').exists()).toBe(true)
    const usage = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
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
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report, pending: false, lane: 'chargeback' },
      global,
    })
    const badge = w.find('[data-testid="chargeback-split-unclassified"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text().toLowerCase()).toContain('needs mapping')
    const donut = w.find('[data-testid="chargeback-split-donut"]')
    expect(donut.exists()).toBe(true)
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
    const zeroTrend: AcrossTrend = {
      ...trend,
      chargeSeries: [
        { day: '2026-07-08', chargeUsd: 0 },
        { day: '2026-07-09', chargeUsd: 0 },
      ],
      chargeLanes: [],
    }
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, trend: zeroTrend, report, pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="lane-legend"]').exists()).toBe(true)
    expect(w.find('[data-testid="lane-legend-copilot-license"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-split-donut"]').exists()).toBe(true)
    const trendCard = w.find('[data-testid="chargeback-trend-card"]')
    expect(trendCard.text()).toContain('by surface')
    expect(w.find('[data-testid="chargeback-trend-lane-empty"]').exists()).toBe(true)
    expect(w.find('[data-testid="chargeback-trend-lanes"]').exists()).toBe(false)
  })

  it('the two lanes’ deltas never cross: each money tile carries its OWN lane’s MoM', () => {
    const report = makeReport({
      kpis: { ...makeReport().kpis, momDeltaPct: null, chargeMomDeltaPct: 0.5 },
    })
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report, pending: false, lane: 'chargeback' }, global })
    const charge = w.find('[data-testid="scope-kpi-chargeable"]')
    expect(charge.find('[data-testid="kpi-delta"]').text()).toContain('↑')
    expect(charge.find('[data-testid="kpi-delta"]').text()).toContain('50%')
    const genuine = w.find('[data-testid="scope-kpi-genuine"]')
    expect(genuine.find('[data-testid="kpi-delta"]').exists()).toBe(false)
    expect(genuine.find('[data-testid="kpi-delta-empty"]').exists()).toBe(true)
  })
})

describe('ScopeAcrossRegionsView — the period band and the rolling band', () => {
  const rangeMeta = { ...meta, range: { from: '2026-06-14', to: '2026-08-02' } }

  it('states the period window ONCE — on the hero, not also on a band header above it', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const period = w.find('[data-testid="across-band-period"]')
    expect(period.exists()).toBe(true)
    expect(period.find('[data-testid="report-band-window"]').exists()).toBe(false)
    expect(period.find('[data-testid="report-band-basis"]').exists()).toBe(false)

    const hero = w.find('[data-testid="scope-hero-line"]')
    expect(hero.find('[data-testid="scope-hero-period"]').text()).toBe('July 2026')
    const context = hero.find('[data-testid="scope-hero-context"]').text()
    expect(context).toContain('attributed usage')
    expect(context).toContain('the whole company')
    expect(context).toContain('full month')

    const rolling = w.find('[data-testid="across-band-rolling"]')
    expect(rolling.find('[data-testid="report-band-window"]').text()).toBe('Last 60 days')
    expect(rolling.find('[data-testid="report-band-basis"]').text()).toContain('rolling')
  })

  it('says on the rolling band that it does NOT sum into the month above it', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(w.find('[data-testid="across-band-rolling"] [data-testid="report-band-note"]').text()).toBe(
      'does not sum into July',
    )
  })

  it('puts every ROLLING-window card inside the rolling band', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const rolling = w.find('[data-testid="across-band-rolling"]')
    for (const id of [
      'surface-hero-card',
      'across-active-trend-card',
      'across-trend-card',
      'spend-per-developer-card',
      'tier-exposure-card',
    ]) {
      expect(rolling.find(`[data-testid="${id}"]`).exists(), `${id} belongs to the rolling band`).toBe(true)
    }
  })

  it('puts every PERIOD-window card inside the period band, and leaks none into the other', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const period = w.find('[data-testid="across-band-period"]')
    for (const id of ['scope-hero', 'across-drivers-section']) {
      expect(period.find(`[data-testid="${id}"]`).exists(), `${id} belongs to the period band`).toBe(true)
    }
    const rolling = w.find('[data-testid="across-band-rolling"]')
    expect(rolling.find('[data-testid="scope-hero"]').exists()).toBe(false)
    expect(rolling.find('[data-testid="across-drivers-section"]').exists()).toBe(false)
  })

  it('does NOT claim two IDENTICAL windows fail to sum, in custom-range mode', () => {
    const report = makeReport({ meta: rangeMeta })
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report, pending: false, trendWindowLabel: '2026-06-14 → 2026-08-02' },
      global,
    })
    expect(w.find('[data-testid="across-band-rolling"] [data-testid="report-band-note"]').text()).toBe(
      'same window as the band above',
    )
    expect(w.find('[data-testid="scope-hero-period"]').text()).toBe('2026-06-14 → 2026-08-02')
  })

  it('carries NO page-level lane legend in the usage lens; the §B one sits with its cards', () => {
    const usage = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    expect(usage.findAll('[data-testid="lane-legend"]')).toHaveLength(0)

    const charge = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    expect(charge.findAll('[data-testid="lane-legend"]')).toHaveLength(1)
    expect(charge.find('[data-testid="across-band-period"] [data-testid="lane-legend"]').exists()).toBe(true)
  })

  it('bands the CHARGEBACK lens by window too — split card period, trend rolling', () => {
    const w = mount(ScopeAcrossRegionsView, {
      props: { ...baseProps, report: makeReport(), pending: false, lane: 'chargeback' },
      global,
    })
    expect(w.find('[data-testid="across-band-period"] [data-testid="chargeback-split-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="across-band-rolling"] [data-testid="chargeback-trend-card"]').exists()).toBe(true)
    expect(w.find('[data-testid="scope-hero-context"]').text()).toContain('chargeable')
  })

  it('orders the rolling band: population → money → money per head → composition', () => {
    const w = mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(), pending: false }, global })
    const html = w.find('[data-testid="across-band-rolling"]').html()
    const at = (id: string) => {
      const i = html.indexOf(`data-testid="${id}"`)
      expect(i, `${id} renders in the rolling band`).toBeGreaterThan(-1)
      return i
    }
    expect(at('across-active-trend-card')).toBeLessThan(at('across-trend-card'))
    expect(at('across-trend-card')).toBeLessThan(at('spend-per-developer-card'))
    expect(at('spend-per-developer-card')).toBeLessThan(at('surface-hero-card'))
    expect(at('surface-hero-card')).toBeLessThan(at('tier-exposure-card'))
  })
})

describe('ScopeAcrossRegionsView: the company opens with a sentence', () => {
  const opening = (over: Partial<AcrossReport>, lane: 'usage' | 'chargeback' = 'usage') =>
    mount(ScopeAcrossRegionsView, { props: { ...baseProps, report: makeReport(over), pending: false, lane }, global })
      .find('[data-testid="across-opening"]')
      .text()

  it('states the hero total, its change, the leading region and the active people, month to date', () => {
    expect(opening({ meta: { ...meta, settledThrough: '2026-07-09' } })).toBe(
      'The company has used $58 so far in July 2026, 93% more than at the same day last month. One region makes up 86% of it, and 3 people were active.',
    )
  })

  it('follows the chargeback lens with the chargeable total', () => {
    expect(opening({ meta: { ...meta, settledThrough: '2026-07-09' } }, 'chargeback')).toMatch(/^The company has \$12 chargeable so far in July 2026/)
  })

  it('gives a custom range without a change', () => {
    const text = opening({ meta: { ...meta, range: { from: '2026-07-01', to: '2026-07-05' } } })
    expect(text).toMatch(/^The company has used \$58 from 2026-07-01 to 2026-07-05\./)
    expect(text).not.toMatch(/more than|less than/)
  })
})
