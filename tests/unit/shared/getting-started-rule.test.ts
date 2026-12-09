import { describe, it, expect } from 'vitest'
import {
  GETTING_STARTED_DAYS,
  gettingStarted,
  gettingStartedChecks,
  membersCheck,
  projectDay,
  type GettingStartedFacts,
} from '../../../shared/projects/getting-started'

const none: GettingStartedFacts = {
  today: '2026-12-03',
  createdDay: '2026-12-01',
  budget: null,
  people: { total: 5, sending: 4 },
  agentsLinked: 0,
  repoTagged: false,
  firstUsage: null,
}
const allDone: GettingStartedFacts = {
  ...none,
  budget: { amountUsd: '2000.00', startsDay: null },
  people: { total: 5, sending: 5 },
  repoTagged: true,
  firstUsage: { day: '2026-12-03', usd: '14.20' },
}

describe('the 14 UTC day window', () => {
  it('counts the creation day as day 1', () => {
    expect(projectDay('2026-12-01', '2026-12-01')).toBe(1)
    expect(projectDay('2026-12-01', '2026-12-03')).toBe(3)
  })

  it('shows through day 14 and is gone on day 15, at the UTC day boundary', () => {
    expect(gettingStarted({ ...none, createdDay: '2026-11-20', today: '2026-12-03' })?.day).toBe(14)
    expect(gettingStarted({ ...none, createdDay: '2026-11-20', today: '2026-12-04' })).toBeNull()
    expect(GETTING_STARTED_DAYS).toBe(14)
  })

  it('does not show for a project created after today', () => {
    expect(gettingStarted({ ...none, createdDay: '2026-12-05' })).toBeNull()
  })

  it('goes away when all four checks pass', () => {
    expect(gettingStarted(allDone)).toBeNull()
  })

  it('shows while any one check fails', () => {
    expect(gettingStarted({ ...allDone, repoTagged: false })?.checks.filter((c) => !c.ok).map((c) => c.key)).toEqual(['repo'])
  })
})

describe('the four checks', () => {
  it('reads budget, members, repo and first usage in that order', () => {
    expect(gettingStartedChecks(none).map((c) => c.key)).toEqual(['budget', 'members', 'repo', 'usage'])
  })

  it('each failing check carries its one action, and a passing one carries none', () => {
    const failing = gettingStartedChecks(none)
    expect(failing.map((c) => c.action)).toEqual(['set-budget', 'open-members', 'copy-command', null])
    expect(gettingStartedChecks(allDone).every((c) => c.action === null && c.ok)).toBe(true)
  })

  it('names the amount and the day and amount of the first tagged usage', () => {
    const checks = gettingStartedChecks(allDone)
    expect(checks[0]!.detail).toBe('$2000.00')
    expect(checks[3]!.detail).toBe('2026-12-03, $14.20')
  })

  it('shows a budget that has not started yet with its start day', () => {
    expect(gettingStartedChecks({ ...none, budget: { amountUsd: '500.00', startsDay: '2026-12-10' } })[0]).toMatchObject({ ok: true, detail: '$500.00, from 2026-12-10' })
  })
})

describe('members sending usage', () => {
  it('counts people with a device that has sent usage, and names the rest', () => {
    const c = membersCheck({ total: 5, sending: 4 }, 0)
    expect(c).toMatchObject({ ok: false, action: 'open-members', title: '4 of 5 members are sending usage' })
    expect(c.detail).toBe('1 member has no device sending usage yet.')
  })

  it('passes when everyone is sending', () => {
    expect(membersCheck({ total: 3, sending: 3 }, 0)).toMatchObject({ ok: true, action: null })
  })

  it('a project nobody is on fails, so the manager adds people', () => {
    expect(membersCheck({ total: 0, sending: 0 }, 0)).toMatchObject({ ok: false, action: 'open-members', title: 'No members yet' })
  })

  it('agents are named as agents and never counted as people missing a device', () => {
    const c = membersCheck({ total: 2, sending: 2 }, 3)
    expect(c.ok).toBe(true)
    expect(c.detail).toContain('3 agents')
    expect(c.title).toBe('2 of 2 members sending usage')
    const partly = membersCheck({ total: 2, sending: 1 }, 1)
    expect(partly.title).toBe('1 of 2 members is sending usage')
    expect(partly.detail).toContain('1 member has no device')
    expect(partly.detail).toContain('1 agent on this project')
  })

  it('a project with only agents passes the check and asks nothing of them', () => {
    expect(membersCheck({ total: 0, sending: 0 }, 2)).toMatchObject({ ok: true, action: null })
  })
})
