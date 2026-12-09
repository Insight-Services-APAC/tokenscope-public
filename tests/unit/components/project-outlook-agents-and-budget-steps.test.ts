// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectOutlook from '../../../app/components/projects/ProjectOutlook.vue'
import ModelSplitPanel from '../../../app/components/reporting/ModelSplitPanel.vue'
import type { PoolAllocationHistory } from '../../../server/projects/budget-replay'
import { buildOutlook, resolveOutlookFrame, type OutlookReads } from '../../../server/projects/outlook'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

const PID = '9a1e0000-0000-4000-8000-000000000001'
const FACTS = { createdDay: '2026-12-01', endDay: null, firstSpendDay: null, ended: false }

function outlook(over: Partial<OutlookReads> = {}): ProjectOutlookResponse {
  return buildOutlook({
    project: { id: PID, code: 'ATLAS', display_name: 'Atlas migration' },
    facts: FACTS,
    frame: resolveOutlookFrame(FACTS, '2026-12-20'),
    today: '2026-12-20',
    settledThrough: '2026-12-19',
    reads: {
      daily: new Map([['2026-12-02', 307]]),
      budgetUsd: 2500,
      kinds: [{ activity: null, costUsd: 307 }],
      tools: [{ tool: 'claude-code', basis: 'own-tag', costUsd: 307 }],
      dollarsIncomplete: null,
      ...over,
    },
    pending: null,
  })
}

const STUBS = {
  UiCard: { template: '<div><slot /></div>' },
  UiEyebrow: { template: '<div><slot /></div>' },
  UiWarning: { template: '<div role="alert"><slot /></div>' },
  UiButton: { template: '<button><slot /></button>' },
}
const mountIt = (o: ProjectOutlookResponse) => mount(ProjectOutlook, { props: { outlook: o, state: 'ready' }, global: { stubs: STUBS } })

const AGENT = { runUsd: 1516, linked: 1, mapping: [], daily: new Map([['2026-12-05', 1516]]) }
const RANGE = { from: '2026-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z' }
const history = (viaRequest: boolean): PoolAllocationHistory[] => [
  { id: 'base', kind: 'baseline', initial: { amountUsd: 2000, ...RANGE }, addedAt: null, addedBy: null, updates: [] },
  { id: 'top', kind: 'top-up', initial: { amountUsd: 500, ...RANGE }, addedAt: '2026-12-12T09:00:00.000Z', addedBy: { viaRequest, askedBy: 'Priya Nair', approvedBy: 'Sam Lee' }, updates: [] },
]

describe('What the money bought with agents', () => {
  it('adds the agents run cost as its own line, so the lines add up to the headline', () => {
    const o = outlook({ agent: AGENT })
    const w = mountIt(o)
    const lines = [...w.findAll('[data-testid="outlook-kinds"] li')].map((li) => li.text())
    expect(lines).toHaveLength(2)
    expect(w.find('[data-testid="outlook-kind-agent-run"]').text()).toContain("Agents' run cost")
    expect(w.find('[data-testid="outlook-kind-agent-run"]').text()).toContain('$1,516')
    expect(Number(o.used_usd)).toBe(307 + 1516)
    const listed = Number(o.by_kind.reduce((n, k) => n + Number(k.cost_usd), 0)) + Number(o.parts!.find((p) => p.part === 'run')!.cost_usd)
    expect(listed).toBe(Number(o.used_usd))
  })

  it('shows the list for an agent-only project instead of the no-spend line', () => {
    const w = mountIt(outlook({ agent: AGENT, kinds: [], daily: new Map() }))
    expect(w.find('[data-testid="outlook-bought-empty"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-kind-agent-run"]').exists()).toBe(true)
  })

  it('is unchanged for a project with no agents', () => {
    const w = mountIt(outlook())
    expect(w.find('[data-testid="outlook-kind-agent-run"]').exists()).toBe(false)
    expect(w.findAll('[data-testid="outlook-kinds"] li')).toHaveLength(1)
  })
})

describe('Budget against time with budget changes', () => {
  it('draws the stepped line, a marker, and a table row naming the asker and approver', () => {
    const w = mountIt(outlook({ budgetHistory: history(true) }))
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-budget-mark-0"]').text()).toContain('+$500, Dec 12')
    const row = w.find('[data-testid="outlook-budget-changes-table"] tbody tr').text()
    expect(row).toContain('Dec 12')
    expect(row).toContain('+$500')
    expect(row).toContain('$2,500')
    expect(row).toContain('Priya Nair')
    expect(row).toContain('Sam Lee')
  })

  it('states plainly that a direct top-up had no request', () => {
    const w = mountIt(outlook({ budgetHistory: history(false) }))
    expect(w.find('[data-testid="outlook-budget-changes-table"] tbody tr').text()).toContain('no request, set directly')
  })

  it('draws the one flat line and no change table when nothing changed', () => {
    const w = mountIt(outlook())
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-budget-line"]').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-budget-changes-table"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-budget-changes"]').exists()).toBe(false)
  })

  it('draws the replayed stepped line when the budget has expired and reads 0', () => {
    const ended = { from: RANGE.from, to: '2026-12-15T00:00:00.000Z' }
    const o = outlook({
      budgetUsd: 0,
      budgetHistory: [
        { id: 'base', kind: 'baseline', initial: { amountUsd: 2000, ...ended }, addedAt: null, addedBy: null, updates: [] },
        { id: 'top', kind: 'top-up', initial: { amountUsd: 500, ...ended }, addedAt: '2026-12-12T09:00:00.000Z', addedBy: { viaRequest: true, askedBy: 'Priya Nair', approvedBy: 'Sam Lee' }, updates: [] },
      ],
    })
    expect(o.chart.budget_usd).toBeNull()
    const w = mountIt(o)
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-budget-mark-0"]').text()).toContain('+$500, Dec 12')
    expect(w.find('[data-testid="outlook-budget-mark-1"]').text()).toContain('Dec 15')
    const body = w.find('[data-testid="outlook-budget-changes-table"] tbody').text()
    expect(body).toContain('Budget period ended')
    expect(body).not.toContain('ran out')
    expect(w.find('[data-testid="outlook-budget-mark-1"] title').text()).toBe('Dec 15: Budget period ended, budget down $2,500 to $0.')
  })

  it('leaves a period end on the last day to the axis and the list, with no label of its own', () => {
    const o = outlook({
      budgetUsd: 0,
      budgetHistory: [{ id: 'base', kind: 'baseline', initial: { amountUsd: 1000, from: RANGE.from, to: '2026-12-31T00:00:00.000Z' }, addedAt: null, addedBy: null, updates: [] }],
    })
    const w = mountIt(o)
    const mark = w.find('[data-testid="outlook-budget-mark-0"]')
    expect(mark.find('title').text()).toBe('Dec 31: Budget period ended, budget down $1,000 to $0.')
    expect(mark.find('text').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-budget-changes"]').text()).toContain('Dec 31: Budget period ended, budget down $1,000 to $0.')
  })

  it('draws the level a past month had when nothing changed in it', () => {
    const o = outlook({ budgetUsd: 1400, budgetHistory: [{ id: 'base', kind: 'baseline', initial: { amountUsd: 1000, ...RANGE }, addedAt: null, addedBy: null, updates: [{ at: '2027-02-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 1400, ...RANGE } }] }] })
    expect(o.chart.budget_start_usd).toBe(1000)
    const w = mountIt(o)
    expect(w.find('[data-testid="outlook-budget-steps"]').text()).toContain('Budget $1,000')
    expect(w.find('[data-testid="outlook-budget-changes-table"]').exists()).toBe(false)
  })
})

describe('Top models share base', () => {
  const rows = [{ key: 'claude-sonnet-4-5', label: 'Sonnet', usd: 307.04, sharePct: 1, spendClass: 'indicative' as const }]
  const footer = (extra: Record<string, unknown>) =>
    mount(ModelSplitPanel, {
      props: { rows, denominatorUsd: 307.04, lane: 'attributed', ...extra },
      global: { stubs: { ChartRankedBar: { template: '<div />' } } },
    })
      .find('[data-testid="model-split-footer-named"]')
      .text()
      .replace(/\s+/g, ' ')

  it("says of people's attributed spend when the page also holds agent run cost", () => {
    expect(footer({ denominatorWord: "people's attributed spend" })).toContain("of people's attributed spend")
  })

  it('keeps its own wording for the other screens', () => {
    expect(footer({})).toContain('of attributed spend')
  })
})
