// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DrawerBodyNearlyUsed from '../../../app/components/inbox/DrawerBodyNearlyUsed.vue'
import DrawerBodyOverBudget from '../../../app/components/inbox/DrawerBodyOverBudget.vue'
import { kitAmount } from '../../../app/components/kit/format'
import { projectRow, projectsTotal, type ProjectClock } from '../../../app/components/projects/list/model'
import { projectCard as card } from '../../helpers/project-card'
import { describeMove, needsMoveConfirmation } from '../../../server/mcp/forms'
import { allowanceAskLine } from '../../../shared/usage/allowance-ask-copy'
import { drawerCopy } from '../../../app/components/inbox/drawer-copy'
import CcBudgetTable from '../../../app/components/reporting/cost-centre/CcBudgetTable.vue'
import CcProjectTable from '../../../app/components/reporting/cost-centre/CcProjectTable.vue'
import ScopeCostCentreView from '../../../app/components/reporting/ScopeCostCentreView.vue'
import ProjectGoingCard from '../../../app/components/projects/page/ProjectGoingCard.vue'
import ProjectCardTile from '../../../app/components/projects/list/ProjectCardTile.vue'
import ProjectsEnded from '../../../app/components/projects/list/ProjectsEnded.vue'

const clock: ProjectClock = { today: '2026-08-15', settled: '2026-08-14', daysInMonth: 31, lastMonth: null }
const stubs = { UiPbar: true }

describe('the nearly used and over budget drawers on a floor', () => {
  const body = { usedUsd: 850.75, capUsd: 1000, pct: 85.07, month: '2026-11', dayOfMonth: 20, daysInMonth: 30, project: 'Acme', checkedAt: '2026-11-20T10:00:00.000Z' }

  it('nearly used: says at least, and names no month end or pace', () => {
    const firm = mount(DrawerBodyNearlyUsed, { props: { body }, global: { stubs } }).text()
    expect(firm).toContain('on pace for about')
    const floor = mount(DrawerBodyNearlyUsed, { props: { body: { ...body, atLeast: true } }, global: { stubs } }).text()
    expect(floor).toContain('at least $850.75')
    expect(floor).toContain('no month-end figure')
    expect(floor).not.toContain('on pace for')
  })

  it('over budget: says at least, and draws no share by source', () => {
    const over = { usedUsd: 1054, capUsd: 1000, project: 'Acme', atLeast: true, otelPct: 1, suggestedTopupUsd: 60 }
    const text = mount(DrawerBodyOverBudget, { props: { body: over }, global: { stubs } }).text()
    expect(text).toMatch(/At least 105% used/)
    expect(text).toContain('at least $1,054.00')
    expect(text).not.toContain('Add a $60 top-up')
  })
})

describe('My projects on a floor', () => {
  const m365 = { lower_bound: false, dollars_incomplete: 'Microsoft 365 Copilot dollars incomplete' }

  it('gives no status from Microsoft credits with no price, except over', () => {
    expect(projectRow(card(m365), clock)).toMatchObject({ atLeast: true, standing: { label: 'Incomplete' } })
    expect(projectRow(card({ ...m365, mtd_cost_usd: '250.00' }), clock).standing.state).toBe('over')
  })

  it('adds no month end over an ended project whose amount is a floor', () => {
    const rows = [projectRow(card({ ended: true, lower_bound: true, forecast_end_usd: null }), clock)]
    expect(projectsTotal(rows).forecast).toBeNull()
    expect(projectsTotal([projectRow(card({ ended: true, forecast_end_usd: null }), clock)]).forecast).not.toBeNull()
  })

  it('rounds a floor down to whole dollars', () => {
    expect(kitAmount(40.99)).toBe('$41')
    expect(kitAmount(40.99, true)).toBe('at least $40')
    expect(kitAmount(0, true)).toBe('No price yet')
  })
})

describe('a session move and the base allowance on a floor', () => {
  const to = { display_name: 'Beta' }
  const src = (usd: string, unpriced?: true) => ({ project_id: 'p1', display_name: 'Alpha', usd, credits: '0', ...(unpriced ? { unpriced } : {}) })

  it('asks before moving usage with no price, and names it without inventing $0', () => {
    expect(needsMoveConfirmation({ to, sources: [src('0', true)], moves_off_budget: true })).toBe(true)
    expect(describeMove({ to, sources: [src('0', true)], moves_off_budget: true })).toBe('This moves usage with no price yet from Alpha to Beta. Choose Move to move it.')
    expect(describeMove({ to, sources: [src('4.129', true)], moves_off_budget: true })).toBe('This moves at least $4.12 from Alpha to Beta. Choose Move to move it.')
  })

  it('says at least in the allowance line and drawer', () => {
    const ask = { open_usd: '12.50', allowance_usd: 10, steps: [] }
    expect(allowanceAskLine(ask)).not.toContain('At least')
    expect(allowanceAskLine(ask, true)).toMatch(/^At least \$12\.50 of your usage/)
    const copy = drawerCopy({ category: 'base-allowance', body: { openUsd: 12.5, unallocatedUsd: 20, allowanceUsd: 10, month: '2026-11', atLeast: true, steps: [] } } as never, 'UTC')
    expect(JSON.stringify(copy)).toContain('At least $12.50 of your usage')
    expect(JSON.stringify(copy)).toContain('You used at least $20.00 on no project in all')
  })
})

const linkStub = { NuxtLink: { template: '<a><slot /></a>' }, ClientOnly: { template: '<div><slot /></div>' }, VChart: true, DateRangeControl: true, LaneToggle: true, UInput: true, KitMonthLine: true, TotalsFreshnessChip: true, ProjectRowNotes: true, ProjectPageLink: { template: '<a><slot /></a>' } }
const unit = { id: 'cc1', code: 'ENG', display_name: 'Engineering', region_code: 'apac' }
const buCard = { id: 'cc1', code: 'ENG', displayName: 'Engineering', regionCode: 'apac', burnUsd: 160.01, allocationUsd: 100, utilisation: null, forecast: null, exhaustionDate: null, burnIncomplete: 'OpenAI Codex has no price for some usage' }

describe('Business Unit screens on a floor', () => {
  it('budget table: rounds down with at least, and says over only when the priced part is over', () => {
    const plain = mount(CcBudgetTable, { props: { cards: [buCard] }, global: { stubs: linkStub } }).text()
    expect(plain).toContain('at least $160.01')
    expect(plain).toContain('No budget status')
    expect(plain).not.toContain('Over budget')
    const over = mount(CcBudgetTable, { props: { cards: [{ ...buCard, overBudget: true as const }] }, global: { stubs: linkStub } }).text()
    expect(over).toContain('Over budget')
  })

  it('total burn tile: at least, and no share of the budgets', () => {
    const report = { meta: { window: { from: '2026-06-01', to: '2026-07-01', month: '2026-06', label: 'June 2026' } }, cards: [buCard], laneNote: '', summary: { totalBurnUsd: 160.01, totalAllocationUsd: 400, countOverBudget: 0, countNearLimit: 0, countOnTrack: 0, countNoAllocation: 0, countNotStarted: 0, burnLowerBound: true as const } }
    const firm = mount(ScopeCostCentreView, { props: { report: { ...report, summary: { ...report.summary, burnLowerBound: undefined } } } as never, global: { stubs: linkStub } }).text()
    const floor = mount(ScopeCostCentreView, { props: { report } as never, global: { stubs: linkStub } }).text()
    expect(firm).toContain('utilised overall')
    expect(floor).toContain('at least $160.01')
    expect(floor).toContain('some usage has no price yet')
    expect(floor).not.toContain('utilised overall')
  })

  it('project table: a week holding usage with no price is at least, or unknown', () => {
    const velocity = { current_week_usd: '0.00', trailing_mean_usd: '20.00', delta_pct: null, is_flagged: false, current_unpriced: true as const }
    const project = { id: 'p1', code: 'PROJ-A', display_name: 'Apollo', type: 'billable', wbs_code: null, end_date: null, ended: false, member_count: 1, cross_cou_member_count: 0, managers: [], mtd_cost_usd: '1.00', assigned_usd: '0.00', assigned_people: 0, assigned_other_unit_people: 0, allocation_usd: '100.00', utilisation: 0.01, projected_exhaustion_date: null, velocity }
    const cards = [{ ...unit, project_count: 1, member_count: 1, cross_cou_member_count: 0, mtd_cost_usd: '1.00', allocation_usd: '100.00', utilisation: 0.01, projects: [project], reconciliation: { burn_usd: '1.00', ingest_only_usd: '0.00', not_broken_down_usd: '0.00', not_broken_down_people: 0, outside_bu_usd: '0.00', from_other_bu_usd: '0.00' }, omitted_projects: { count: 0, cost_usd: '0.00', dormant_count: 0 } }]
    const text = mount(CcProjectTable, { props: { cards: cards as never, windowLabel: 'June 2026' }, global: { stubs: linkStub } }).text()
    expect(text).toContain('Unknown')
  })
})

describe('project screens on a floor', () => {
  it('How it is going: no usual week from unpriced weeks, and the last 7 days rounded down', () => {
    const velocity = { current_week_usd: '40.99', trailing_mean_usd: '20.00', delta_pct: null, is_flagged: false, current_unpriced: true as const, baseline_unpriced: true as const }
    const outlook = { cube: null, frame: { closed_month: false } }
    const text = mount(ProjectGoingCard, { props: { outlook: outlook as never, velocity }, global: { stubs: linkStub } }).text()
    expect(text).toContain('$40')
    expect(text).not.toContain('$41')
    expect(text).not.toContain('A usual week')
  })

  it('My projects card: draws no share of a floor, and no $0 for a part with no price', () => {
    const tile = (over: Parameters<typeof card>[0]) => mount(ProjectCardTile, { props: { row: projectRow(card(over), clock), month: '2026-08', daysInMonth: 31 }, global: { stubs: linkStub } })
    const floor = tile({ lower_bound: true, mine_mtd_usd: '0.00' }).text().replace(/\s+/g, ' ')
    expect(floor).toContain('Me Unknown')
  })

  it('an ended project says at least', () => {
    const text = mount(ProjectsEnded, { props: { projects: [card({ ended: true, lower_bound: true })], period: 'this month' } as never, global: { stubs: linkStub } }).text()
    expect(text).toContain('ended, at least $60.00')
  })
})
