import type { ProviderSurfaceAdapter } from './lanes'

export const M365_COPILOT_TOOL = 'm365-copilot'

export const MICROSOFT_LANE = 'microsoft'

export const MICROSOFT_LANE_LABEL = 'Microsoft 365 Copilot'

export const microsoftSurfaceAdapter = {
  provider: 'microsoft',
  lanes: [{ id: MICROSOFT_LANE, label: MICROSOFT_LANE_LABEL, tools: [M365_COPILOT_TOOL] }],
} as const satisfies ProviderSurfaceAdapter

export interface M365Disclosure {
  credits: number
  unpricedCredits: number
  unpricedMonths: string[]
}

export function m365IncompleteNote(months: readonly string[] | undefined | null): string | null {
  if (!months || months.length === 0) return null
  return `dollars incomplete: no credit price for ${months.join(', ')}`
}

// why(invariant): a page that reads spend in more than one pass names every unpriced month once, from all of them.
export function m365IncompleteNoteOf(...parts: (readonly string[] | undefined | null)[]): string | null {
  return m365IncompleteNote([...new Set(parts.flatMap((p) => p ?? []))].sort())
}
