import { ALL_REGIONS } from '#shared/reports/types'

export type RegionLanding = 'all-regions' | 'own-region' | null | undefined

// why(rbac): an explicit unit drill names one region (the server reads it off the unit), so it outranks the all-regions landing; an unknown grant falls to the clamped width, never the whole-company view.
export function showsAllRegions(region: string | null, ou: string | null, landing: RegionLanding): boolean {
  if (region === ALL_REGIONS) return true
  if (region || ou) return false
  return landing === 'all-regions'
}
