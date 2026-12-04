export type AgentKind = 'foundry' | 'copilot-studio' | 'microsoft-365'
export type AgentPart = 'build' | 'support'
export type PartOfKind = AgentPart | 'not-given'

export interface AgentLinkView {
  projectId: string
  projectCode: string
  projectName: string
  fromDay: string
}

export interface AgentLinkHistoryView extends AgentLinkView {
  id: string
  toDay: string | null
}

export interface AgentListRow {
  id: string
  kind: AgentKind
  name: string
  foundryResource: string | null
  firstSeen: string | null
  lastSeen: string | null
  costToDateUsd: number | null
  link: AgentLinkView | null
  history: AgentLinkHistoryView[]
}

export type AgentCostIncomplete =
  | { reason: 'manual-agent'; detail: { agents: { name: string; kind: AgentKind }[] } }
  | { reason: 'not-delivered'; detail: { days: number; fromDay: string; toDay: string } }
  | { reason: 'not-usd'; detail: { days: number } }

export interface ProjectAgentRow {
  id: string
  kind: AgentKind
  name: string
  foundryResource: string | null
  runUsd: number | null
  noPerAgentFigure: boolean
}

export interface ProjectAgentSection {
  agents: ProjectAgentRow[]
  days: { day: string; costUsd: number }[]
  deliveredThrough: string | null
  firstTaggedDay: string | null
  incomplete: AgentCostIncomplete[]
}

export interface AgentPartMappingRow {
  label: string
  part: AgentPart | null
}

export function partOfKind(label: string | null | undefined, mapping: readonly AgentPartMappingRow[]): PartOfKind {
  const key = (label ?? '').trim().toLowerCase()
  if (key === '') return 'not-given'
  return mapping.find((m) => m.label.trim().toLowerCase() === key)?.part ?? 'not-given'
}

export function foundryAccountName(resource: string | null | undefined): string | null {
  if (!resource) return null
  const tail = resource.split('/').filter(Boolean).pop()
  return tail && tail.length > 0 ? tail : resource
}
