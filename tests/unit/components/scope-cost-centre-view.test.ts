// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ScopeCostCentreView from '../../../app/components/reporting/ScopeCostCentreView.vue'
import type {
  CostCentreReport,
  CostCentreDrill,
} from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import type { OverSoftCap } from '#shared/reports/types'
import type { UnitPeopleUsage } from '#shared/reports/unit-people'
import { withServerFigures, type OverSoftCapFixture } from '../helpers/over-soft-cap-fixture'
import { BU_LABEL } from '#shared/reports/vocabulary'

const global = {
  stubs: {
    DateRangeControl: true,
    LaneToggle: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
    ActiveUsersTrendCard: true,
    SpendTrendCard: true,
    SpendPerDeveloperCard: true,
    SurfaceHeroCard: true,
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
  coverage: { applicable: true, denominator: 3, connected: 3, nonConnected: 0, stale: false },
  scope: 'cost-centre' as const,
}

function forecast(projectedUsd: number) {
  return {
    asOfDate: '2026-07-02',
    daysElapsed: 2,
    daysInMonth: 31,
    factor: 15.5,
    meteredMtdUsd: projectedUsd / 15.5,
    meteredProjectedUsd: projectedUsd,
    projectedUsd,
  }
}

function makeReport(over: Partial<CostCentreReport> = {}): CostCentreReport {
  return {
    meta,
    laneNote: 'Business Unit burn is usage on the projects each Business Unit leads.',
    cards: [
      { id: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra', burnUsd: 120, chargeUsd: 90, allocationUsd: 100, utilisation: 1.2, exhaustionDate: '2026-07-13', forecast: forecast(775), asOfDate: '2026-07-02' },
      { id: 'b', code: 'b', displayName: 'Practice B', regionCode: 'rb', burnUsd: 85, chargeUsd: 60, allocationUsd: 100, utilisation: 0.85, exhaustionDate: '2026-07-20', forecast: forecast(500), asOfDate: '2026-07-02' },
      { id: 'c', code: 'c', displayName: 'Practice C', regionCode: 'rc', burnUsd: 40, chargeUsd: 25, allocationUsd: 100, utilisation: 0.4, exhaustionDate: null, forecast: forecast(300), asOfDate: '2026-07-02' },
      { id: 'd', code: 'd', displayName: 'Practice D', regionCode: 'rd', burnUsd: 10, chargeUsd: 0, allocationUsd: null, utilisation: null, exhaustionDate: null, forecast: forecast(60), asOfDate: '2026-07-02' },
    ],
    summary: {
      totalBurnUsd: 255,
      totalAllocationUsd: 300,
      countOverBudget: 1,
      countNearBudget: 1,
      countOnTrack: 1,
      countNotStarted: 0,
      countNoAllocation: 1,
      asOfDate: '2026-07-02',
    },
    ...over,
  }
}

function makeOverSoftCap(over: Partial<OverSoftCapFixture> = {}): OverSoftCap {
  return withServerFigures({
    softCapUsd: 100,
    rosterCount: 4,
    rosterUsd: 1210,
    allocatedUsd: 690,
    unallocatedUsd: 520,
    over: [
      {
        teammateId: 't1', teammate: 'Phil H', unallocatedUsd: 400, capMultiple: 4,
        taggedRate: 0.5, projects: 2, group: 'on-projects',
      },
      {
        teammateId: 't2', teammate: 'Dana W', unallocatedUsd: 110, capMultiple: 1.1,
        taggedRate: 0, projects: 0, group: 'on-no-project',
      },
    ],
    withinAllowance: { teammates: 2, unallocatedUsd: 10, fullyAllocated: 1 },
    ...over,
  })
}

const emptyOverSoftCap: OverSoftCap = withServerFigures({
  softCapUsd: 100,
  rosterCount: 3,
  rosterUsd: 0,
  allocatedUsd: 0,
  unallocatedUsd: 0,
  over: [],
  withinAllowance: { teammates: 3, unallocatedUsd: 0, fullyAllocated: 0 },
})

function peopleRows(): CostCentreDrill['people']['rows'] {
  return [
    { key: 'ph', label: 'Phil H', usd: 90, sharePct: 0.6257, spendClass: 'indicative' },
    { key: 'al', label: 'alice', usd: 33.83, sharePct: 0.2352, spendClass: 'indicative' },
    { key: 'el', label: 'ellen', usd: 20, sharePct: 0.1391, spendClass: 'indicative' },
  ]
}

function budgetRows(): CostCentreDrill['budgets']['rows'] {
  return [
    { key: 'p1', label: 'Apollo', usd: 150, sharePct: 0.7895, spendClass: 'indicative', budgetUsd: 200 },
    { key: 'p2', label: 'Borealis', usd: 40, sharePct: 0.2105, spendClass: 'indicative', budgetUsd: null },
  ]
}

function makeDrill(over: Partial<CostCentreDrill> = {}): CostCentreDrill {
  return {
    kpis: {
      genuineUsd: 1050,
      chargeableUsd: 820,
      activeUsers: 14,
      momDeltaPct: null,
      chargeMomDeltaPct: null,
    },
    copilot: { pending: true },
    forecast: null,
    budgetCoverage: {
      totalUsd: 1050,
      budgetedUsd: 700,
      taggedNoBudgetUsd: 200,
      untaggedUsd: 150,
      unmatchedUsd: 0,
      scopeLabel: 'AI Apps & Data',
    },
    meta,
    cc: { id: 'a', code: 'a', displayName: 'Practice A', regionCode: 'ra' },
    overSoftCap: makeOverSoftCap(),
    burnUsd: 143.83,
    chargeUsd: 96.4,
    copilotChargebackPartialMonth: false,
    vendor: { claudeUsd: 143.83, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
    allocationUsd: 500,
    axis: 'project',
    headlineUsd: 190,
    denominatorLabel: "this cost centre's projects",
    rows: budgetRows(),
    budgets: { rows: budgetRows(), headlineUsd: 190, denominatorLabel: "this cost centre's projects" },
    people: { rows: peopleRows(), headlineUsd: 143.83, denominatorLabel: 'cost-centre burn' },
    ...over,
  }
}

const baseProps = {
  exportParams: { scope: 'cost-centre', report: 'cards', month: '2026-07' },
  exportFilename: 'tokenscope-business-units-2026-07.csv',
  budgetsExportParams: { scope: 'cost-centre', report: 'drivers', cc: 'a', axis: 'project', month: '2026-07' },
  budgetsExportFilename: 'tokenscope-business-unit-drivers-project-2026-07.csv',
  peopleExportParams: { scope: 'cost-centre', report: 'drivers', cc: 'a', axis: 'teammate', month: '2026-07' },
  peopleExportFilename: 'tokenscope-business-unit-drivers-teammate-2026-07.csv',
  drillPending: false,
}

const gridSeen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="cc-grid-data"]').exists(),
})

describe('ScopeCostCentreView — the grid four exclusive states', () => {
  it('SKELETON while pending with no data', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: null, drill: null, isDrill: false, pending: true } })
    expect(gridSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the grid fetch failed', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: null, drill: null, isDrill: false, pending: false, error: new Error('boom') } })
    const s = gridSeen(w)
    expect(s.error).toBe(true)
    expect([s.skeleton, s.empty, s.data]).toEqual([false, false, false])
  })

  it('EMPTY when there are no cost centres in scope', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport({ cards: [] }), drill: null, isDrill: false, pending: false } })
    expect(gridSeen(w)).toEqual({ skeleton: false, error: false, empty: true, data: false })
  })

  it('DATA renders the budget tracker + summary strip + export', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(gridSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    expect(w.find('[data-testid="cc-summary-strip"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-budget-table"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-row-a"]').exists()).toBe(true)
    expect(w.find('[data-testid="export-csv-button"]').exists()).toBe(true)
  })

  it('requirement 5, one popover deeper: every provider clock + the coverage marker survive the collapse (D8b)', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(w.find('[data-testid="cc-settling"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-header-notes-trigger"]').text()).toBe('Settling')
    const panel = w.find('[data-testid="cc-header-notes-panel"]')
    expect(panel.find('[data-testid="cc-notes-settling-anthropic"]').exists()).toBe(true)
    expect(panel.find('[data-testid="cc-notes-settling-usage"]').exists()).toBe(true)
    const coverage = w.find('[data-testid="coverage-marker"]')
    expect(coverage.exists()).toBe(true)
    expect(coverage.text()).toContain('Coverage known')
    expect(coverage.attributes('title')).toContain('3 of 3')
  })
})

describe('ScopeCostCentreView — the RAG budget states are visually distinct', () => {
  it('over / near / on-track rows carry their reserved status label; no-budget is clean', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    expect(w.find('[data-testid="cc-row-a"]').text()).toContain('Over budget')
    expect(w.find('[data-testid="cc-row-b"]').text()).toContain('Near budget')
    expect(w.find('[data-testid="cc-row-c"]').text()).toContain('On track')
    const noBudget = w.find('[data-testid="cc-row-d"]')
    expect(noBudget.text()).toContain('No budget set')
    expect(noBudget.text()).toContain('Set an allocation to track burn against budget')
    expect(noBudget.text()).not.toContain('On track')
  })

  it('a budgeted row renders a projected-exhaustion DATE and a separate run-rate DOLLAR', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    const exhaustion = w.find('[data-testid="cc-row-exhaustion-a"]')
    expect(exhaustion.exists()).toBe(true)
    expect(exhaustion.text()).toContain('2026-07-13')
    expect(exhaustion.text().toLowerCase()).toContain('budget')
    const rowA = w.find('[data-testid="cc-row-a"]')
    expect(rowA.text()).toContain('$775')
    expect(w.find('[data-testid="cc-row-exhaustion-c"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-row-c"]').text()).toContain('$300')
  })
})

const drillSeen = (w: ReturnType<typeof mount>) => ({
  skeleton: w.find('[data-testid="report-skeleton"]').exists(),
  error: w.find('[data-testid="fetch-error-banner"]').exists(),
  empty: w.find('[data-testid="report-empty"]').exists(),
  data: w.find('[data-testid="cc-drill-data"]').exists(),
})

describe('ScopeCostCentreView — the drill four exclusive states', () => {
  it('SKELETON while the drill is pending with no drill data', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillPending: true } })
    expect(drillSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('ERROR when the drill fetch failed (e.g. a 403 anti-IDOR)', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillError: new Error('403') } })
    expect(drillSeen(w).error).toBe(true)
  })

  it('EMPTY when the cost centre has no burn, NO CHARGE, no budget rows and its roster consumed nothing', () => {
    const drill = makeDrill({
      burnUsd: 0,
      chargeUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: emptyOverSoftCap,
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: true, data: false })
  })

  it('STILL empty when the month is $0 — but it ACKNOWLEDGES the rolling band', () => {
    const drill = makeDrill({
      burnUsd: 0,
      chargeUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: emptyOverSoftCap,
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const trend = {
      window: { from: '2026-06-11', to: '2026-08-09' },
      windowDays: 60,
      series: [{ day: '2026-07-01', key: 'claude-code' as const, value: 92.94 }],
      activeTrend: { points: [], toolKeys: [] },
      usageWeeklyLanes: [],
      perDeveloper: { points: [], deltas: null },
    } as unknown as NonNullable<Parameters<typeof mount>[1]>
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false, trend },
    })
    expect(drillSeen(w).empty).toBe(true)
    expect(w.find('[data-testid="report-empty"]').text()).toMatch(
      /rolling window below covers a different range and does carry spend/i,
    )
  })

  it('says nothing about the band when the band is flat — no caveat for a non-event', () => {
    const drill = makeDrill({
      burnUsd: 0,
      chargeUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: emptyOverSoftCap,
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const trend = {
      window: { from: '2026-06-11', to: '2026-08-09' },
      windowDays: 60,
      series: [{ day: '2026-07-01', key: 'claude-code' as const, value: 0 }],
      activeTrend: { points: [], toolKeys: [] },
      usageWeeklyLanes: [],
      perDeveloper: { points: [], deltas: null },
    } as unknown as NonNullable<Parameters<typeof mount>[1]>
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false, trend },
    })
    expect(drillSeen(w).empty).toBe(true)
    expect(w.find('[data-testid="report-empty"]').text()).not.toMatch(/rolling window below/i)
  })

  it('the empty state never asserts WHY the BU is empty', () => {
    const drill = makeDrill({
      burnUsd: 0,
      chargeUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: { ...emptyOverSoftCap, rosterCount: 0 },
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    const txt = w.find('[data-testid="report-empty"]').text()
    expect(txt).not.toMatch(/so there is no usage to report/i)
    expect(txt).toMatch(/no-one is currently homed/i)
    expect(txt).toMatch(/follows the project it is tagged to/i)
  })

  it('NOT empty when the burn is $0 but the centre is CHARGED — §B money is not "no usage"', () => {
    const drill = makeDrill({
      burnUsd: 0,
      chargeUsd: 96.4,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: emptyOverSoftCap,
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
  })

  it('NOT empty when the burn is $0 but the roster is over the cap — the case the card exists for', () => {
    const drill = makeDrill({ burnUsd: 0, vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 }, rows: [] })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    expect(w.find('[data-testid="cc-over-soft-cap"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-osc-headline"]').text()).toContain('$510')
  })

  it('is NOT empty when the BUDGET axis carries money the burn axis structurally cannot', () => {
    const drill = makeDrill({
      burnUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
    })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    expect(w.find('[data-testid="cc-hero-budgets"]').text()).toContain('Apollo')
  })

  it('DATA renders the burn headline, the vendor donut, BOTH heroes + an export each', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    expect(drillSeen(w)).toEqual({ skeleton: false, error: false, empty: false, data: true })
    const headline = w.find('[data-testid="cc-burn-headline"]')
    expect(headline.text()).toContain('$143.83')
    expect(headline.text()).toContain('$500.00')
    expect(w.find('[data-testid="cc-drill-vendor-split"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-hero-budgets"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-hero-people"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="drivers-table"]')).toHaveLength(2)
    expect(w.find('[data-testid="cc-drill-lane-note"]').text().toLowerCase()).toContain(
      "not a person's total usage",
    )
    expect(w.find('[data-testid="cc-showback-vs-chargeable"]').exists()).toBe(false)
    expect(w.findAll('[data-testid="export-csv-button"]')).toHaveLength(2)
  })

  it('BUDGETS leads and PEOPLE follows — the unit of account is the budget (D1)', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const heroes = w
      .find('[data-testid="cc-drill-heroes"]')
      .findAll(':scope > section')
      .map((h) => h.attributes('data-testid'))
    expect(heroes).toEqual(['cc-hero-budgets', 'cc-hero-people'])
  })

  it('offers NO pivot selector — the owner sees both questions at once', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    expect(w.find('[data-testid="drivers-axis"]').exists()).toBe(false)
  })

  it('the top spender whose placement MOVED still appears in the PEOPLE hero (the bug fix)', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const people = w.find('[data-testid="cc-hero-people"]')
    expect(people.exists()).toBe(true)
    expect(people.text()).toContain('Phil H')
    const sumbacks = w.findAll('[data-testid="drivers-sumback"]')
    expect(sumbacks).toHaveLength(2)
    expect(sumbacks.map((s) => s.attributes('data-mismatch'))).toEqual(['false', 'false'])
  })

  it('neither hero truncates — every row it is handed is rendered', () => {
    const many = Array.from({ length: 63 }, (_, i) => ({
      key: `p${i}`,
      label: `Budget ${i}`,
      usd: 100 - i,
      sharePct: (100 - i) / 4221,
      spendClass: 'indicative' as const,
      budgetUsd: 500,
    }))
    const drill = makeDrill({
      budgets: { rows: many, headlineUsd: 4221, denominatorLabel: "this cost centre's projects" },
    })
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false } })
    const budgetTable = w.find('[data-testid="cc-hero-budgets"] [data-testid="drivers-table"]')
    expect(budgetTable.findAll('tbody tr')).toHaveLength(63)
    expect(budgetTable.text()).toContain('Budget 62')
  })

  it('the BUDGETS hero carries consumption against each budget, not a share of the scope', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const budgets = w.find('[data-testid="cc-hero-budgets"]')
    const apollo = budgets.find('[data-testid="drivers-budget-p1"]').text().replace(/\s+/g, ' ')
    expect(apollo).toContain('75%')
    expect(apollo).toContain('$200.00')
    const borealis = budgets.find('[data-testid="drivers-budget-p2"]').text()
    expect(borealis).toContain('no budget set')
    expect(borealis).not.toContain('0%')
    expect(w.find('[data-testid="cc-hero-people"] [data-testid="drivers-budget-ph"]').exists()).toBe(false)
  })

  it('names the cost-centre allocation as DERIVED from its budgets', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const headline = w.find('[data-testid="cc-burn-headline"]').text().replace(/\s+/g, ' ')
    expect(headline).toContain('derived')
    expect(headline.toLowerCase()).toContain("roll-up of this business unit's budgets")
  })

  it("the BUDGETS hero names its DIFFERENT denominator on its face", () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false } })
    const note = w.find('[data-testid="cc-drill-project-axis-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('$190.00')
    expect(note.text()).toContain('$143.83')
  })

  it('states the HOMING rule the way the lane actually works', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false },
    })
    const note = w.find('[data-testid="cc-drill-project-axis-note"]').text().replace(/\s+/g, ' ')
    expect(note).not.toContain('homed by where usage was emitted')
    expect(note).toContain('not meant to match it')
    expect(note).not.toContain('A budget is homed by the cost centre that owns it')
    const lane = w.find('[data-testid="cc-drill-lane-note"]').text().replace(/\s+/g, ' ')
    expect(lane).toContain(`homed to this ${BU_LABEL}`)
    expect(lane).toContain("not a person's total usage")
    expect(lane).not.toContain('Money lands here two ways')
    expect(lane).not.toContain('Finance tab')
  })

  it('each hero states ITS OWN clamp — neither borrows the other’s sentence', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill: makeDrill(), isDrill: true, pending: false },
    })
    const peopleNote = w.find('[data-testid="cc-hero-people-note"]').text().replace(/\s+/g, ' ')
    expect(peopleNote).toContain(`homed to this ${BU_LABEL}`)
    expect(peopleNote).toContain('not their total usage')
    expect(peopleNote).not.toContain(`spend on this ${BU_LABEL}'s budgets`)
    expect(peopleNote).not.toContain('no session to tag')

    const budgetsNote = w.find('[data-testid="cc-hero-budgets-note"]').text().replace(/\s+/g, ' ')
    expect(budgetsNote).toContain(`for the budgets this ${BU_LABEL} owns`)
    expect(budgetsNote).not.toContain(`homed to this ${BU_LABEL}`)
  })
})

describe('ScopeCostCentreView — the §A/§B lane re-lens (grid)', () => {
  it('USAGE lane (default): the summary primary tile is Total burn; rows show burn', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false } })
    const primary = w.find('[data-testid="cc-summary-primary"]')
    expect(primary.text()).toContain('Total burn')
    expect(primary.text()).toContain('$255')
    expect(w.find('[data-testid="cc-row-a"]').text()).toContain('$120')
  })

  it('CHARGEBACK lane: primary tile is Total chargeback; rows show §B charge with burn-derived RAG/run-rate/exhaustion suppressed', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false, lane: 'chargeback' } })
    const primary = w.find('[data-testid="cc-summary-primary"]')
    expect(primary.text()).toContain('Total chargeback')
    expect(primary.text()).toContain('$175')
    const rowA = w.find('[data-testid="cc-row-a"]')
    expect(rowA.text()).toContain('$90')
    expect(rowA.text().toLowerCase()).toContain('chargeback')
    expect(rowA.text()).toContain('allocated')
    expect(rowA.text()).not.toContain('Over budget')
    expect(rowA.text().toLowerCase()).not.toContain('on track for')
    expect(w.find('[data-testid="cc-row-exhaustion-a"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-summary-scope-note"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-budget-scope-note"]').exists()).toBe(true)
    expect(w.text()).not.toContain('Over budget')
  })
})

describe('ScopeCostCentreView — the four states are EXHAUSTIVE (never a blank body)', () => {
  it('GRID: renders the skeleton when there is no report, nothing in flight and no error', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: null, drill: null, isDrill: false, pending: false },
    })
    expect(gridSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('DRILL: renders the skeleton when there is no drill, nothing in flight and no error', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill: null, isDrill: true, pending: false, drillPending: false },
    })
    expect(drillSeen(w)).toEqual({ skeleton: true, error: false, empty: false, data: false })
  })

  it('GRID: every (report x pending x error) combination renders exactly one state', () => {
    for (const report of [null, makeReport()]) {
      for (const pending of [true, false]) {
        for (const error of [undefined, new Error('boom')]) {
          const w = mount(ScopeCostCentreView, {
            global,
            props: { ...baseProps, report, drill: null, isDrill: false, pending, error },
          })
          const lit = Object.entries(gridSeen(w)).filter(([, on]) => on).map(([k]) => k)
          expect(lit, `report=${report ? 'set' : 'null'} pending=${pending} error=${Boolean(error)}`).toHaveLength(1)
        }
      }
    }
  })

  it('DRILL: every (drill x drillPending x drillError) combination renders exactly one state', () => {
    for (const drill of [null, makeDrill()]) {
      for (const drillPending of [true, false]) {
        for (const drillError of [undefined, new Error('403')]) {
          const w = mount(ScopeCostCentreView, {
            global,
            props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false, drillPending, drillError },
          })
          const lit = Object.entries(drillSeen(w)).filter(([, on]) => on).map(([k]) => k)
          expect(lit, `drill=${drill ? 'set' : 'null'} pending=${drillPending} error=${Boolean(drillError)}`).toHaveLength(1)
        }
      }
    }
  })
})

describe('ScopeCostCentreView — the unattributed gap is stated, not hidden', () => {
  it('says the totals do not sum to the whole-company figure, and why', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false },
    })
    const note = w.find('[data-testid="cc-unattributed-gap-note"]')
    expect(note.exists()).toBe(true)
    const t = note.text().toLowerCase()
    expect(t).toContain('no teammate')
    expect(t).toContain('do not sum')
  })

  it('states it in chargeback mode too — the gap is not lane-specific', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(), drill: null, isDrill: false, pending: false, lane: 'chargeback' },
    })
    expect(w.find('[data-testid="cc-unattributed-gap-note"]').exists()).toBe(true)
  })
})

describe('ScopeCostCentreView: the people breakdown (Count everyone)', () => {
  const peopleUsage = (over: Partial<UnitPeopleUsage> = {}): UnitPeopleUsage => ({
    totalUsd: 200,
    ownTagUsd: 20,
    ownDefaultUsd: 10,
    assignedUsd: 100,
    notBrokenDownUsd: 70,
    peopleWithUsage: 40,
    peopleSignedIn: 6,
    peopleNoAmount: 0,
    canAssign: true,
    ...over,
  })
  const reportWithPeople = () => {
    const report = makeReport()
    return { ...report, cards: report.cards.map((c) => ({ ...c, peopleUsage: peopleUsage() })) }
  }
  const stubs = { ...global.stubs, NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' } }
  const list = (props: Record<string, unknown> = {}) =>
    mount(ScopeCostCentreView, {
      global: { stubs },
      props: { ...baseProps, report: reportWithPeople(), drill: null, isDrill: false, pending: false, ...props },
    })
  const emptyDrill = (over: Partial<CostCentreDrill> = {}) =>
    makeDrill({
      burnUsd: 0,
      chargeUsd: 0,
      vendor: { claudeUsd: 0, copilotUsd: 0, codexUsd: 0, otherUsd: 0 },
      rows: [],
      overSoftCap: emptyOverSoftCap,
      budgets: { rows: [], headlineUsd: 0, denominatorLabel: "this cost centre's projects" },
      people: { rows: [], headlineUsd: 0, denominatorLabel: 'cost-centre burn' },
      ...over,
    })
  const drillView = (drill: CostCentreDrill, props: Record<string, unknown> = {}) =>
    mount(ScopeCostCentreView, {
      global: { stubs },
      props: { ...baseProps, report: makeReport(), drill, isDrill: true, pending: false, ...props },
    })

  it('the list shows one row per Business Unit above the budget tracker, headed by the report\'s period', () => {
    const w = list()
    const table = w.find('[data-testid="cc-people-breakdown"]')
    expect(table.exists()).toBe(true)
    expect(table.findAll('[data-testid^="cc-people-row-"]')).toHaveLength(4)
    expect(table.findAll('thead th').map((h) => h.text())).toContain('2026-07')
    const html = w.html()
    expect(html.indexOf('data-testid="cc-people-breakdown"')).toBeLessThan(html.indexOf('data-testid="cc-budget-table"'))
    expect(w.find('[data-testid="cc-budget-table"]').exists()).toBe(true)
  })

  it('without the figure (the preview is off) the list draws nothing for it', () => {
    const w = list({ report: makeReport() })
    expect(w.find('[data-testid="cc-people-breakdown"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-budget-table"]').exists()).toBe(true)
  })

  it('it is a usage figure: not drawn in the chargeback lens', () => {
    expect(list({ lane: 'chargeback' }).find('[data-testid="cc-people-breakdown"]').exists()).toBe(false)
  })

  it('opening a unit from the people table drills like the tracker does', async () => {
    const w = list()
    await w.find('[data-testid="cc-people-open-b"]').trigger('click')
    expect(w.emitted('drill')).toEqual([['b']])
  })

  it('the unit\'s own page carries the same breakdown, with its legend and amounts', () => {
    const w = drillView(makeDrill({ peopleUsage: peopleUsage() }))
    const card = w.find('[data-testid="cc-people-breakdown-card"]')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('Practice A people')
    expect(card.find('[data-testid="cc-people-card-tagged"]').text()).toBe('15%')
    expect(card.find('[data-legend="assigned"]').text().replace(/\s+/g, ' ')).toBe('Assigned by a manager $100.00')
    expect(card.find('[data-testid="cc-people-card-assign"]').attributes('href')).toBe(
      '/assignments?assign=1&unit=a',
    )
  })

  it('the unit\'s own page draws nothing for it without the figure, or in the chargeback lens', () => {
    expect(drillView(makeDrill()).find('[data-testid="cc-people-breakdown-card"]').exists()).toBe(false)
    expect(
      drillView(makeDrill({ peopleUsage: peopleUsage() }), { lane: 'chargeback' })
        .find('[data-testid="cc-people-breakdown-card"]')
        .exists(),
    ).toBe(false)
  })

  it('a unit whose people have usage is not "empty", even with no burn, charge, rows or roster money', () => {
    const w = drillView(emptyDrill({ peopleUsage: peopleUsage({ totalUsd: 70, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0 }) }))
    expect(w.find('[data-testid="report-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-people-card-unclaimed"]').text().replace(/\s+/g, ' ')).toContain(
      'Practice A: $70.00 nobody has claimed.',
    )
  })

  it('a unit whose people have no usage either is still the empty state', () => {
    const none = peopleUsage({
      totalUsd: 0, ownTagUsd: 0, ownDefaultUsd: 0, assignedUsd: 0, notBrokenDownUsd: 0, peopleWithUsage: 0, peopleSignedIn: 0,
    })
    expect(drillView(emptyDrill({ peopleUsage: none })).find('[data-testid="report-empty"]').exists()).toBe(true)
    expect(drillView(emptyDrill()).find('[data-testid="report-empty"]').exists()).toBe(true)
  })
})
