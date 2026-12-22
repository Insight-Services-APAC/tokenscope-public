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

// why(security): only the last path segment leaves the server for non-admins; an id that ends at a subscription or resource group has no name to give.
export function foundryAccountName(resource: string | null | undefined): string | null {
  const parts = (resource ?? '').split('/').map((p) => p.trim()).filter(Boolean)
  const tail = parts.at(-1)
  if (!tail) return null
  const parent = parts.at(-2)?.toLowerCase()
  return parent === 'subscriptions' || parent === 'resourcegroups' ? null : tail
}

// why(security): agent link events record the full resource id; a reader who is not a platform admin gets the name only.
export function shortResourceIds(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || !('foundryResource' in payload)) return payload
  const { foundryResource } = payload
  return { ...payload, foundryResource: typeof foundryResource === 'string' ? foundryAccountName(foundryResource) : null }
}
