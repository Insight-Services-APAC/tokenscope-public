// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { ref } from 'vue'
import { withServerFigures } from '../helpers/over-soft-cap-fixture'
import { mount } from '@vue/test-utils'
import ScopeCostCentreView from '../../../app/components/reporting/ScopeCostCentreView.vue'
import type {
  CostCentreReport,
  CostCentreDrill,
} from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import type { CostCentreScope, DriverRow, OverSoftCap } from '#shared/reports/types'

const global = {
  stubs: {
    DateRangeControl: true,
    LaneToggle: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
    ReportingLineCard: true,
  },
}

const meta = {
  month: '2026-07',
  monthFloor: '2026-01',
  asOfDate: '2026-07-10',
  providerStates: [],
  coverage: { applicable: true, denominator: 3, connected: 3, nonConnected: 0, stale: false },
  scope: 'cost-centre' as const,
}

const ONE_OPTION: CostCentreScope = {
  options: [{ id: 'cc-1', displayName: 'AI Apps & Data', regionCode: 'apac', owned: true }],
  defaultCcId: 'cc-1',
  scopeLabel: 'AI Apps & Data',
}
const THREE_OPTIONS: CostCentreScope = {
  options: [
    { id: 'cc-0', displayName: 'APAC · CTO', regionCode: 'apac', owned: false },
    { id: 'cc-1', displayName: 'AI Apps & Data', regionCode: 'apac', owned: true },
    { id: 'cc-2', displayName: 'EMEA · CTO', regionCode: 'emea', owned: false },
  ],
  defaultCcId: 'cc-1',
  scopeLabel: 'AI Apps & Data',
}

function makeReport(scope: CostCentreScope | undefined = ONE_OPTION): CostCentreReport {
  return {
    meta,
    laneNote: '',
    scope,
    cards: [
      { id: 'cc-1', code: 'c1', displayName: 'AI Apps & Data', regionCode: 'apac', burnUsd: 120, chargeUsd: 90, allocationUsd: 100, utilisation: 1.2, exhaustionDate: null, forecast: null, asOfDate: null },
      { id: 'cc-2', code: 'c2', displayName: 'EMEA · CTO', regionCode: 'emea', burnUsd: 0, chargeUsd: 0, allocationUsd: 500, utilisation: 0, exhaustionDate: null, forecast: null, asOfDate: null },
    ],
    summary: {
      totalBurnUsd: 120,
      totalAllocationUsd: 600,
      countOverBudget: 1,
      countNearBudget: 0,
      countOnTrack: 0,
      countNotStarted: 1,
      countNoAllocation: 0,
      asOfDate: null,
    },
  }
}

const emptyOverSoftCap: OverSoftCap = withServerFigures({
  softCapUsd: 100,
  rosterCount: 14,
  rosterUsd: 1000,
  allocatedUsd: 1000,
  unallocatedUsd: 0,
  over: [],
  withinAllowance: { teammates: 14, unallocatedUsd: 0, fullyAllocated: 14 },
})

const PEOPLE_ROWS: DriverRow[] = Array.from({ length: 14 }, (_, i) => ({
  key: `t${i}`,
  label: `Person ${i}`,
  usd: 140 - i * 10,
  sharePct: (140 - i * 10) / 1050,
  spendClass: 'indicative' as const,
  ...(i === 0
    ? {
        tierBreakdown: [
          { band: 'frontier' as const, label: 'Frontier', usd: 100 },
          { band: 'unclassified' as const, label: 'Unclassified', usd: 40 },
        ],
      }
    : {}),
}))

const PROJECT_ROWS: DriverRow[] = [
  {
    key: 'p1', label: 'Atlas', usd: 570, sharePct: 0.57, spendClass: 'indicative',
    budgetUsd: 500, scopeShareUsd: 400, scopeShareLabel: 'this cost centre',
    dims: { project_code: 'ATLAS' },
  },
  {
    key: 'p2', label: 'Data Platform Migration', usd: 200, sharePct: 0.2,
    spendClass: 'indicative', budgetUsd: null, scopeShareUsd: 200,
    scopeShareLabel: 'this cost centre',
  },
  {
    key: 'p3', label: 'Customer Zero', usd: 100, sharePct: 0.1, spendClass: 'indicative',
    budgetUsd: 400, scopeShareUsd: 25, scopeShareLabel: 'this cost centre',
  },
  { key: '__no_project', label: 'Not on a project', usd: 130, sharePct: 0.13, spendClass: 'indicative' },
]

function makeDrill(over: Partial<CostCentreDrill> = {}): CostCentreDrill {
  return {
    meta,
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
    cc: { id: 'cc-1', code: 'c1', displayName: 'AI Apps & Data', regionCode: 'apac' },
    overSoftCap: emptyOverSoftCap,
    burnUsd: 1050,
    vendor: { claudeUsd: 1050, copilotUsd: 0, otherUsd: 0 },
    allocationUsd: 900,
    axis: 'project',
    headlineUsd: 1000,
    denominatorLabel: "this cost centre's projects, and burn on none",
    rows: PROJECT_ROWS,
    budgets: {
      rows: PROJECT_ROWS,
      headlineUsd: 1000,
      denominatorLabel: "this cost centre's projects, and burn on none",
    },
    people: { rows: PEOPLE_ROWS, headlineUsd: 1050, denominatorLabel: 'cost-centre burn' },
    ...over,
  }
}

const baseProps = {
  exportParams: {},
  exportFilename: 'x.csv',
  budgetsExportParams: {},
  budgetsExportFilename: 'b.csv',
  peopleExportParams: {},
  peopleExportFilename: 'p.csv',
  drillPending: false,
}

const scoped = (scope?: CostCentreScope, extra: Record<string, unknown> = {}) =>
  mount(ScopeCostCentreView, {
    global,
    props: {
      ...baseProps,
      report: makeReport(scope),
      drill: makeDrill(),
      isDrill: true,
      pending: false,
      ...extra,
    },
  })

describe('T23 — the page lands scoped, names the centre, and only selects where there is a choice', () => {
  it('names the centre it is showing', () => {
    const w = scoped()
    const line = w.find('[data-testid="cc-scope-line"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).toContain('AI Apps & Data')
  })

  it('ONE option is a LABEL, not a selector', () => {
    const w = scoped(ONE_OPTION)
    expect(w.find('[data-testid="cc-scope-selector"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-scope-label"]').text()).toBe('AI Apps & Data')
  })

  it('a real choice gets a real control, listing every centre the reader holds', () => {
    const w = scoped(THREE_OPTIONS)
    const sel = w.find('[data-testid="cc-scope-selector"]')
    expect(sel.exists()).toBe(true)
    expect(sel.findAll('option').map((o) => o.text().trim())).toEqual([
      'AI Apps & Data', 'APAC · CTO', 'EMEA · CTO',
    ])
    expect(sel.findAll('optgroup').map((g) => g.attributes('label'))).toEqual(['Yours', 'APAC', 'EMEA'])
    expect((sel.element as HTMLSelectElement).value).toBe('cc-1')
  })

  it('picking a centre asks the CONTAINER to rescope — the view never writes the URL', () => {
    const w = scoped(THREE_OPTIONS)
    const sel = w.find('[data-testid="cc-scope-selector"]')
    ;(sel.element as HTMLSelectElement).value = 'cc-2'
    sel.trigger('change')
    expect(w.emitted('drill')?.at(-1)).toEqual(['cc-2'])
  })

  it('renders in the UNSCOPED state too, so the architecture switch is never silent', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...baseProps, report: makeReport(THREE_OPTIONS), drill: null, isDrill: false, pending: false },
    })
    const line = w.find('[data-testid="cc-scope-line"]')
    expect(line.exists()).toBe(true)
    expect(line.text()).toContain('AI Apps & Data')
  })

  it('the lane toggle is PRESENT while scoped — the owner needs both lanes', () => {
    const w = scoped()
    expect(w.findComponent({ name: 'LaneToggle' }).exists()).toBe(true)
    expect(w.find('[data-testid="cc-usage-lane-pill"]').exists()).toBe(false)
  })

  it('in the chargeback lens the §A tables SAY they are still §A', () => {
    const w = scoped(undefined, { lane: 'chargeback' })
    expect(w.find('[data-testid="cc-drill-lane-mismatch"]').exists()).toBe(true)
  })
})

describe('T24 — two lists side by side, no pivot chips, no truncation', () => {
  it('renders BOTH tables', () => {
    const w = scoped()
    expect(w.find('[data-testid="cc-hero-budgets"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-hero-people"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="drivers-table"]')).toHaveLength(2)
  })

  it('offers NO pivot chips — the prototype draws them only at company and region scope', () => {
    const w = scoped()
    expect(w.find('[data-testid="drivers-axis"]').exists()).toBe(false)
  })

  it('a 14-person centre lists 14 people — including the fourteenth, whom a top-10 drops', () => {
    const w = scoped()
    const people = w.find('[data-testid="cc-hero-people"] [data-testid="drivers-table"]')
    expect(people.findAll('tbody tr')).toHaveLength(14)
    expect(people.text()).toContain('Person 13')
  })

  it('the ranking is drawn ONCE per hero — in the table, by the column that names it', () => {
    const w = scoped()
    expect(w.findAll('[data-testid="drivers-col-bar"]')).toHaveLength(2)
    const people = w.find('[data-testid="cc-hero-people"]')
    expect(people.findAll('[data-testid^="drivers-bar-"]')).toHaveLength(14)
  })
})

describe('T25 — the project row carries both operands', () => {
  it("shows the project's own total AND this cost centre's share of it", () => {
    const w = scoped()
    const row = w.find('[data-testid="cc-hero-budgets"]').findAll('tbody tr')[0]!
    const text = row.text().replace(/\s+/g, ' ')
    expect(text).toContain('$570.00')
    const share = w.find('[data-testid="drivers-scope-share-p1"]')
    expect(share.exists()).toBe(true)
    expect(share.text()).toContain('$400.00')
    expect(share.text()).toContain('this cost centre')
  })

  it('a project this centre barely touched says so, instead of claiming the whole total', () => {
    const w = scoped()
    expect(w.find('[data-testid="drivers-scope-share-p3"]').text()).toContain('$25.00')
  })

  it('the "Not on a project" row shows ONE figure — the two are the same by construction', () => {
    const w = scoped()
    expect(w.find('[data-testid="drivers-scope-share-__no_project"]').exists()).toBe(false)
  })
})

describe('T30 — the Projects table: share, this month, against budget, and the money on none', () => {
  it('names all four columns, so two bars on one row are not read as two series', () => {
    const w = scoped()
    const head = w.find('[data-testid="cc-hero-budgets"] thead').text().replace(/\s+/g, ' ')
    expect(head).toContain('Share of spend')
    expect(head).toContain('Against budget')
    expect(head).toContain('2026-07')
  })

  it('renders a share-of-spend bar per row', () => {
    const w = scoped()
    const budgets = w.find('[data-testid="cc-hero-budgets"]')
    expect(budgets.find('[data-testid="drivers-bar-p1"]').exists()).toBe(true)
    expect(budgets.find('[data-testid="drivers-bar-__no_project"]').exists()).toBe(true)
  })

  it('AGAINST BUDGET carries every state, including OVER 100% and "no budget"', () => {
    const w = scoped()
    const budgets = w.find('[data-testid="cc-hero-budgets"]')
    const over = budgets.find('[data-testid="drivers-budget-p1"]')
    expect(over.text().replace(/\s+/g, ' ')).toContain('114% of $500.00')
    expect(over.find('[data-testid="budget-state-consumed"]').classes()).toContain('text-rag-red')
    const none = budgets.find('[data-testid="drivers-budget-p2"]')
    expect(none.text()).toContain('no budget set')
    expect(none.text()).not.toContain('0%')
    expect(
      budgets.find('[data-testid="drivers-budget-p3"]').find('[data-testid="budget-state-consumed"]').classes(),
    ).toContain('text-rag-green')
  })

  it('the "Not on a project" row is present, and is NOT a missing budget decision', () => {
    const w = scoped()
    const budgets = w.find('[data-testid="cc-hero-budgets"]')
    expect(budgets.text()).toContain('Not on a project')
    const cell = budgets.find('[data-testid="drivers-budget-__no_project"]')
    expect(cell.text()).toContain('—')
    expect(cell.text()).not.toContain('no budget set')
  })

  it('the rows still reconcile to the hero headline with the extra row in them', () => {
    const w = scoped()
    const sumback = w.find('[data-testid="cc-hero-budgets"] [data-testid="drivers-sumback"]')
    expect(sumback.attributes('data-mismatch')).toBe('false')
  })

  it('each sum-back names the base it reconciles to — neither borrows the word "headline"', () => {
    const w = scoped()
    const budgets = w.find('[data-testid="cc-hero-budgets"] [data-testid="drivers-sumback"]')
    expect(budgets.text()).toContain("these projects' own totals")
    expect(budgets.text()).not.toContain('headline')

    const people = w.find('[data-testid="cc-hero-people"] [data-testid="drivers-sumback"]')
    expect(people.text()).toContain('cost-centre burn')
    expect(people.text()).not.toContain('headline')
  })

  it('the PEOPLE table carries the model-tier mix, with `unclassified` as its own band', () => {
    const w = scoped()
    const people = w.find('[data-testid="cc-hero-people"]')
    expect(people.find('[data-testid="drivers-tier-mix-t0"]').exists()).toBe(true)
    const legend = people.find('[data-testid="drivers-tier-legend"]')
    expect(legend.exists()).toBe(true)
    expect(legend.text()).toContain('Frontier')
    expect(legend.text()).toContain('Unclassified')
    expect(people.find('[data-testid="drivers-tier-legend-unclassified"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-hero-budgets"] [data-testid="drivers-tier-legend"]').exists())
      .toBe(false)
  })
})

describe('the People hero is a paged list', () => {
  const pagedStub = () => {
    const meta = { total: 40, totalUsd: 1050 + 600, matched: 40, restUsd: 600, nextCursor: 'c1' }
    return {
      rows: ref(PEOPLE_ROWS),
      meta: ref(meta),
      search: ref(''),
      setSearch: vi.fn(),
      appliedQ: ref(''),
      searchPending: ref(false),
      loadMore: vi.fn(async () => {}),
      loadingMore: ref(false),
      retry: vi.fn(),
      error: ref(null),
      reloaded: ref(false),
    }
  }

  it('shows the paged state, counts everyone, and foots loaded + more people', () => {
    const paged = pagedStub()
    const w = scoped(undefined, { pagedPeople: paged })
    const hero = w.find('[data-testid="cc-hero-people"]')
    expect(hero.find('[data-testid="people-count"]').text()).toBe('Top 14 of 40 people')
    expect(hero.find('[data-testid="people-more-row"] th').text()).toBe('26 more people')
    expect(hero.find('[data-testid="drivers-sumback"]').attributes('data-mismatch')).toBe('false')
  })

  it('"Show 50 more" and "Find a person" go back to the container', async () => {
    const paged = pagedStub()
    const w = scoped(undefined, { pagedPeople: paged })
    const hero = w.find('[data-testid="cc-hero-people"]')
    await hero.find('[data-testid="people-more"]').trigger('click')
    expect(paged.loadMore).toHaveBeenCalledTimes(1)
    await hero.find('[data-testid="people-search"]').setValue('ann')
    expect(paged.setSearch).toHaveBeenCalledWith('ann')
  })
})
