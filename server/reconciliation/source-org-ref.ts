
export type SourceOrgProvider = 'anthropic' | 'github' | null

export interface SourceOrgRef {
  provider: SourceOrgProvider
  externalOrgId: string | null
}

export const ANTHROPIC_SOURCE_PREFIX = 'anthropic-analytics-api'
export const GITHUB_SEAT_SOURCE_PREFIX = 'copilot-seat'

export function parseActualSpendSourceOrgRef(source: string): SourceOrgRef {
  if (source === ANTHROPIC_SOURCE_PREFIX) return { provider: 'anthropic', externalOrgId: null }
  if (source.startsWith(`${ANTHROPIC_SOURCE_PREFIX}:`)) {
    const rest = source.slice(ANTHROPIC_SOURCE_PREFIX.length + 1).trim()
    return { provider: 'anthropic', externalOrgId: rest || null }
  }
  if (source.startsWith(`${GITHUB_SEAT_SOURCE_PREFIX}:`)) {
    const rest = source.slice(GITHUB_SEAT_SOURCE_PREFIX.length + 1).trim()
    return { provider: 'github', externalOrgId: rest && rest !== 'unknown' ? rest : null }
  }
  return { provider: null, externalOrgId: null }
}
