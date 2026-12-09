import { utcDaysBetween } from './budget-end'

// why(invariant): the strip shows for this many UTC days, counting the day the project was created as day 1.
export const GETTING_STARTED_DAYS = 14

export interface GettingStartedFacts {
  today: string
  createdDay: string
  budget: { amountUsd: string; startsDay: string | null } | null
  people: { total: number; sending: number }
  agentsLinked: number
  repoTagged: boolean
  firstUsage: { day: string; usd: string } | null
}

export type CheckKey = 'budget' | 'members' | 'repo' | 'usage'
export type CheckAction = 'set-budget' | 'open-members' | 'copy-command'

export interface GettingStartedCheck {
  key: CheckKey
  ok: boolean
  title: string
  detail: string
  action: CheckAction | null
}

export interface GettingStarted {
  day: number
  days: number
  checks: GettingStartedCheck[]
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

export function projectDay(createdDay: string, today: string): number {
  return utcDaysBetween(createdDay, today) + 1
}

// why(invariant): agents are linked, not assigned, so they are never counted among the people who lack a device; they are named beside the people and ask nothing of them.
export function membersCheck(people: GettingStartedFacts['people'], agentsLinked: number): GettingStartedCheck {
  const agents = agentsLinked > 0 ? `${count(agentsLinked, 'agent', 'agents')} on this project report run cost, not a device.` : ''
  if (people.total === 0) {
    return agentsLinked > 0
      ? { key: 'members', ok: true, title: 'No people yet, only agents', detail: agents, action: null }
      : { key: 'members', ok: false, title: 'No members yet', detail: 'Add the people who work on it.', action: 'open-members' }
  }
  const missing = people.total - people.sending
  if (missing === 0) {
    return { key: 'members', ok: true, title: `${people.sending} of ${count(people.total, 'member', 'members')} sending usage`, detail: agents, action: null }
  }
  const lack = `${count(missing, 'member has', 'members have')} no device sending usage yet.`
  return {
    key: 'members',
    ok: false,
    title: `${people.sending} of ${count(people.total, 'member', 'members')} ${people.sending === 1 ? 'is' : 'are'} sending usage`,
    detail: agents ? `${lack} ${agents}` : lack,
    action: 'open-members',
  }
}

export function gettingStartedChecks(f: GettingStartedFacts): GettingStartedCheck[] {
  return [
    f.budget
      ? {
          key: 'budget',
          ok: true,
          title: 'Budget set',
          detail: f.budget.startsDay ? `$${f.budget.amountUsd}, from ${f.budget.startsDay}` : `$${f.budget.amountUsd}`,
          action: null,
        }
      : { key: 'budget', ok: false, title: 'No budget set yet', detail: 'A budget reports, it blocks nothing.', action: 'set-budget' },
    membersCheck(f.people, f.agentsLinked),
    f.repoTagged
      ? { key: 'repo', ok: true, title: 'A repo is tagged', detail: '', action: null }
      : { key: 'repo', ok: false, title: 'No repo is tagged yet', detail: 'Run the command below in the repo.', action: 'copy-command' },
    f.firstUsage
      ? { key: 'usage', ok: true, title: 'First tagged usage arrived', detail: `${f.firstUsage.day}, $${f.firstUsage.usd}`, action: null }
      : { key: 'usage', ok: false, title: 'No usage tagged to this project yet', detail: 'It shows once a tagged session has sent usage.', action: null },
  ]
}

// why(invariant): null means the strip is not shown: the window is over, or all four checks pass. The checks are read live on every call, so nothing is stored.
export function gettingStarted(f: GettingStartedFacts): GettingStarted | null {
  const day = projectDay(f.createdDay, f.today)
  if (day < 1 || day > GETTING_STARTED_DAYS) return null
  const checks = gettingStartedChecks(f)
  if (checks.every((c) => c.ok)) return null
  return { day, days: GETTING_STARTED_DAYS, checks }
}
