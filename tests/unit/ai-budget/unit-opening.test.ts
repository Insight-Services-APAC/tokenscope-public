import { describe, it, expect } from 'vitest'
import { LIVE_TOTAL_BASIS, askSummary, canSeeUnitLimits, chartAriaSentence, managerAskState, openingSentence, overBudgetLine, reminderSummary, toolUsdText } from '../../../shared/ai-budget/unit-opening'
import { changeWindow, changesSentence, noProjectLine, toolMovers, usageChangesSentence } from '../../../server/ai-budget/unit-opening'
import { allocateCents, backingSentence, fixOf } from '../../../server/ai-budget/unit-backing'
import { buildUnitChart } from '../../../app/components/ai-budget/unit-chart-geometry'

describe('changeWindow (equal-length comparison)', () => {
  const clockOf = (today: string, settledThrough: string) => ({ today, settledThrough }) as never
  it('on 31 March compares the first 28 days of each month, not 30 against 28', () => {
    expect(changeWindow(clockOf('2026-03-31', '2026-03-30'))).toEqual({
      from: '2026-03-01',
      to: '2026-03-29',
      prevFrom: '2026-02-01',
      prevTo: '2026-03-01',
      days: 28,
      settledDays: 30,
    })
  })
  it('keeps the settled days when last month was long enough', () => {
    expect(changeWindow(clockOf('2026-11-20', '2026-11-19'))).toMatchObject({ to: '2026-11-20', prevTo: '2026-10-20', days: 19, settledDays: 19 })
  })
  it('says so in the sentence when the window was cut short', () => {
    expect(changesSentence([], true, { days: 28 })).toBe('Nothing in usage has moved much by tool since last month. Compared over the first 28 days of each month, because last month was shorter.')
    expect(changesSentence([], true)).toBe('Nothing in usage has moved much by tool since last month.')
    expect(changesSentence([], true, null, true)).toBe('Nothing else in usage has moved much by tool since last month.')
  })
  it('counts the tool changes in usage, never mentions a bill, and never claims they explain the usage changes', () => {
    const m = { kind: 'tool', key: 'anthropic', deltaUsd: 50, nowUsd: 60, thenUsd: 10, line: '+$50 in Claude.', projectId: null, managers: [] } as const
    expect(changesSentence([m], true)).toBe('1 change in usage by tool since last month.')
    expect(changesSentence([m], true)).not.toContain('explain')
    expect(changesSentence([m], true, null)).not.toMatch(/bill/i)
    expect(changesSentence([], false)).not.toMatch(/bill/i)
    expect(usageChangesSentence([m], 0.8)).toBe('1 change explain most of the movement in usage.')
    expect(usageChangesSentence([], null)).toBe('Nothing has moved much in usage.')
  })
})

const base = { unitName: 'Unit A', spentUsd: 950, forecastUsd: 1500, budgetUsd: 1400, passesBudgetOn: '2026-11-29', settledThrough: '2026-11-17', reason: null }

describe('openingSentence', () => {
  it('names the forecast, the budget and the pass day', () => {
    expect(openingSentence(base)).toBe('Unit A is heading for $1,500 against a $1,400 budget this month. It passes the budget around 29 Nov.')
  })
  it('says passed, not passes, when the day is already settled', () => {
    expect(openingSentence({ ...base, passesBudgetOn: '2026-11-10' })).toContain('It passed the budget on 10 Nov.')
  })
  it('says how much is left inside the budget', () => {
    expect(openingSentence({ ...base, forecastUsd: 1000 })).toContain('inside the budget, with $400 to spare')
  })
  it('never says none of the usage counts against a budget, even with no spend', () => {
    const zero = openingSentence({ ...base, spentUsd: 0, forecastUsd: null, budgetUsd: 500, passesBudgetOn: null, reason: null })
    expect(zero).not.toContain('None of')
    expect(zero).not.toMatch(/counts against|bill/i)
    expect(zero).toBe('Unit A has spent $0 so far this month, to 17 Nov against a $500 budget. There is no forecast yet: there is no usage to forecast from.')
  })
  it('names its period, the month to the last settled day', () => {
    expect(openingSentence({ ...base, forecastUsd: null, reason: 'x' })).toContain('so far this month, to 17 Nov')
    expect(chartAriaSentence({ unitName: 'U', settledThrough: '2026-11-17', actualUsd: 950, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: null })).toContain('$950 spent to 17 Nov.')
  })
  it('with Microsoft dollars incomplete, says at least, gives no forecast or verdict, and names the reason', () => {
    const note = 'dollars incomplete: no credit price for 2026-11'
    const s = openingSentence({ ...base, forecastUsd: null, passesBudgetOn: null, atLeast: note })
    expect(s).toBe('Unit A has at least $950 of its $1,400 budget so far this month, to 17 Nov. Whether it is over cannot be said yet (dollars incomplete: no credit price for 2026-11).')
    expect(s).not.toMatch(/heading for|inside the budget|passes|passed/)
    expect(chartAriaSentence({ unitName: 'U', settledThrough: '2026-11-17', actualUsd: 950, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: null, atLeast: true })).toContain('At least $950 spent to 17 Nov.')
  })
  it('does not say last month ended at an exact amount when the line is a lower bound or stops early', () => {
    const a = { unitName: 'U', settledThrough: '2026-11-17', actualUsd: 950, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: 700 }
    expect(chartAriaSentence(a)).toContain('Last month ended at $700.')
    expect(chartAriaSentence({ ...a, lastMonthLowerBound: true })).toContain('Last month reached at least $700.')
    expect(chartAriaSentence({ ...a, lastMonthThrough: '2026-10-12' })).toContain('Last month reached $700 by 12 Oct.')
  })
  it('says there is no budget', () => {
    expect(openingSentence({ ...base, budgetUsd: null, passesBudgetOn: null })).toBe('Unit A is heading for $1,500 this month. It has no budget set.')
  })
  it('gives the reason when there is no forecast, with one full stop', () => {
    expect(openingSentence({ ...base, forecastUsd: null, reason: 'Fewer than 7 days of data.' })).toBe(
      'Unit A has spent $950 so far this month, to 17 Nov against a $1,400 budget. There is no forecast yet: Fewer than 7 days of data.',
    )
  })
})

describe('toolMovers', () => {
  const row = (tool: 'anthropic' | 'microsoft', now: string, then: string, unpriced: string[] | null = null) => ({ tool, now_usd: now, then_usd: then, unpriced_months: unpriced })
  it('gives a signed figure per tool when every dollar is priced', () => {
    const r = toolMovers([row('anthropic', '300', '100'), row('microsoft', '50', '10')])
    expect(r.movers.map((m) => [m.key, m.deltaUsd])).toEqual([['anthropic', 200], ['microsoft', 40]])
    expect(r.incompleteNote).toBeNull()
  })
  it('leaves Microsoft out, with the reason, when either window has unpriced credits', () => {
    const r = toolMovers([row('anthropic', '300', '100'), row('microsoft', '0', '500', ['2026-10'])])
    expect(r.movers.map((m) => m.key)).toEqual(['anthropic'])
    expect(r.incompleteNote).toBe('Microsoft 365 Copilot is not compared: dollars incomplete: no credit price for 2026-10.')
  })
})

describe('a month that leaves usage out', () => {
  it('is over when the priced part alone is over the budget, and never says at least $0', () => {
    const atLeast = 'no price for some usage'
    expect(openingSentence({ ...base, spentUsd: 1400.5, forecastUsd: null, atLeast })).toContain('It is over the budget (no price for some usage).')
    expect(openingSentence({ ...base, spentUsd: 1400, forecastUsd: null, atLeast })).toContain('Whether it is over cannot be said yet')
    const chart = chartAriaSentence({ unitName: 'U', settledThrough: '2026-11-17', actualUsd: 0, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: 0.5, lastMonthLowerBound: true, atLeast: true })
    expect(chart).toContain('Unknown spend to 17 Nov.')
    expect(chart).not.toContain('$0')
  })
  it('says each tool that lacks a price as a floor', () => {
    expect(toolUsdText({ usd: 10.9 })).toBe('$11')
    expect(toolUsdText({ usd: 10.9, unpriced: true })).toBe('at least $10')
    expect(toolUsdText({ usd: 0, unpriced: true })).toBe('Unknown')
  })
  it('compares no tool, Codex included, over a window with usage that has no price', () => {
    const row = { tool: 'openai' as const, now_usd: '0', then_usd: '500', unpriced_months: ['2026-10'] }
    expect(toolMovers([row])).toEqual({ movers: [], incompleteNote: 'OpenAI Codex is not compared: no price for some usage in 2026-10.' })
  })
})

describe('chartAriaSentence', () => {
  it('rounds every "at least" amount down, and never says at least $0', () => {
    const floor = 'the price is missing'
    expect(openingSentence({ ...base, spentUsd: 950.99, forecastUsd: null, atLeast: floor })).toContain('has at least $950 of its')
    expect(openingSentence({ ...base, spentUsd: 0.99, forecastUsd: null, atLeast: floor })).toBe('Unknown: what Unit A has spent so far this month, to 17 Nov, against its $1,400 budget (the price is missing).')
    const s = chartAriaSentence({ unitName: 'U', settledThrough: '2026-11-17', actualUsd: 950.99, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: 700.99, lastMonthLowerBound: true, atLeast: true })
    expect(s).toContain('At least $950 spent to 17 Nov.')
    expect(s).toContain('Last month reached at least $700.')
  })
  it('leaves out what is missing', () => {
    expect(chartAriaSentence({ unitName: 'U', settledThrough: null, actualUsd: null, forecastUsd: null, budgetUsd: null, lastMonthEndUsd: null })).toBe(
      'Cumulative AI spend this month for U. No settled day yet.',
    )
  })
})

describe('action summaries', () => {
  it('says what was sent, what was skipped and what was beyond the cap', () => {
    expect(reminderSummary({ sent: 2, alreadyToday: 1, more: 0 })).toBe('Reminded 2 people. 1 person already had a reminder waiting and skipped.')
    expect(reminderSummary({ sent: 0, alreadyToday: 2, more: 0 })).toBe('Nobody was reminded: 2 people have a reminder waiting.')
    expect(reminderSummary({ sent: 500, alreadyToday: 0, more: 3 })).toContain('3 more people have untagged work; one press reaches at most 500.')
  })
  it('says when a project has no manager or was already asked', () => {
    expect(askSummary({ asked: 0, alreadyAsked: 0, noManager: true })).toContain('no manager')
    expect(askSummary({ asked: 0, alreadyAsked: 1, noManager: false })).toContain('already')
    expect(askSummary({ asked: 2, alreadyAsked: 0, noManager: false })).toBe('Asked 2 managers.')
  })
})

describe('backing fix', () => {
  const r = { total: 1000, unbacked: 500, untagged: 0, unassigned: 0, nobudget: 0, noBudgetAll: 0, above: 0, notBroken: 0, untaggedPeople: 0, unassignedPeople: 0, notBrokenPeople: 0, noBudgetProjects: 0, noBudgetIds: [] as string[] }
  it('picks the largest of the three and its button', () => {
    expect(fixOf({ ...r, untagged: 300, untaggedPeople: 4, nobudget: 200, noBudgetAll: 200, noBudgetProjects: 1, noBudgetIds: ['p'] }).kind).toBe('reminder')
    expect(fixOf({ ...r, untagged: 100, nobudget: 400, noBudgetAll: 400, noBudgetProjects: 2, noBudgetIds: ['p', 'q'] })).toMatchObject({ kind: 'ask', projectIds: ['p', 'q'] })
    expect(fixOf({ ...r, unassigned: 500, unassignedPeople: 3 }).buttonLabel).toBe('Assign their work')
  })
  it('names not broken down yet as the largest cause when that is the whole gap', () => {
    const fix = fixOf({ ...r, total: 26614, unbacked: 26614, notBroken: 26500, notBrokenPeople: 12 })
    expect(fix).toMatchObject({ kind: 'not-broken-down', usd: 26500, buttonLabel: null })
    expect(fix.line).toBe('$26,500 reported by the provider for 12 people who have not signed in, with no project yet.')
  })
  it('ranks the whole no-budget bucket, and offers the button only for projects of this unit', () => {
    const other = fixOf({ ...r, total: 10000, unbacked: 10000, noBudgetAll: 10000 })
    expect(other).toMatchObject({ kind: 'ask', usd: 10000, buttonLabel: null, projectIds: [] })
    expect(other.line).toBe('$10,000 is on projects of other units that run with no budget.')
    const mixed = fixOf({ ...r, total: 10000, unbacked: 10000, noBudgetAll: 9000, nobudget: 400, noBudgetProjects: 1, noBudgetIds: ['p'] })
    expect(mixed).toMatchObject({ kind: 'ask', buttonLabel: 'Ask their managers', projectIds: ['p'] })
    expect(mixed.line).toContain('$9,000 is on projects with no budget in all.')
  })
  it('describes the untagged amount without attributing it to the signed-in count, and offers the reminder only to someone it reaches', () => {
    const some = fixOf({ ...r, total: 1000, unbacked: 500, untagged: 500, untaggedPeople: 3 })
    expect(some).toMatchObject({ kind: 'reminder', buttonLabel: 'Send the reminder' })
    expect(some.line).toBe('$500 of usage is on no project. 3 people can be reminded.')
    const none = fixOf({ ...r, total: 1000, unbacked: 500, untagged: 500, untaggedPeople: 0 })
    expect(none).toMatchObject({ kind: 'reminder', buttonLabel: null })
    expect(none.line).toBe('$500 of usage is on no project.')
    expect(none.line).not.toContain('0 people')
  })
  it('names the money above a project budget when it is the largest cause', () => {
    expect(fixOf({ ...r, above: 400, untagged: 50 }).kind).toBe('above')
  })
  it('says nothing large only when the gap is under 5% of the spend and under $100', () => {
    expect(fixOf({ ...r, total: 1000, unbacked: 30, untagged: 30, untaggedPeople: 1 })).toMatchObject({ kind: 'none', buttonLabel: null, line: 'Nothing large' })
    expect(fixOf({ ...r, total: 1000, unbacked: 0 }).kind).toBe('none')
  })
  it('names the cause when the gap is a small share but over $100, or over 5% but small in dollars', () => {
    expect(fixOf({ ...r, total: 100000, unbacked: 3000, notBroken: 3000, notBrokenPeople: 2 }).kind).toBe('not-broken-down')
    expect(fixOf({ ...r, total: 200, unbacked: 50, untagged: 50, untaggedPeople: 1 }).kind).toBe('reminder')
  })
})

describe('the over-budget need and the manager notice', () => {
  const a = { name: 'Kestrel', spentUsd: 340, budgetUsd: 150, daysLeft: 10 }
  it('states over budget as fact only when every credit is priced', () => {
    expect(overBudgetLine(a)).toBe(`Kestrel is over its own project budget: $340 of $150 this month, with 10 days left. ${LIVE_TOTAL_BASIS}`)
    const lower = overBudgetLine({ ...a, unpricedMonths: ['2026-11'] })
    expect(lower).not.toContain('is over its own project budget')
    expect(lower).toContain('Whether it is over cannot be said yet')
    expect(lower).toContain('at least $340 of its $150')
    expect(lower).toContain('dollars incomplete: no credit price for 2026-11')
  })
  it("names its basis: the live total of all usage, from which the project page's figure can differ while assigned usage is worked out", () => {
    for (const line of [overBudgetLine(a), overBudgetLine({ ...a, unpricedMonths: ['2026-11'] })]) {
      expect(line).toContain("live total of all the project's usage by anyone in any unit")
      expect(line).toContain("the project page's figure can differ while assigned usage is still being worked out")
    }
  })
  it('the manager notice says at least, never over or under, on a lower bound', () => {
    expect(managerAskState({ budgetUsd: 150, spentUsd: 340 })).toBe('it is over its budget this month: $340 of $150')
    const lower = managerAskState({ budgetUsd: 150, spentUsd: 340, unpricedMonths: ['2026-11'] })
    expect(lower).not.toContain('over its budget')
    expect(lower).toContain('at least $340')
    expect(lower).toContain('dollars incomplete')
    expect(managerAskState({ budgetUsd: null, spentUsd: 10, unpricedMonths: ['2026-11'] })).toContain('spent at least $10')
  })
  it('an agent run cost gap makes the total a lower bound in both, named beside any Microsoft gap', () => {
    const gap = [{ reason: 'not-delivered' as const, detail: { days: 2, fromDay: '2026-11-03', toDay: '2026-11-04' } }]
    const line = overBudgetLine({ ...a, agentIncomplete: gap })
    expect(line).not.toContain('is over its own project budget')
    expect(line).toContain('at least $340 of its $150')
    expect(line).toContain('agent run cost not delivered yet for 3–4 Nov')
    const both = overBudgetLine({ ...a, unpricedMonths: ['2026-11'], agentIncomplete: gap })
    expect(both).toContain('dollars incomplete: no credit price for 2026-11; agent run cost not delivered yet for 3–4 Nov')
    const ask = managerAskState({ budgetUsd: 150, spentUsd: 340, agentIncomplete: gap })
    expect(ask).not.toContain('over its budget')
    expect(ask).toContain('at least $340')
    expect(ask).toContain('agent run cost not delivered yet')
    expect(overBudgetLine({ ...a, agentIncomplete: [] })).toBe(overBudgetLine(a))
    expect(managerAskState({ budgetUsd: 150, spentUsd: 340, agentIncomplete: [] })).toBe(managerAskState({ budgetUsd: 150, spentUsd: 340 }))
  })
})

describe('allocateCents', () => {
  it('gives the rounding remainder to the largest bucket so the cents add up', () => {
    const out = allocateCents({ a: 0.004, b: 0.004 }, 0.01)
    expect(Math.round((out.a + out.b) * 100)).toBe(1)
    const many = allocateCents({ covered: 33.333, above: 33.333, rest: 33.334 }, 100)
    expect(Math.round((many.covered + many.above + many.rest) * 100)).toBe(10000)
  })
})

describe('backingSentence', () => {
  it('handles no spend, all covered, and a concentration', () => {
    expect(backingSentence({ scopeName: 'the company', totalUsd: 0, unbackedUsd: 0, top: [], throughDay: null })).toBe('No spend has settled yet this month.')
    expect(backingSentence({ scopeName: 'the company', totalUsd: 900, unbackedUsd: 0, top: [], throughDay: '2026-11-19' })).toContain('has a project budget behind it')
    expect(
      backingSentence({ scopeName: 'EMEA', totalUsd: 1000, unbackedUsd: 400, top: [{ name: 'Unit A', unbackedUsd: 300 }, { name: 'Unit B', unbackedUsd: 50 }], throughDay: '2026-11-19' }),
    ).toBe("$400 of EMEA's $1,000 has no budget behind it this month. Unit A and Unit B hold 88% of that.")
  })
})

describe('buildUnitChart', () => {
  const days = [
    { day: '2026-11-01', cumulativeActualUsd: 10, cumulativeForecastUsd: 10, partial: false },
    { day: '2026-11-02', cumulativeActualUsd: 20, cumulativeForecastUsd: 20, partial: false },
    { day: '2026-11-03', cumulativeActualUsd: null, cumulativeForecastUsd: 30, partial: true },
    { day: '2026-11-04', cumulativeActualUsd: null, cumulativeForecastUsd: 40, partial: false },
  ]
  const layout = { width: 400, height: 200, left: 40, right: 10, top: 10, bottom: 20 }
  it('draws actual only on settled days, the forecast from the last settled day, and a partial column', () => {
    const c = buildUnitChart({ days, lastMonth: [{ dayOfMonth: 1, cumulativeUsd: 5 }, { dayOfMonth: 2, cumulativeUsd: 15 }], budgetUsd: 100, layout })
    expect(c.actualPath.split('L')).toHaveLength(2)
    expect(c.forecastPath.startsWith('M')).toBe(true)
    expect(c.forecastPath.split('L')).toHaveLength(3)
    expect(c.partialRect).not.toBeNull()
    expect(c.budgetY).not.toBeNull()
    expect(c.lastMonthPath).not.toBe('')
    expect(c.yMax).toBeGreaterThanOrEqual(100)
  })
  it('hatches every partial day, not only the first', () => {
    const run = days.map((d, i) => ({ ...d, partial: i === 1 || i === 2 }))
    const one = buildUnitChart({ days, lastMonth: [], budgetUsd: null, layout }).partialRect!
    const two = buildUnitChart({ days: run, lastMonth: [], budgetUsd: null, layout }).partialRect!
    expect(two.width).toBeCloseTo(one.width * 2)
  })
  it('keeps the hatch inside the plot when the partial run reaches the last day', () => {
    const tail = days.map((d, i) => ({ ...d, partial: i >= 2 }))
    const r = buildUnitChart({ days: tail, lastMonth: [], budgetUsd: null, layout }).partialRect!
    expect(r.x + r.width).toBeCloseTo(layout.width - layout.right)
    const head = buildUnitChart({ days: days.map((d, i) => ({ ...d, partial: i === 0 })), lastMonth: [], budgetUsd: null, layout }).partialRect!
    expect(head.x).toBeCloseTo(layout.left)
  })
  it('has no budget line without a budget and no partial column without a partial day', () => {
    const c = buildUnitChart({ days: days.map((d) => ({ ...d, partial: false })), lastMonth: [], budgetUsd: null, layout })
    expect(c.budgetY).toBeNull()
    expect(c.partialRect).toBeNull()
    expect(c.lastMonthPath).toBe('')
  })
})

describe('canSeeUnitLimits', () => {
  it('names Microsoft limits to admins of any region, and to nobody while Microsoft is off', () => {
    expect(canSeeUnitLimits({ role: 'platform-admin' }, true)).toBe(true)
    expect(canSeeUnitLimits({ role: 'admin' }, true)).toBe(true)
    expect(canSeeUnitLimits({ role: 'manager' }, true)).toBe(false)
    expect(canSeeUnitLimits({ role: 'developer' }, true)).toBe(false)
    expect(canSeeUnitLimits({ role: 'admin' }, false)).toBe(false)
  })
})

describe('noProjectLine (issue 961)', () => {
  it('names its basis: untagged work is in no Business Unit, so the usage below leaves it out', () => {
    expect(noProjectLine(1559.4, 1)).toBe('$1,559 of work by people in this unit is on no project (1 person). Untagged work counts in no Business Unit until it is tagged, so the usage below leaves it out.')
    expect(noProjectLine(20, 3)).toContain('(3 people)')
  })
})
