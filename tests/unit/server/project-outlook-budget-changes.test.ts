import { describe, it, expect } from 'vitest'
import { buildOutlook, closedMonthFrame, resolveOutlookFrame, type OutlookFrame } from '../../../server/projects/outlook'
import { buildBudgetHistory, type PoolAllocationHistory } from '../../../server/projects/budget-replay'

const PROJECT = { id: '9a1e0000-0000-4000-8000-000000000001', code: 'ATLAS', display_name: 'Atlas migration' }
const OPEN = { from: '2026-01-01T00:00:00.000Z', to: '2099-01-01T00:00:00.000Z' }
const REQUEST = { viaRequest: true, askedBy: 'Priya Nair', approvedBy: 'Sam Lee' }

const baseline = (amountUsd: number, range: { from: string | null; to: string | null } = OPEN, updates: PoolAllocationHistory['updates'] = []): PoolAllocationHistory => ({
  id: 'base',
  kind: 'baseline',
  initial: { amountUsd, ...range },
  addedAt: null,
  addedBy: null,
  updates,
})
const topUp = (id: string, amountUsd: number, addedAt: string, range: { from: string | null; to: string | null } = OPEN, who = REQUEST, updates: PoolAllocationHistory['updates'] = []): PoolAllocationHistory => ({
  id,
  kind: 'top-up',
  initial: { amountUsd, ...range },
  addedAt,
  addedBy: who,
  updates,
})

const FACTS = { createdDay: '2026-07-01', endDay: null, firstSpendDay: null, ended: false }
const build = (history: PoolAllocationHistory[], frame: OutlookFrame, today: string, budget = 1000, facts = FACTS) =>
  buildOutlook({
    project: PROJECT,
    facts,
    frame,
    today,
    settledThrough: today,
    reads: { daily: new Map([[frame.from, 100]]), budgetUsd: budget, budgetHistory: history, kinds: [], tools: [], dollarsIncomplete: null },
    pending: null,
  })
const steps = (o: ReturnType<typeof build>) => o.chart.budget_changes?.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])

describe('buildOutlook: the budget line replayed from each allocation history', () => {
  const dec = resolveOutlookFrame({ ...FACTS, createdDay: '2026-12-01' }, '2026-12-20')
  const decBuild = (history: PoolAllocationHistory[], budget = 2500) => build(history, dec, '2026-12-20', budget, { ...FACTS, createdDay: '2026-12-01' })

  it('steps the line at the top-up and names the day, amount, asker and approver', () => {
    const o = decBuild([baseline(2000), topUp('t', 500, '2026-12-12T09:00:00.000Z')])
    expect(o.chart.budget_usd).toBe(2500)
    expect(o.chart.budget_start_usd).toBe(2000)
    expect(o.chart.budget_changes).toEqual([
      { day: '2026-12-12', x: 11, label: 'Dec 12', kind: 'top-up', amount_usd: '500.00', budget_after_usd: '2500.00', via: 'request', asked_by: 'Priya Nair', approved_by: 'Sam Lee' },
    ])
    expect(o.chart.aria_label).toContain('budget that changed once')
  })

  it('says a direct top-up had no asker instead of inventing one', () => {
    const o = decBuild([baseline(2000), topUp('t', 500, '2026-12-12T09:00:00.000Z', OPEN, { viaRequest: false, askedBy: 'Someone', approvedBy: 'Sam Lee' })])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ via: 'direct', asked_by: null, approved_by: 'Sam Lee' })
  })

  it('steps for an in-place edit of the baseline, down as well as up', () => {
    const edits = [
      { at: '2026-12-05T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 2400, ...OPEN } },
      { at: '2026-12-09T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 2250, ...OPEN } },
    ]
    const o = decBuild([baseline(2000, OPEN, edits)], 2250)
    expect(o.chart.budget_start_usd).toBe(2000)
    expect(steps(o)).toEqual([
      ['2026-12-05', 'edit', '400.00', '2400.00'],
      ['2026-12-09', 'edit', '-150.00', '2250.00'],
    ])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: null, approved_by: 'Sam Lee' })
    expect(o.chart.aria_label).toContain('changed 2 times')
  })

  it('looks exactly as before with no top-up or edit', () => {
    expect(decBuild([baseline(2000)], 2000).chart).not.toHaveProperty('budget_changes')
    expect(decBuild([], 0).chart).not.toHaveProperty('budget_start_usd')
  })

  it('starts a closed August at what it was, though the budget was raised in August and again in September', () => {
    const o = build([baseline(1000), topUp('a', 500, '2026-08-10T09:00:00.000Z'), topUp('s', 500, '2026-09-05T09:00:00.000Z')], closedMonthFrame('2026-08'), '2026-12-20', 2000)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([['2026-08-10', 'top-up', '500.00', '1500.00']])
  })

  it('shows a top-up approved 6 Aug that ended 9 Aug when August is viewed on 11 Aug', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' })], resolveOutlookFrame(FACTS, '2026-08-11'), '2026-08-11')
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-09', 'ended', '-500.00', '1000.00'],
    ])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: 'Priya Nair', approved_by: 'Sam Lee' })
    expect(o.chart.budget_changes?.[1]).toMatchObject({ asked_by: null, approved_by: null })
  })

  it('a budget whose last day is the frame\'s last day counts through it and is no step', () => {
    const o = build([baseline(1000, { from: '2026-09-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z' })], closedMonthFrame('2026-12'), '2027-01-02')
    expect(o.chart.budget_changes ?? []).toHaveLength(0)
    expect(o.chart.budget_usd).toBe(1000)
  })

  it('starts at 1500 for a top-up made 20 Jul that ends 9 Aug, with one ended step', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-07-20T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' })], closedMonthFrame('2026-08'), '2026-08-11')
    expect(o.chart.budget_start_usd).toBe(1500)
    expect(steps(o)).toEqual([['2026-08-09', 'ended', '-500.00', '1000.00']])
  })

  it('counts a top-up ending 25 Aug once when August is viewed on 11 Aug', () => {
    const o = build([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-25T00:00:00.000Z' })], resolveOutlookFrame(FACTS, '2026-08-11'), '2026-08-11', 1500)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('does not add up expired top-ups across a project range', () => {
    const facts = { createdDay: '2026-07-01', endDay: '2026-09-30', firstSpendDay: null, ended: true }
    const frame = resolveOutlookFrame(facts, '2026-12-20')
    const ended = (id: string, at: string, to: string) => topUp(id, 500, at, { from: OPEN.from, to })
    const o = build([baseline(1000, { from: OPEN.from, to: '2026-10-01T00:00:00.000Z' }), ended('a', '2026-07-12T09:00:00.000Z', '2026-07-20T00:00:00.000Z'), ended('b', '2026-08-12T09:00:00.000Z', '2026-08-20T00:00:00.000Z')], frame, '2026-12-20', 2000, facts)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-07-12', 'top-up', '500.00', '1500.00'],
      ['2026-07-20', 'ended', '-500.00', '1000.00'],
      ['2026-08-12', 'top-up', '500.00', '1500.00'],
      ['2026-08-20', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('leaves a September-only top-up out of August', () => {
    const sept = topUp('s', 700, '2026-09-05T09:00:00.000Z', { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' })
    const aug = build([baseline(1000), sept], closedMonthFrame('2026-08'), '2026-12-20', 1000)
    expect(aug.chart).not.toHaveProperty('budget_changes')
    const withRaise = build([baseline(1000), sept, topUp('a', 300, '2026-08-10T09:00:00.000Z')], closedMonthFrame('2026-08'), '2026-12-20', 1300)
    expect(withRaise.chart.budget_start_usd).toBe(1000)
    expect(steps(withRaise)).toEqual([['2026-08-10', 'top-up', '300.00', '1300.00']])
  })

  it('moves the end when a range is extended with no change of amount', () => {
    const extension = [{ at: '2026-08-08T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-25T00:00:00.000Z' } }]
    const o = build([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' }, REQUEST, extension)], resolveOutlookFrame(FACTS, '2026-08-11'), '2026-08-11', 1500)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('revives a top-up that had already ended when its range is extended', () => {
    const revive = [{ at: '2026-08-12T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-25T00:00:00.000Z' } }]
    const o = build([baseline(1000), topUp('t', 500, '2026-08-06T09:00:00.000Z', { from: OPEN.from, to: '2026-08-09T00:00:00.000Z' }, REQUEST, revive)], resolveOutlookFrame(FACTS, '2026-08-13'), '2026-08-13', 1500)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-09', 'ended', '-500.00', '1000.00'],
      ['2026-08-12', 'edit', '500.00', '1500.00'],
      ['2026-08-25', 'ended', '-500.00', '1000.00'],
    ])
  })

  it('still draws the steps when the baseline has already expired and the budget now reads 0', () => {
    const range = { from: OPEN.from, to: '2026-08-15T00:00:00.000Z' }
    const o = build([baseline(1000, range), topUp('t', 500, '2026-08-06T09:00:00.000Z', range)], resolveOutlookFrame(FACTS, '2026-08-20'), '2026-08-20', 0)
    expect(o.chart.budget_usd).toBeNull()
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-15', 'ended', '-1500.00', '0.00'],
    ])
  })
})

describe('buildOutlook: the replay needs no state matching and no frame budget', () => {
  const aug = () => resolveOutlookFrame(FACTS, '2026-08-11')

  it('keeps two identical top-ups apart when the first is edited, each with its own asker', () => {
    const edit = [{ at: '2026-08-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 500, from: OPEN.from, to: '2026-08-20T00:00:00.000Z' } }]
    const second = { viaRequest: true, askedBy: 'Alex Kim', approvedBy: 'Sam Lee' }
    const o = build([baseline(1000), topUp('a', 500, '2026-08-06T09:00:00.000Z', OPEN, REQUEST, edit), topUp('b', 500, '2026-08-07T09:00:00.000Z', OPEN, second)], aug(), '2026-08-11', 2000)
    expect(steps(o)).toEqual([
      ['2026-08-06', 'top-up', '500.00', '1500.00'],
      ['2026-08-07', 'top-up', '500.00', '2000.00'],
      ['2026-08-20', 'ended', '-500.00', '1500.00'],
    ])
    expect(o.chart.budget_changes?.map((c) => c.asked_by)).toEqual(['Priya Nair', 'Alex Kim', null])
  })

  it('counts a top-up with no recorded creation over its range and names nobody as having asked', () => {
    const legacy: PoolAllocationHistory = { id: 'old', kind: 'top-up', initial: { amountUsd: 500, from: '2026-07-01T00:00:00.000Z', to: '2026-08-05T00:00:00.000Z' }, addedAt: null, addedBy: null, updates: [] }
    const o = build([baseline(1000), legacy], aug(), '2026-08-11', 1000)
    expect(o.chart.budget_start_usd).toBe(1500)
    expect(steps(o)).toEqual([['2026-08-05', 'ended', '-500.00', '1000.00']])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ asked_by: null, approved_by: null })
  })

  it('draws the level a month had, though no change happened in it and the budget was raised later', () => {
    const o = build([baseline(1000, OPEN, [{ at: '2026-09-10T10:00:00.000Z', approvedBy: 'Sam Lee', state: { amountUsd: 1400, ...OPEN } }])], closedMonthFrame('2026-08'), '2026-12-20', 1400)
    expect(o.chart.budget_usd).toBe(1400)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart).not.toHaveProperty('budget_changes')
    expect(o.chart.aria_label).toContain('against a $1,000 budget')
  })

  it('steps for a baseline created mid-month with a range that starts earlier', () => {
    const made: PoolAllocationHistory = { ...baseline(1000), addedAt: '2026-08-10T08:00:00.000Z', addedBy: { viaRequest: false, askedBy: null, approvedBy: 'Sam Lee' } }
    const o = build([made], aug(), '2026-08-11', 1000)
    expect(o.chart.budget_start_usd).toBe(0)
    expect(steps(o)).toEqual([['2026-08-10', 'edit', '1000.00', '1000.00']])
    expect(o.chart.budget_changes?.[0]).toMatchObject({ via: 'direct', asked_by: null, approved_by: 'Sam Lee' })
  })
})

describe('buildBudgetHistory: from the row, its creation link and its own updates', () => {
  const row = (id: string, createdEventId: string | null) => ({ id, kind: 'top-up' as const, amountUsd: 500, from: OPEN.from, to: OPEN.to, createdAt: '2026-08-06T09:00:00.000Z', createdEventId })
  const creators = new Map([['e1', REQUEST]])

  it('counts from created_at and takes the asker from the creating event', () => {
    const [h] = buildBudgetHistory([row('t', 'e1')], [], creators)
    expect(h).toMatchObject({ addedAt: '2026-08-06T09:00:00.000Z', addedBy: REQUEST, initial: { amountUsd: 500 } })
  })

  it('starts an edited row from its first update before-state and keeps its updates in time order', () => {
    const state = { amountUsd: 500, ...OPEN }
    const later = { allocationId: 't', at: '2026-08-20T00:00:00.000Z', approvedBy: null, before: { ...state, amountUsd: 400 }, after: { ...state, amountUsd: 450 } }
    const first = { allocationId: 't', at: '2026-08-10T00:00:00.000Z', approvedBy: 'Sam Lee', before: state, after: { ...state, amountUsd: 400 } }
    const other = { allocationId: 'x', at: '2026-08-09T00:00:00.000Z', approvedBy: null, before: { ...state, amountUsd: 1 }, after: state }
    const [h] = buildBudgetHistory([row('t', 'e1')], [later, first, other], creators)
    expect(h!.initial.amountUsd).toBe(500)
    expect(h!.updates.map((u) => u.state.amountUsd)).toEqual([400, 450])
  })

  it('treats a row whose link is NULL as unknown: over its range, no asker', () => {
    const [h] = buildBudgetHistory([row('t', null)], [], creators)
    expect(h).toMatchObject({ addedAt: null, addedBy: null })
  })
})
