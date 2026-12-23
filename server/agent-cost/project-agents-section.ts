import { agentIncompleteWords, agentKindWords } from '../../shared/agent-cost/incomplete-words'
import {
  AGENT_NOTE_OTHER_RESOURCE,
  AGENT_NOTE_PEOPLES_TIME,
  type ProjectAgentsMonth,
  type ProjectAgentsResponse,
} from '../../shared/agent-cost/project-section'
import { foundryAccountName, partOfKind, type AgentCostIncomplete, type AgentPartMappingRow } from '../../shared/agent-cost/types'
import { m365IncompleteNote } from '../../shared/usage/microsoft-surface'
import { UNPRICED_USAGE_NOTE, codexLowerBoundUsd } from '../../shared/usage/openai-surface'
import { atLeastWords, usdWords } from '../projects/outlook'
import type { ProjectAgentCostResult } from './project-agent-cost'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
export const AGENT_SECTION_MONTHS = 12

export const monthLabel = (m: string): string => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`

export function shiftMonth(month: string, by: number): string {
  const idx = Number(month.slice(0, 4)) * 12 + (Number(month.slice(5, 7)) - 1) + by
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`
}

const monthsBetween = (from: string, to: string): string[] => {
  const out: string[] = []
  for (let m = from; m <= to; m = shiftMonth(m, 1)) out.push(m)
  return out
}

const money = (n: number): string => n.toFixed(2)

const dayWithYear = (day: string): string => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`

export interface AgentSectionInput {
  project: { code: string; display_name: string }
  today: string
  people: readonly { month: string; activity: string | null; costUsd: number }[]
  unpricedMonths: readonly string[]
  lowerBoundMonths: readonly string[]
  mapping: readonly AgentPartMappingRow[]
  agent: ProjectAgentCostResult
  budgets: ReadonlyMap<string, number>
  focusMonth?: string | null
  fullResourceIds?: boolean
}

// why(invariant): the panel follows the page's month only for a real month that has begun; anything else (none, a range, a future month) is this month, as before.
export const agentFocusMonth = (month: string | null | undefined, today: string): string =>
  month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && month <= today.slice(0, 7) ? month : today.slice(0, 7)

// why(invariant): every figure here comes from the rows passed in, so the headline, the bars and the table cannot disagree; the people's figure is one number for the project and is never spread across agents.
export function buildAgentSection(a: AgentSectionInput): ProjectAgentsResponse {
  const name = a.project.display_name || a.project.code
  const nowMonth = a.today.slice(0, 7)
  const spanFirst = shiftMonth(nowMonth, -(AGENT_SECTION_MONTHS - 1))

  const cell = new Map<string, { build: number; support: number; run: number; notGiven: number }>()
  const at = (m: string) => {
    const c = cell.get(m) ?? { build: 0, support: 0, run: 0, notGiven: 0 }
    cell.set(m, c)
    return c
  }
  for (const r of a.people) {
    const part = partOfKind(r.activity, a.mapping)
    const c = at(r.month)
    if (part === 'build') c.build += r.costUsd
    else if (part === 'support') c.support += r.costUsd
    else c.notGiven += r.costUsd
  }
  const focus = agentFocusMonth(a.focusMonth, a.today)
  const perAgentNow = new Map<string, number>()
  const nowRows = new Map<string, { usd: number; noUsd: number }>()
  for (const d of a.agent.days) {
    if (d.day.slice(0, 7) === focus) {
      const n = nowRows.get(d.agentId) ?? { usd: 0, noUsd: 0 }
      if (d.costUsd === null) n.noUsd += 1
      else n.usd += 1
      nowRows.set(d.agentId, n)
    }
    if (d.costUsd === null) continue
    at(d.day.slice(0, 7)).run += d.costUsd
    if (d.day.slice(0, 7) === focus) perAgentNow.set(d.agentId, (perAgentNow.get(d.agentId) ?? 0) + d.costUsd)
  }

  // why(invariant): a month whose only usage has no price had usage, so the period starts there and the total over it is a lower bound.
  const lowerBoundMonths = new Set(a.lowerBoundMonths.filter((m) => m >= spanFirst && m <= nowMonth))
  const withCost = [
    ...new Set([...[...cell].filter(([m, c]) => m >= spanFirst && c.build + c.support + c.run + c.notGiven > 0).map(([m]) => m), ...lowerBoundMonths]),
  ].sort()
  const firstMonth = withCost[0] ?? nowMonth
  const shown = monthsBetween(firstMonth, nowMonth)

  const undelivered = a.agent.incomplete.find((r): r is Extract<AgentCostIncomplete, { reason: 'not-delivered' }> => r.reason === 'not-delivered')
  const months: ProjectAgentsMonth[] = shown.map((m) => {
    const c = cell.get(m) ?? { build: 0, support: 0, run: 0, notGiven: 0 }
    const budget = a.budgets.get(m) ?? 0
    const overlaps = !!undelivered && undelivered.detail.fromDay.slice(0, 7) <= m && m <= undelivered.detail.toDay.slice(0, 7)
    const reason = m === nowMonth || a.agent.stillFillingDays.some((d) => d.slice(0, 7) === m) ? 'filling' : overlaps ? 'undelivered' : null
    // why(invariant): people's usage is what can lack a price, so in such a month their parts and the total are rounded down; the agents' run cost is not.
    const floor = (n: number): string => money(lowerBoundMonths.has(m) ? codexLowerBoundUsd(n) : n)
    return {
      month: m,
      label: monthLabel(m),
      build_usd: floor(c.build),
      support_usd: floor(c.support),
      run_usd: money(c.run),
      not_given_usd: floor(c.notGiven),
      total_usd: floor(c.build + c.support + c.run + c.notGiven),
      budget_usd: budget > 0 ? money(budget) : null,
      partial: reason !== null,
      partial_reason: reason,
      lower_bound: lowerBoundMonths.has(m),
    }
  })

  const run = shown.reduce((n, m) => n + Number(months.find((x) => x.month === m)!.run_usd), 0)
  const m365Note = m365IncompleteNote(a.unpricedMonths.filter((m) => shown.includes(m)))
  const lowerBound = lowerBoundMonths.size > 0
  // why(invariant): a firm total is the sum of the months as the bars state them; a floor is taken from the amounts before that rounding, or it could pass what is known.
  const exact = shown.reduce((n, m) => {
    const c = cell.get(m)
    return c ? n + c.build + c.support + c.run + c.notGiven : n
  }, 0)
  const incomplete = [...(m365Note ? [m365Note] : []), ...(lowerBound ? [`People’s work: ${UNPRICED_USAGE_NOTE}`] : []), ...agentIncompleteWords(a.agent.incomplete)]
  const complete = incomplete.length === 0
  const total = complete ? months.reduce((n, m) => n + Number(m.total_usd), 0) : codexLowerBoundUsd(exact)
  const exactRun = shown.reduce((n, m) => n + (cell.get(m)?.run ?? 0), 0)

  const since = firstMonth === spanFirst ? `in the last ${AGENT_SECTION_MONTHS} months` : `since ${monthLabel(firstMonth)}`
  const budgetTotal = months.reduce((n, m) => n + Number(m.budget_usd ?? 0), 0)
  // why(invariant): with an agent's cost missing or not delivered, the run cost is the least it was; with none of it known it is not a figure.
  const runKnown = a.agent.incomplete.length === 0 ? usdWords(run) : codexLowerBoundUsd(exactRun) > 0 ? atLeastWords(exactRun) : null
  const runClause = runKnown === null ? '. What its agents cost to run is not known yet.' : `, of which ${runKnown} is its agents’ run cost.`
  const headline = complete
    ? [
        `${name} has cost ${usdWords(total)} ${since}.`,
        `${usdWords(run)} of that is its agents’ run cost.`,
        ...(budgetTotal > 0 ? [`That is ${Math.round((total / budgetTotal) * 100)}% of the ${usdWords(budgetTotal)} budget for those months.`] : []),
      ].join(' ')
    : lowerBound && total === 0
      ? `What ${name} has cost ${since} is not known yet: it has usage with no price.`
      : `${name} has cost ${atLeastWords(total)} ${since}${runClause} The total is incomplete, so no budget status is shown.`

  const fc = cell.get(focus) ?? { build: 0, support: 0, run: 0, notGiven: 0 }
  const people = fc.build + fc.support + fc.notGiven
  const peopleLowerBound = lowerBoundMonths.has(focus)
  const focusUndelivered = !!undelivered && undelivered.detail.fromDay.slice(0, 7) <= focus && focus <= undelivered.detail.toDay.slice(0, 7)
  const firstTagged = a.agent.firstTaggedDay
  const rows = a.agent.agents.map((g) => {
    const manual = g.kind !== 'foundry'
    const n = nowRows.get(g.id)
    const gap: 'none' | 'some' | 'all' = manual || (!focusUndelivered && !n?.noUsd) ? 'none' : n?.usd ? 'some' : 'all'
    return {
      id: g.id,
      name: g.name,
      kind: g.kind,
      kind_label: agentKindWords(g.kind),
      foundry_resource: foundryAccountName(g.foundryResource),
      ...(a.fullResourceIds && g.foundryResource ? { foundry_resource_id: g.foundryResource } : {}),
      run_usd: manual || gap === 'all' ? null : money(gap === 'some' ? codexLowerBoundUsd(perAgentNow.get(g.id) ?? 0) : (perAgentNow.get(g.id) ?? 0)),
      no_per_agent_figure: manual,
      usd_gap: gap,
    }
  })
  return {
    project: a.project,
    headline,
    total_usd: money(total),
    run_usd: money(run),
    complete,
    incomplete,
    still_filling_days: a.agent.stillFillingDays,
    months,
    this_month: {
      label: monthLabel(focus),
      agents: rows,
      people_usd: money(peopleLowerBound ? codexLowerBoundUsd(people) : people),
      people_lower_bound: peopleLowerBound,
      total_usd: complete ? money(people + fc.run) : null,
    },
    first_day_label: firstTagged && `${firstMonth}-01` < firstTagged ? `Agent run cost from ${dayWithYear(firstTagged)}` : null,
    notes: [AGENT_NOTE_OTHER_RESOURCE, AGENT_NOTE_PEOPLES_TIME],
  }
}
