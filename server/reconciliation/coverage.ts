
export type CoverageState =
  | 'mislinked'
  | 'coverage-unknown'
  | 'stale'
  | 'not-installed'
  | 'suspended'
  | 'not-onboarded'
  | 'connected'

export const COVERAGE_STATES: readonly CoverageState[] = [
  'mislinked',
  'coverage-unknown',
  'stale',
  'not-installed',
  'suspended',
  'not-onboarded',
  'connected',
]

export type OrgInstallationState = 'not-found' | 'suspended' | 'different-app' | 'active' | 'probe-failed'

export interface OrgCoverageFacts {
  providerOrgId: string | null
  linkedEnterpriseId: string | null
  costOwningUnitId: string | null
  targetEnterpriseId: string
  censusAvailable: boolean
  inCensus: boolean
  installation: OrgInstallationState
}

export function classifyOrgCoverage(facts: OrgCoverageFacts): CoverageState {
  const { providerOrgId, linkedEnterpriseId, costOwningUnitId, targetEnterpriseId, censusAvailable, inCensus, installation } = facts

  if (providerOrgId !== null && linkedEnterpriseId !== null && linkedEnterpriseId !== targetEnterpriseId) {
    return 'mislinked'
  }

  if (installation === 'different-app' || installation === 'probe-failed') {
    return 'coverage-unknown'
  }

  if (censusAvailable && providerOrgId !== null && !inCensus) return 'stale'

  if (installation === 'not-found') {
    if (!censusAvailable) return 'coverage-unknown'
    if (inCensus) return 'not-installed'
    return 'coverage-unknown'
  }

  if (installation === 'suspended') return 'suspended'

  if (providerOrgId === null || linkedEnterpriseId !== targetEnterpriseId || costOwningUnitId === null) {
    return 'not-onboarded'
  }

  return 'connected'
}

export interface EnterpriseCoverageSummary {
  denominator: number | null
  connected: number
  states: Record<CoverageState, number>
}

function zeroedStateCounts(): Record<CoverageState, number> {
  const out = {} as Record<CoverageState, number>
  for (const s of COVERAGE_STATES) out[s] = 0
  return out
}

export function summariseEnterpriseCoverage(
  orgStates: readonly CoverageState[],
  opts: { censusAvailable: boolean; censusCapped: boolean; censusSize: number },
): EnterpriseCoverageSummary {
  const states = zeroedStateCounts()
  for (const s of orgStates) states[s] += 1
  const denominator = opts.censusAvailable && !opts.censusCapped ? opts.censusSize : null
  return { denominator, connected: states.connected, states }
}

export function isNonConnected(state: CoverageState): boolean {
  return state !== 'connected'
}
