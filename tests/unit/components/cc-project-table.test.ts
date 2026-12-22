// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import CcProjectTable from '../../../app/components/reporting/cost-centre/CcProjectTable.vue'
import ScopeCostCentreView from '../../../app/components/reporting/ScopeCostCentreView.vue'
import type { CostCentreCard, CostCentreProject } from '../../../shared/schemas/cost-centres'
import type { CostCentreReport } from '../../../app/components/reporting/cost-centre/cost-centre-view-types'
import { BU_LABEL_PLURAL } from '#shared/reports/vocabulary'

//
const linkHref = (to: unknown): string => {
  if (typeof to === 'string') return to
  const r = to as { path?: string; query?: Record<string, string> }
  const q = r.query ? new URLSearchParams(r.query).toString() : ''
  return `${r.path ?? ''}${q ? `?${q}` : ''}`
}
const global = {
  stubs: {
    NuxtLink: {
      props: ['to'],
      computed: { href(): string { return linkHref((this as { to: unknown }).to) } },
      template: '<a :href="href"><slot /></a>',
    },
    DateRangeControl: true,
    LaneToggle: true,
    ClientOnly: { template: '<div><slot /></div>' },
    VChart: true,
  },
}

function project(over: Partial<CostCentreProject> = {}): CostCentreProject {
  return {
    id: 'p1',
    code: 'PROJ-A',
    display_name: 'Apollo',
    type: 'billable',
    wbs_code: null,
    end_date: null,
    ended: false,
    member_count: 4,
    cross_cou_member_count: 1,
    managers: ['Dana Reyes'],
    mtd_cost_usd: '120.00',
    assigned_usd: '0.00',
    assigned_people: 0,
    assigned_other_unit_people: 0,
    allocation_usd: '100.00',
    utilisation: 1.2,
    projected_exhaustion_date: '2026-07-13',
    velocity: {
      current_week_usd: '44.00',
      trailing_mean_usd: '20.00',
      delta_pct: 1.2,
      is_flagged: true,
    },
    ...over,
  }
}

function card(over: Partial<CostCentreCard> = {}): CostCentreCard {
  return {
    id: 'cc1',
    code: 'ENG',
    display_name: 'Engineering',
    region_code: 'apac',
    project_count: 2,
    member_count: 6,
    cross_cou_member_count: 1,
    mtd_cost_usd: '150.00',
    allocation_usd: '400.00',
    utilisation: 0.375,
    reconciliation: {
      burn_usd: '175.00',
      ingest_only_usd: '40.00',
      not_broken_down_usd: '15.00',
      not_broken_down_people: 3,
      untagged_usd: '0.00',
      foreign_project_usd: '10.00',
      off_centre_usd: '25.00',
      member_untagged_usd: '9.00',
    },
    projects: [
      project(),
      project({
        id: 'p2',
        code: 'PROJ-B',
        display_name: 'Borealis',
        managers: [],
        member_count: 2,
        cross_cou_member_count: 0,
        mtd_cost_usd: '30.00',
        allocation_usd: '0.00',
        utilisation: null,
        projected_exhaustion_date: null,
        velocity: { current_week_usd: '0.00', trailing_mean_usd: '0.00', delta_pct: null, is_flagged: false },
      }),
    ],
    omitted_projects: { count: 0, cost_usd: '0.00', dormant_count: 0 },
    ...over,
  }
}

const mountTable = (cards: CostCentreCard[] = [card()]) =>
  mount(CcProjectTable, { global, props: { cards, windowLabel: 'July 2026' } })

describe('CcProjectTable — one row per PROJECT, with its budget position', () => {
  it('renders each project with burn, allocation, utilisation RAG, run-rate, exhaustion date and PM', () => {
    const w = mountTable()
    const apollo = w.find('[data-testid="cc-project-PROJ-A"]')
    expect(apollo.exists()).toBe(true)
    expect(apollo.text()).toContain('Apollo')
    expect(apollo.text()).toContain('$120')
    expect(apollo.text()).toContain('$100')
    expect(apollo.text()).toContain('Over budget')
    expect(apollo.attributes('data-state')).toBe('over')
    expect(apollo.text()).toContain('$44')
    expect(w.find('[data-testid="cc-project-pm-PROJ-A"]').text()).toContain('Dana Reyes')
    expect(w.find('[data-testid="cc-project-exhaustion-PROJ-A"]').text()).toContain('2026-07-13')
  })

  it('a project with NO allocation reads "No budget set", never a fake on-track claim', () => {
    const w = mountTable()
    const borealis = w.find('[data-testid="cc-project-PROJ-B"]')
    expect(borealis.attributes('data-state')).toBe('none')
    expect(borealis.text()).toContain('No budget set')
    expect(borealis.text()).not.toContain('On track')
    expect(w.find('[data-testid="cc-project-pm-PROJ-B"]').exists()).toBe(false)
    expect(borealis.text()).toContain('no project manager assigned')
  })

  it('a project row drills to the PROJECT page, carrying the entry scope + window', () => {
    const w = mount(CcProjectTable, {
      global,
      props: {
        cards: [card()],
        windowLabel: 'July 2026',
        drillGrants: { teammate: 'people-scope', project: 'member-in-scope' },
        drillWindow: { month: '2026-07' },
      },
    })
    const href = w.find('[data-testid="cc-project-PROJ-A"]').attributes('href')
    expect(href).toContain('/projects/PROJ-A')
    expect(href).toContain('src=cc%3Acc1')
    expect(href).toContain('month=2026-07')
  })

  it('WITHOUT the project grant the same row is plain text — no href, no link role', () => {
    const w = mountTable()
    const row = w.find('[data-testid="cc-project-PROJ-A"]')
    expect(row.exists()).toBe(true)
    expect(row.attributes('href')).toBeUndefined()
    expect(row.element.tagName).toBe('DIV')
  })

  it('marks the assigned part of a project and the people from other units', () => {
    const w = mountTable([
      card({
        projects: [
          project({ assigned_usd: '95.00', assigned_people: 227, assigned_other_unit_people: 12 }),
          card().projects[1]!,
        ],
      }),
    ])
    const note = w.find('[data-testid="cc-project-assigned-PROJ-A"]').text().replace(/\s+/g, ' ')
    expect(note).toBe('$95.00 assigned by a manager, 227 people; includes 12 people from other units')
    expect(w.find('[data-testid="cc-project-PROJ-A"]').text()).toContain('$120.00')
    expect(w.find('[data-testid="cc-project-assigned-PROJ-B"]').exists()).toBe(false)
  })

  it('assigned people who all sit in this unit: no "from other units" clause', () => {
    const w = mountTable([
      card({ projects: [project({ assigned_usd: '9.00', assigned_people: 1, assigned_other_unit_people: 0 })] }),
    ])
    const note = w.find('[data-testid="cc-project-assigned-PROJ-A"]').text().replace(/\s+/g, ' ')
    expect(note).toBe('$9.00 assigned by a manager, 1 person')
  })

  it('ranks by burn, not by the server’s project code order', () => {
    const w = mountTable()
    const codes = w.findAll('[data-testid^="cc-project-PROJ-"]').map((el) => el.attributes('data-testid'))
    expect(codes).toEqual(['cc-project-PROJ-A', 'cc-project-PROJ-B'])
    const reversed = mountTable([
      card({ projects: [card().projects[1]!, card().projects[0]!] }),
    ])
    const stillByBurn = reversed
      .findAll('[data-testid^="cc-project-PROJ-"]')
      .map((el) => el.attributes('data-testid'))
    expect(stillByBurn).toEqual(['cc-project-PROJ-A', 'cc-project-PROJ-B'])
  })

  it('the header KPI is the cost-centre ROLL-UP, named for the window it covers', () => {
    const w = mountTable()
    expect(w.find('[data-testid="cc-projects-rollup-ENG"]').text()).toContain('$150')
    const section = w.find('[data-testid="cc-projects-ENG"]')
    expect(section.text()).toContain('$400')
    expect(section.text()).toContain('July 2026')
    expect(section.text()).toContain('2 projects')
    expect(section.text()).toContain(`1 from other ${BU_LABEL_PLURAL}`)
  })

  it('reconciles Σ projects to the cost centre’s own burn, naming EVERY term between them', () => {
    const rec = mountTable().find('[data-testid="cc-projects-reconciliation-ENG"]')
    const equation = rec.text().replace(/\s+/g, ' ').trim()
    expect(equation).toContain(
      'Projects $150.00 + $25.00 chat and agent usage that cannot be put on a project ' +
        '+ $15.00 not broken down yet (from 3 people who have not signed in) ' +
        "+ $10.00 on another Business Unit's projects " +
        "− $25.00 on this Business Unit's projects, homed elsewhere = $175.00 Business Unit burn.",
    )
    expect(150 + 25 + 15 + 10 - 25).toBe(175)
    expect(rec.text()).not.toContain('homed here, no project claim')
    expect(rec.text()).toContain('$9')
    expect(rec.text()).toContain('never added to the burn')
  })

  it('names the off-centre term for what the query actually selects', () => {
    const rec = mountTable().find('[data-testid="cc-projects-reconciliation-ENG"]')
    expect(rec.text()).toContain("on this Business Unit's projects, homed elsewhere")
    expect(rec.text()).not.toContain('reconciled usage with no emit home')
  })

  it('a centre that leads no projects says so instead of rendering an empty table', () => {
    const w = mountTable([card({ projects: [], project_count: 0 })])
    expect(w.find('[data-testid="cc-projects-empty-ENG"]').exists()).toBe(true)
    expect(w.findAll('[data-testid^="cc-project-PROJ-"]').length).toBe(0)
  })

  it('a project outside the LIVE window carries no run-rate — a rate is not a period figure', () => {
    const w = mountTable([
      card({ projects: [project({ velocity: null }), project({ id: 'p2', code: 'PROJ-B', velocity: null })] }),
    ])
    const row = w.find('[data-testid="cc-project-PROJ-A"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).not.toContain('this week')
    expect(w.find('[data-testid="cc-project-velocity-PROJ-A"]').exists()).toBe(false)
    expect(row.text()).toContain('$120')
  })

  it('names the projects it did NOT list, with their Σ, so the roll-up still adds up', () => {
    const w = mountTable([
      card({
        project_count: 9,
        omitted_projects: { count: 7, cost_usd: '12.50', dormant_count: 4 },
      }),
    ])
    const note = w.find('[data-testid="cc-projects-omitted-ENG"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('3 lower-ranked projects totalling $12.50')
    expect(note.text()).toContain('4 ended projects with no spend in this window')
    expect(note.text()).toContain('counted in the total above')
  })

  it('a centre whose every project is held back does NOT claim it has none', () => {
    const w = mountTable([
      card({
        projects: [],
        project_count: 3,
        omitted_projects: { count: 3, cost_usd: '0.00', dormant_count: 3 },
      }),
    ])
    expect(w.find('[data-testid="cc-projects-empty-ENG"]').exists()).toBe(false)
    const note = w.find('[data-testid="cc-projects-none-active-ENG"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toContain('3 ended projects with no spend in this window')
  })
})

const meta = {
  month: '2026-07',
  monthFloor: '2026-01',
  asOfDate: '2026-07-10',
  providerStates: [],
  coverage: null,
  scope: 'cost-centre' as const,
}

const report: CostCentreReport = {
  meta,
  laneNote: 'Business Unit burn is usage on the projects each Business Unit leads.',
  cards: [
    {
      id: 'cc1', code: 'ENG', displayName: 'Engineering', regionCode: 'apac',
      burnUsd: 175, chargeUsd: 90, allocationUsd: 400, utilisation: 0.4375,
      exhaustionDate: null, forecast: null, asOfDate: '2026-07-10',
    },
  ],
  summary: {
    totalBurnUsd: 175, totalAllocationUsd: 400, countOverBudget: 0,
    countNearBudget: 0, countOnTrack: 1, countNotStarted: 0, countNoAllocation: 0, asOfDate: '2026-07-10',
  },
}

const scopeProps = {
  report,
  drill: null,
  isDrill: false,
  pending: false,
  drillPending: false,
  driversAxis: 'project',
  exportParams: {},
  exportFilename: 'x.csv',
  drillExportParams: {},
  drillExportFilename: 'y.csv',
  ownedWindowLabel: 'July 2026',
}

describe('ScopeCostCentreView — the owner’s projects are the scope’s primary table', () => {
  it('renders the project table ABOVE the cost-centre burn list', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...scopeProps, owned: [card()] } })
    const html = w.html()
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-project-PROJ-A"]').exists()).toBe(true)
    expect(html.indexOf('cc-owned-projects')).toBeLessThan(html.indexOf('cc-budget-table'))
  })

  it('says how current the rollup-read figures are, once, under the heading; a live read says nothing', () => {
    const stubs = { ...global.stubs, UiBadge: { template: '<span><slot /></span>' } }
    const fresh = { state: 'updating' as const, as_of: '2026-07-10T04:05:06.000Z' }
    const w = mount(ScopeCostCentreView, { global: { ...global, stubs }, props: { ...scopeProps, owned: [card()], ownedFreshness: fresh } })
    const line = w.find('[data-testid="cc-owned-totals-freshness"]')
    expect(line.exists()).toBe(true)
    expect(line.find('[data-testid="assigned-freshness"]').attributes('data-state')).toBe('updating')
    expect(w.findAll('[data-testid="assigned-freshness"]').length).toBe(1)

    const live = mount(ScopeCostCentreView, { global: { ...global, stubs }, props: { ...scopeProps, owned: [card()], ownedFreshness: null } })
    expect(live.find('[data-testid="cc-owned-totals-freshness"]').exists()).toBe(false)
  })

  it('a viewer who owns nothing simply has no project section — not an error or a gate', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...scopeProps, owned: [] } })
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-grid-data"]').exists()).toBe(true)
    expect(w.find('[data-testid="fetch-error-banner"]').exists()).toBe(false)
  })

  it('is suppressed in CHARGEBACK mode — these are §A budget positions, not the bill', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...scopeProps, owned: [card()], lane: 'chargeback' as const },
    })
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(false)
  })

  it('a FAILED owner fetch is an error, not the same silence as owning nothing', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...scopeProps, owned: null, ownedError: new Error('boom') },
    })
    expect(w.find('[data-testid="cc-owned-projects-error"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-grid-data"]').exists()).toBe(true)
  })

  it('an IN-FLIGHT owner fetch shows a placeholder, not an answer', () => {
    const w = mount(ScopeCostCentreView, {
      global,
      props: { ...scopeProps, owned: null, ownedPending: true },
    })
    expect(w.find('[data-testid="cc-owned-projects-pending"]').exists()).toBe(true)
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-owned-projects-error"]').exists()).toBe(false)
  })

  it('owning nothing is still SILENT — an empty list is an answer, not a failure', () => {
    const w = mount(ScopeCostCentreView, { global, props: { ...scopeProps, owned: [] } })
    expect(w.find('[data-testid="cc-owned-projects"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-owned-projects-error"]').exists()).toBe(false)
    expect(w.find('[data-testid="cc-owned-projects-pending"]').exists()).toBe(false)
  })
})

describe('CcProjectTable: a total that leaves out unpriced usage', () => {
  const mountWith = (over: Partial<CostCentreProject>) =>
    mount(CcProjectTable, { props: { cards: [card({ lower_bound: true, mtd_cost_usd: '30.00', allocation_usd: '100.00', utilisation: 0.3, projects: [project(over)] })], windowLabel: 'July' }, global })

  it('reads "at least" for the amount and the share, and is never On track', () => {
    const w = mountWith({ lower_bound: true, mtd_cost_usd: '30.60', utilisation: 0.306, projected_exhaustion_date: null })
    const row = w.get('[data-testid="cc-project-PROJ-A"]')
    expect(row.text()).toContain('at least $30.60')
    expect(row.text()).toContain('at least 30%')
    expect(row.text()).toContain('Incomplete')
    expect(row.text()).not.toContain('On track')
    expect(w.text()).toContain('at least $30.00')
  })

  it('over its budget it still says so', () => {
    expect(mountWith({ lower_bound: true }).get('[data-testid="cc-project-PROJ-A"]').text()).toContain('Over budget')
  })
})
