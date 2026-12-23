// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import ProjectOutlook from '../../../app/components/projects/ProjectOutlook.vue'
import ModelSplitPanel from '../../../app/components/reporting/ModelSplitPanel.vue'
import type { PoolAllocationHistory } from '../../../server/projects/budget-replay'
import { buildOutlook, resolveOutlookFrame, resolveRangeFrame, type OutlookReads } from '../../../server/projects/outlook'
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

  it('a part whose usage has no price reads Unknown, and an empty list never says there was no spend', () => {
    const unpriced = { lowerBound: true, daily: new Map<string, number>() }
    const rows = mountIt(outlook({ ...unpriced, kinds: [{ activity: null, costUsd: 0, unpriced: true }, { activity: 'review', costUsd: 0 }], tools: [{ tool: 'codex', basis: 'own-tag', costUsd: 0, unpriced: true }] }))
    expect(rows.find('[data-testid="outlook-kind-none"]').text()).toContain('Unknown')
    expect(rows.find('[data-testid="outlook-tool-codex"]').text()).toContain('Unknown')
    expect(rows.find('[data-testid="outlook-kind-review"]').text()).toContain('$0.00')
    const empty = mountIt(outlook({ ...unpriced, kinds: [], tools: [] }))
    expect(empty.find('[data-testid="outlook-bought-empty"]').text()).toContain('has no price yet')
    expect(empty.text()).not.toMatch(/No spend|at least/)
  })

  it('a kind, a part and a tool that cost under a cent say so', () => {
    const w = mountIt(outlook({ agent: AGENT, kinds: [{ activity: 'review', costUsd: 0.003 }], tools: [{ tool: 'codex', basis: 'own-tag', costUsd: 0.003 }] }))
    expect(w.find('[data-testid="outlook-kind-review"]').text()).toContain('under $0.01')
    expect(w.find('[data-testid="outlook-tool-codex"]').text()).toContain('under $0.01')
    expect(w.find('[data-testid="outlook-parts"]').text()).toContain('under $0.01')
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

  // why(invariant): a month counts an allocation's current amount, so a past month whose budget was later edited in place draws flat at that amount, not at the level replayed for its days (issue 1212 moves amount edits to the current month).
  it('draws a past month flat at the amount it counts when its budget was later edited in place', () => {
    const o = outlook({ budgetUsd: 1400, budgetHistory: [{ id: 'base', kind: 'baseline', initial: { amountUsd: 1000, ...RANGE }, addedAt: null, addedBy: null, updates: [{ at: '2027-02-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 1400, ...RANGE } }] }] })
    expect(o.chart.budget_start_usd).toBeUndefined()
    expect(o.chart.budget_usd).toBe(1400)
    const w = mountIt(o)
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-budget-line"]').exists()).toBe(true)
    expect(w.find('[data-testid="outlook-budget-changes-table"]').exists()).toBe(false)
  })
})

describe('Budget against time over several months', () => {
  const q4 = (budgetUsd: number) =>
    buildOutlook({
      project: { id: PID, code: 'ATLAS', display_name: 'Atlas migration' },
      facts: { createdDay: '2026-06-16', endDay: '2026-12-31', firstSpendDay: null, ended: false },
      frame: resolveRangeFrame('2026-10-01', '2026-12-31'),
      today: '2027-01-05',
      settledThrough: '2027-01-04',
      reads: {
        daily: new Map([['2026-10-02', 307]]),
        budgetUsd,
        budgetHistory: [
          { id: 'base', kind: 'baseline', initial: { amountUsd: 1000, from: '2026-06-16T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' }, addedAt: null, addedBy: null, updates: [] },
          { id: 'top', kind: 'top-up', initial: { amountUsd: 500, from: '2026-10-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' }, addedAt: '2026-10-10T09:00:00.000Z', addedBy: { viaRequest: true, askedBy: 'Priya Nair', approvedBy: 'Sam Lee' }, updates: [] },
        ],
        kinds: [{ activity: null, costUsd: 307 }],
        tools: [{ tool: 'claude-code', basis: 'own-tag', costUsd: 307 }],
        dollarsIncomplete: null,
      },
      pending: null,
    })

  it('draws the running line to the frame budget, no flat line, and the marker with its amount a month', () => {
    const w = mountIt(q4(4500))
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(true)
    expect(w.findAll('[data-testid="outlook-budget-line"]')).toHaveLength(1)
    expect(w.find('[data-testid="outlook-budget-line"]').element.tagName.toLowerCase()).toBe('path')
    expect(w.find('[data-testid="outlook-budget-label"]').text()).toBe('Budget $4,500')
    expect(w.find('[data-testid="outlook-budget-mark-0"] title').text()).toBe('Oct 10, 2026: budget up $500 a month from Oct 2026 (Oct 2026: $1,500 a month). Asked by: Priya Nair. Approved by: Sam Lee.')
    const table = w.find('[data-testid="outlook-budget-changes-table"]')
    expect(table.find('thead').text()).toContain("Month's budget")
    expect(table.find('tbody tr').text()).toContain('Priya Nair')
    expect(table.find('tbody tr').text()).toContain('Oct 2026')
  })

  it('falls back to the one flat line with no markers when the history does not add up', () => {
    const w = mountIt(q4(5000))
    expect(w.find('[data-testid="outlook-budget-steps"]').exists()).toBe(false)
    expect(w.find('[data-testid="outlook-budget-line"]').element.tagName.toLowerCase()).toBe('line')
    expect(w.find('[data-testid="outlook-budget-changes"]').exists()).toBe(false)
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
