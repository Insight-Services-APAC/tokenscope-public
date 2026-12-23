// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectAgents from '../../../app/components/projects/ProjectAgents.vue'
import { buildAgentSection } from '../../../server/agent-cost/project-agents-section'

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000a1'
const MANUAL = '9a1e0000-0000-4000-8000-0000000000a3'
const STUBS = { UiCard: { template: '<div><slot /></div>' }, UiEyebrow: { template: '<div><slot /></div>' } }

const section = buildAgentSection({
  project: { code: 'ATLAS', display_name: 'Atlas' },
  today: '2026-11-28',
  people: [{ month: '2026-11', activity: 'development', costUsd: 60 }],
  unpricedMonths: [], lowerBoundMonths: [],
  mapping: [{ label: 'development', part: 'build' }],
  budgets: new Map([['2026-11', 400]]),
  agent: {
    days: [{ day: '2026-11-05', agentId: FOUNDRY, costUsd: 40 }],
    agents: [
      { id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' },
      { id: MANUAL, kind: 'copilot-studio', name: 'Onboarding helper', foundryResource: null },
    ],
    deliveredThrough: '2026-11-26',
    firstTaggedDay: '2026-11-03',
    incomplete: [{ reason: 'manual-agent', detail: { agents: [{ name: 'Onboarding helper', kind: 'copilot-studio' }] } }],
    stillFillingDays: [],
  },
})

describe('ProjectAgents', () => {
  const w = mount(ProjectAgents, { props: { agents: section }, global: { stubs: STUBS } })

  it('never shows $0 for a manual agent', () => {
    const row = w.get(`[data-testid="agent-row-${MANUAL}"]`)
    expect(row.text()).toContain('No per-agent figure')
    expect(row.text()).not.toContain('$0')
    expect(w.get(`[data-testid="agent-row-${FOUNDRY}"]`).text()).toContain('$40')
  })

  it('shows the first-day label, the incomplete reasons, the people row and both notes', () => {
    expect(w.get('[data-testid="agents-first-day"]').text()).toBe('Agent run cost from 3 Nov 2026')
    expect(w.get('[data-testid="agents-incomplete"]').text()).toContain('Onboarding helper: no per-agent figure')
    expect(w.get('[data-testid="agents-people-row"]').text()).toContain('$60')
    expect(w.get('[data-testid="agents-total-row"]').text()).toContain('Incomplete')
    expect(w.get('[data-testid="agents-notes"]').text()).toContain('Marketplace models such as Claude')
    expect(w.get('[data-testid="agents-notes"]').text()).toContain('timesheet')
    expect(w.text()).not.toContain('Ask ')
  })

  it('draws the current month as a partial bar with a budget line', () => {
    expect(w.get('[data-testid="agent-bar-2026-11"]').attributes('data-partial')).toBe('true')
    expect(w.find('[data-testid="agent-budget-line"]').exists()).toBe(true)
    expect(w.get('[data-testid="agent-partial-note"]').text()).toContain('not a dip')
  })
})

describe('ProjectAgents with a missing USD figure', () => {
  const TWO = '9a1e0000-0000-4000-8000-0000000000a2'
  const gap = buildAgentSection({
    project: { code: 'ATLAS', display_name: 'Atlas' },
    today: '2026-11-28',
    people: [],
    unpricedMonths: [], lowerBoundMonths: [],
    mapping: [],
    budgets: new Map(),
    agent: {
      days: [
        { day: '2026-11-05', agentId: FOUNDRY, costUsd: 40 },
        { day: '2026-11-06', agentId: FOUNDRY, costUsd: null },
        { day: '2026-11-06', agentId: TWO, costUsd: null },
      ],
      agents: [
        { id: FOUNDRY, kind: 'foundry', name: 'triage', foundryResource: 'acct-one' },
        { id: TWO, kind: 'foundry', name: 'router', foundryResource: 'acct-two' },
      ],
      deliveredThrough: '2026-11-26',
      firstTaggedDay: '2026-11-03',
      incomplete: [{ reason: 'not-usd', detail: { days: 1 } }],
      stillFillingDays: [],
    },
  })
  const w = mount(ProjectAgents, { props: { agents: gap }, global: { stubs: STUBS } })

  it('shows no USD figure, never $0, when no day has one', () => {
    const row = w.get(`[data-testid="agent-row-${TWO}"]`)
    expect(row.get('[data-testid="agent-no-usd"]').text()).toBe('No USD figure yet')
    expect(row.text()).not.toContain('$0')
  })

  it('shows "at least" with the note when some days have a figure', () => {
    const row = w.get(`[data-testid="agent-row-${FOUNDRY}"]`)
    expect(row.get('[data-testid="agent-at-least"]').text()).toContain('At least $40')
    expect(row.text()).toContain('Some days have no USD figure')
  })
})

describe('ProjectAgents with people\u2019s usage that has no price', () => {
  const row = (people_usd: string) =>
    mount(ProjectAgents, { props: { agents: { ...section, this_month: { ...section.this_month, people_usd, people_lower_bound: true } } }, global: { stubs: STUBS } })
      .get('[data-testid="agents-people-row"] td').text()

  it('reads "at least", or Unknown when nothing is priced', () => {
    expect(row('9.99')).toBe('at least $9.99')
    expect(row('0.00')).toBe('Unknown')
  })
})

describe('ProjectAgents chart with a month whose usage has no price', () => {
  const chart = (lower_bound: boolean) =>
    mount(ProjectAgents, { props: { agents: { ...section, months: section.months.map((m) => ({ ...m, lower_bound })) } }, global: { stubs: STUBS } })

  it('the table names the month and the key says the bars show the least it cost; a priced month says neither', () => {
    const w = chart(true)
    expect(w.get('[data-testid="agent-parts-table"] tbody th').text()).toBe('Nov 2026 (still filling; at least: some usage has no price yet)')
    expect(w.get('[data-testid="agent-lower-bound-note"]').text()).toContain('the least they cost')
    const cells = (c: ReturnType<typeof chart>) => c.findAll('[data-testid="agent-parts-table"] tbody td').map((d) => d.text())
    expect(cells(w)).toEqual(['$60.00', 'Unknown', '$40.00', 'Unknown', '$400.00'])
    const noRun = mount(ProjectAgents, { props: { agents: { ...section, months: section.months.map((m) => ({ ...m, lower_bound: true, run_usd: '0.00' })) } }, global: { stubs: STUBS } })
    expect(cells(noRun)[2]).toBe('$0.00')
    const priced = chart(false)
    expect(priced.get('[data-testid="agent-parts-table"] tbody th').text()).toBe('Nov 2026 (still filling)')
    expect(cells(priced)).toEqual(['$60.00', '$0.00', '$40.00', '$0.00', '$400.00'])
    expect(priced.find('[data-testid="agent-lower-bound-note"]').exists()).toBe(false)
  })
})

describe('ProjectAgents resource name', () => {
  const full = '/subscriptions/9a1e0000-0000-4000-8000-000000000001/resourcegroups/rg/providers/microsoft.cognitiveservices/accounts/acct-one'
  const rows = section.this_month.agents.map((a) => (a.id === FOUNDRY ? { ...a, foundry_resource_id: full } : a))
  const line = (agents: typeof section) =>
    mount(ProjectAgents, { props: { agents }, global: { stubs: STUBS } }).get(`[data-testid="agent-row-${FOUNDRY}"] th span`)

  it('shows the name, with the full id only as the tooltip when one was sent', () => {
    const admin = line({ ...section, this_month: { ...section.this_month, agents: rows } })
    expect(admin.text()).toBe('Foundry, acct-one')
    expect(admin.attributes('title')).toBe(full)
    expect(line(section).attributes('title')).toBeUndefined()
  })
})
