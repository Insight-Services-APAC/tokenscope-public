import { describe, it, expect } from 'vitest'
import {
  assignmentFlags,
  assignmentPeriod,
  assignmentState,
  assignmentTools,
  assignmentWhoOf,
  countsTowards,
  estimatePeriodWords,
  estimateText,
  splitProblem,
} from '../../../app/components/assignments/assignment-copy'
import type { AssignmentPreview, AssignmentView } from '../../../shared/schemas/usage-assignment'

const TODAY = '2026-11-21'
const P = '9a1e0000-0000-4000-8000-000000000001'
const Q = '9a1e0000-0000-4000-8000-000000000002'

function view(over: Partial<AssignmentView> = {}): AssignmentView {
  return {
    id: '9a1e0000-0000-4000-8000-0000000000a1',
    status: 'active',
    replacesId: null,
    changeId: null,
    version: 1,
    shares: [{ projectId: P, projectName: 'Q3 Results Briefing', pct: 100, accepted: true, projectEnded: false }],
    people: [],
    peopleCount: 0,
    units: [{ id: '9a1e0000-0000-4000-8000-0000000000f1', name: 'Finance' }],
    coveredCount: 236,
    fromDay: '2026-09-01',
    toDay: '2026-12-31',
    tools: null,
    activity: null,
    note: null,
    createdBy: { id: '9a1e0000-0000-4000-8000-0000000000c1', name: 'Mara Lind', active: true },
    createdAt: '2026-09-01T08:00:00.000Z',
    lapseAt: null,
    confirmDue: null,
    updating: null,
    can: { edit: true, end: true, delete: true, decide: false, confirm: false },
    ...over,
  }
}

function preview(over: Partial<AssignmentPreview> = {}): AssignmentPreview {
  return {
    asOf: '2026-11-21T14:05:00.000Z',
    coveredCount: 236,
    amountsShown: true,
    wouldCount: [{ projectId: P, usd: 9500 }],
    staysTagged: 1900,
    staysDefault: 300,
    staysAssigned: 0,
    frozen: 0,
    noPriceTools: [],
    closedMonths: [],
    earliestDay: '2025-11-01',
    needsAcceptance: [],
    outsideAuthority: 0,
    budget: [],
    ...over,
  }
}

const NAMES = new Map([
  [P, 'Q3 Results Briefing'],
  [Q, 'Board pack'],
])
const OPTS = { names: NAMES, fromDay: '2026-09-01', toDay: '2026-10-31', today: TODAY, asOfText: '21 Nov 2026, 14:05 UTC' }

describe('who, when, which tools, what it counts towards', () => {
  it('names units and counts named people, never a person', () => {
    expect(assignmentWhoOf(view())).toBe('Everyone in Finance')
    expect(
      assignmentWhoOf(view({ units: [{ id: 'a', name: 'Finance' }, { id: 'b', name: 'Sales' }], peopleCount: 3 })),
    ).toBe('Everyone in Finance and Sales and 3 named people')
    expect(assignmentWhoOf(view({ units: [], peopleCount: 1 }))).toBe('1 named person')
  })

  it('writes the period in UTC days, with the year once unless it changes', () => {
    expect(assignmentPeriod('2026-09-01', '2026-10-31')).toBe('1 Sep to 31 Oct 2026')
    expect(assignmentPeriod('2025-12-01', '2026-01-31')).toBe('1 Dec 2025 to 31 Jan 2026')
    expect(assignmentPeriod('2026-09-01', null)).toBe('from 1 Sep 2026, no end date')
  })

  it('says all tools, or the chosen ones', () => {
    expect(assignmentTools(null)).toBe('All tools')
    expect(assignmentTools(['claude-code'])).not.toBe('All tools')
  })

  it('names one project, or a split with its percents', () => {
    expect(countsTowards([{ projectName: 'Q3 Results Briefing', pct: 100 }])).toBe('Q3 Results Briefing')
    expect(countsTowards([{ projectName: 'A', pct: 60 }, { projectName: 'B', pct: 40 }])).toBe('A 60%, B 40%')
  })
})

describe('the state of an assignment (spec section 9)', () => {
  it('active, with nothing more to say', () => {
    expect(assignmentState(view(), TODAY, null)).toEqual({ key: 'active', label: 'Active', kind: 'rag-green', detail: null })
  })

  it('waiting: who is asked, that nothing counts yet, and when it lapses', () => {
    const s = assignmentState(
      view({
        status: 'waiting',
        shares: [{ projectId: P, projectName: 'Q3 Results Briefing', pct: 100, accepted: false, projectEnded: false }],
      }),
      TODAY,
      '21 Dec 2026, 08:00',
    )
    expect(s.key).toBe('waiting')
    expect(s.detail).toBe(
      'Waiting for the manager of Q3 Results Briefing to accept. Nothing counts until then. It lapses on 21 Dec 2026, 08:00 if nobody does.',
    )
  })

  it('a split waits on the managers who have not accepted yet, and only those', () => {
    const s = assignmentState(
      view({
        status: 'waiting',
        shares: [
          { projectId: P, projectName: 'A', pct: 50, accepted: true, projectEnded: false },
          { projectId: Q, projectName: 'B', pct: 50, accepted: false, projectEnded: false },
        ],
      }),
      TODAY,
      null,
    )
    expect(s.detail).toBe('Waiting for the manager of B to accept. Nothing counts until then.')
  })

  it('a waiting change leaves the assignment as it was accepted', () => {
    const s = assignmentState(view({ status: 'waiting', replacesId: 'x' }), TODAY, null)
    expect(s.key).toBe('change-waiting')
    expect(s.detail).toContain('Until then the assignment counts as it was accepted.')
  })

  it('declined and lapsed count nothing', () => {
    expect(assignmentState(view({ status: 'declined' }), TODAY, null).label).toBe('Declined')
    const lapsed = assignmentState(view({ status: 'lapsed' }), TODAY, null)
    expect(lapsed.label).toBe('Lapsed')
    expect(lapsed.detail).toBe('Nobody accepted it within 30 days, so nothing counts through it.')
  })

  it('ended, and not started, by the server day', () => {
    const ended = assignmentState(view({ toDay: '2026-10-31' }), TODAY, null)
    expect(ended).toMatchObject({ key: 'ended', label: 'Ended', detail: 'It ended on 31 Oct 2026. Usage up to then stays counted.' })
    expect(assignmentState(view({ toDay: TODAY }), TODAY, null).key).toBe('active')
    expect(assignmentState(view({ fromDay: '2026-12-01' }), TODAY, null)).toMatchObject({
      key: 'not-started',
      detail: 'It starts on 1 Dec 2026.',
    })
  })

  it('project ended: the whole assignment, or one share of a split (partly frozen)', () => {
    const all = assignmentState(
      view({ shares: [{ projectId: P, projectName: 'A', pct: 100, accepted: true, projectEnded: true }] }),
      TODAY,
      null,
    )
    expect(all.key).toBe('project-ended')
    expect(all.detail).toBe('A has ended. Usage up to the end stays counted there; later usage goes back to "not broken down yet".')
    const part = assignmentState(
      view({
        shares: [
          { projectId: P, projectName: 'A', pct: 50, accepted: true, projectEnded: true },
          { projectId: Q, projectName: 'B', pct: 50, accepted: true, projectEnded: false },
        ],
      }),
      TODAY,
      null,
    )
    expect(part.key).toBe('active')
    expect(part.detail).toBe("A has ended: that share stops counting from the project's end.")
  })
})

describe('what else is true of it', () => {
  it('nothing, normally', () => {
    expect(assignmentFlags(view())).toEqual([])
  })

  it('updating, with how much is left', () => {
    expect(assignmentFlags(view({ updating: { daysLeft: 1 } }))[0]).toEqual({
      key: 'updating',
      text: 'Updating: 1 day of usage still to count. Figures that include it say so until it is done.',
    })
    expect(assignmentFlags(view({ updating: { daysLeft: 82 } }))[0]!.text).toContain('82 days of usage still to count')
  })

  it('a change waiting, the assigner gone, and the 90-day question', () => {
    const flags = assignmentFlags(
      view({
        changeId: 'c',
        toDay: null,
        confirmDue: '2026-12-01',
        createdBy: { id: 'x', name: 'Mara Lind', active: false },
      }),
    )
    expect(flags.map((f) => f.key)).toEqual(['change', 'assigner-gone', 'confirm'])
    expect(flags[1]!.text).toBe(
      'Mara Lind, who made it, is no longer active. People with authority over everyone it covers are asked about it instead.',
    )
    expect(flags[2]!.text).toBe('It has no end date, so it is confirmed every 90 days. Next by 1 Dec 2026.')
  })

  it('asks to confirm only an open, active assignment', () => {
    expect(assignmentFlags(view({ confirmDue: '2026-12-01' }))).toEqual([])
    expect(assignmentFlags(view({ confirmDue: '2026-12-01', toDay: null, status: 'waiting' }))).toEqual([])
  })
})

describe('the usage an estimate is about', () => {
  it('names whole months', () => {
    expect(estimatePeriodWords('2026-09-01', '2026-10-31', TODAY)).toBe('September and October usage')
    expect(estimatePeriodWords('2026-11-01', null, TODAY)).toBe('November usage')
    expect(estimatePeriodWords('2026-11-01', '2026-11-30', TODAY)).toBe('November usage')
    expect(estimatePeriodWords('2025-12-01', '2026-01-31', TODAY)).toBe('December 2025 and January usage')
  })

  it('gives the days when they are not whole months, stopping at today', () => {
    expect(estimatePeriodWords('2026-09-15', '2026-10-20', TODAY)).toBe('usage from 15 Sep to 20 Oct 2026')
    expect(estimatePeriodWords('2026-11-01', '2026-11-25', TODAY)).toBe('usage from 1 Nov to 21 Nov 2026')
    expect(estimatePeriodWords('2026-05-01', null, TODAY)).toBe('usage from 1 May to 21 Nov 2026')
  })

  it('is null before the start', () => {
    expect(estimatePeriodWords('2026-12-01', null, TODAY)).toBeNull()
  })
})

describe('the estimate, in the spec\'s words', () => {
  it('what would count, as of when, and what stays', () => {
    const t = estimateText(preview(), OPTS)
    expect(t.headline).toBe(
      'About $9,500 of September and October usage would count towards Q3 Results Briefing (as of 21 Nov 2026, 14:05 UTC). It covers 236 people today.',
    )
    expect(t.lines).toEqual([{ key: 'stays', text: '$1,900 stays where people tagged it and $300 with their own defaults.' }])
  })

  it('one thing that stays reads as a sentence too', () => {
    const t = estimateText(preview({ staysTagged: 0, staysDefault: 300, staysAssigned: 40 }), OPTS)
    expect(t.lines[0]!.text).toBe('$300 stays with their own defaults and $40 with an assignment nearer to the person.')
  })

  it('a split names each project with its dollars', () => {
    const t = estimateText(preview({ wouldCount: [{ projectId: P, usd: 6000 }, { projectId: Q, usd: 3500 }] }), OPTS)
    expect(t.headline).toContain('About $9,500 of September and October usage would count towards Q3 Results Briefing ($6,000) and Board pack ($3,500)')
  })

  it('says what it does to the budget, and marks going over', () => {
    const under = estimateText(preview({ budget: [{ projectId: P, budgetUsd: 15000, spentUsd: 1900, afterUsd: 11400 }] }), OPTS)
    expect(under.lines.at(-1)).toEqual({ key: `budget:${P}`, text: 'This takes the project to 76% of its budget this month.', warn: false })
    const over = estimateText(preview({ budget: [{ projectId: P, budgetUsd: 10000, spentUsd: 1900, afterUsd: 11400 }] }), OPTS)
    expect(over.lines.at(-1)).toMatchObject({ text: 'This takes the project to 114% of its budget this month.', warn: true })
  })

  it('names closed months, frozen dollars and tools with no price', () => {
    const t = estimateText(
      preview({ frozen: 250, closedMonths: ['2026-09', '2026-10'], noPriceTools: ['copilot-agent'] }),
      OPTS,
    )
    const byKey = new Map(t.lines.map((l) => [l.key, l]))
    expect(byKey.get('frozen')!.text).toBe('$250 is on a project that has ended and stays there: it cannot move.')
    expect(byKey.get('closed')).toEqual({
      key: 'closed',
      text: 'It changes months that are already closed: September 2026 and October 2026. Each shows the difference on its snapshot.',
      warn: true,
    })
    expect(byKey.get('no-price')!.text).toMatch(/ has no price set, so that usage adds no dollars here\. It counts all the same\.$/)
  })

  it('says who must accept first', () => {
    const t = estimateText(preview({ needsAcceptance: [P] }), OPTS)
    expect(t.lines.at(-1)!.text).toBe(
      'You do not run Q3 Results Briefing, so its manager is asked to accept first. Nothing counts until then, and the request lapses after 30 days.',
    )
  })

  it('an assignment in force is said in the present tense, and who accepts is its state, not a line', () => {
    const t = estimateText(
      preview({ needsAcceptance: [P], budget: [{ projectId: P, budgetUsd: 15000, spentUsd: 11400, afterUsd: 11400 }] }),
      { ...OPTS, stored: 'counting' },
    )
    expect(t.headline).toContain('About $9,500 of September and October usage counts towards Q3 Results Briefing')
    expect(t.lines.map((l) => l.key)).toEqual(['stays', `budget:${P}`])
    expect(t.lines[1]!.text).toBe('With it, the project is at 76% of its budget this month.')
    const waiting = estimateText(preview({ needsAcceptance: [P] }), { ...OPTS, stored: 'waiting' })
    expect(waiting.headline).toContain('would count towards')
    expect(waiting.lines.map((l) => l.key)).toEqual(['stays'])
  })

  it('shows no amounts for a small group, in the spec\'s words', () => {
    const t = estimateText(
      preview({ coveredCount: 3, amountsShown: false, wouldCount: null, staysTagged: null, staysDefault: null, staysAssigned: null, frozen: null }),
      OPTS,
    )
    expect(t.headline).toBe('It covers 3 people today. Amounts are not shown for small groups.')
    expect(t.headline).not.toContain('$')
    expect(t.lines).toEqual([])
  })

  it('shows no amounts when some of the people are outside the viewer\'s authority, and says so', () => {
    const t = estimateText(
      preview({ amountsShown: false, wouldCount: null, staysTagged: null, staysDefault: null, staysAssigned: null, frozen: null, outsideAuthority: 2 }),
      OPTS,
    )
    expect(t.headline).toBe('It covers 236 people today. Amounts are not shown: 2 people in it are outside your authority.')
  })

  it('nobody covered, and not started yet', () => {
    expect(estimateText(preview({ coveredCount: 0 }), OPTS).headline).toBe('Nobody is covered by this selection today.')
    expect(estimateText(preview({ wouldCount: [{ projectId: P, usd: 0 }] }), { ...OPTS, fromDay: '2026-12-01', toDay: null }).headline).toBe(
      'Nothing counts yet: it starts on 1 Dec 2026. It covers 236 people today.',
    )
  })
})

describe('the split editor', () => {
  it('accepts whole percents adding to 100, each project once', () => {
    expect(splitProblem([{ projectId: P, pct: 100 }])).toBeNull()
    expect(splitProblem([{ projectId: P, pct: 60 }, { projectId: Q, pct: 40 }])).toBeNull()
  })

  it('says what is wrong', () => {
    expect(splitProblem([{ projectId: null, pct: 100 }])).toBe('Pick a project for every line.')
    expect(splitProblem([{ projectId: P, pct: 50 }, { projectId: P, pct: 50 }])).toBe('Each project can appear once.')
    expect(splitProblem([{ projectId: P, pct: 50.5 }, { projectId: Q, pct: 49.5 }])).toBe('Each share is a whole percent from 1 to 100.')
    expect(splitProblem([{ projectId: P, pct: 60 }, { projectId: Q, pct: 30 }])).toBe('The shares add to 90%. They must add to 100%.')
  })
})
