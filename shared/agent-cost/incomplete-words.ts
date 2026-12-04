import type { AgentCostIncomplete, AgentKind } from './types'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const KIND_WORDS: Record<AgentKind, string> = {
  foundry: 'Foundry',
  'copilot-studio': 'Copilot Studio',
  'microsoft-365': 'Microsoft 365 Copilot',
}

export const agentKindWords = (kind: AgentKind): string => KIND_WORDS[kind]

const dayPart = (day: string): { d: number; m: string; y: string } => ({ d: Number(day.slice(8, 10)), m: MONTHS[Number(day.slice(5, 7)) - 1] ?? '', y: day.slice(0, 4) })

// why(invariant): a UTC day label, never converted to the viewer's zone; the day is a provider fact.
export function dayRangeWords(fromDay: string, toDay: string): string {
  const a = dayPart(fromDay)
  const b = dayPart(toDay)
  if (fromDay === toDay) return `${a.d} ${a.m}`
  if (a.y !== b.y) return `${a.d} ${a.m} ${a.y} to ${b.d} ${b.m} ${b.y}`
  if (a.m === b.m) return `${a.d}–${b.d} ${a.m}`
  return `${a.d} ${a.m} to ${b.d} ${b.m}`
}

export function agentIncompleteWords(list: readonly AgentCostIncomplete[]): string[] {
  const out: string[] = []
  for (const r of list) {
    if (r.reason === 'manual-agent') {
      for (const a of r.detail.agents) {
        out.push(`${a.name}: no per-agent figure. Microsoft does not report run cost per agent for ${KIND_WORDS[a.kind]} agents.`)
      }
    } else if (r.reason === 'not-delivered') {
      out.push(`agent run cost not delivered yet for ${dayRangeWords(r.detail.fromDay, r.detail.toDay)}`)
    } else {
      out.push(`agent run cost not in US dollars for ${r.detail.days} ${r.detail.days === 1 ? 'day' : 'days'}`)
    }
  }
  return out
}

// why(invariant): one string serves every page that already hides budget status when it is set, so agent and Microsoft gaps gate them the same way.
export function combinedIncompleteNote(m365Note: string | null, agent: readonly AgentCostIncomplete[]): string | null {
  const parts = [...(m365Note ? [m365Note] : []), ...agentIncompleteWords(agent)]
  if (parts.length === 0) return null
  return parts.join('; ').replace(/\.$/, '')
}
