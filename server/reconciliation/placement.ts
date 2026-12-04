
export function normalizeCostCentre(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const n = raw.trim().toLowerCase()
  return n.length > 0 ? n : null
}

export interface PlacementCandidate {
  orgUnitId: string
  regionId: string
  costCentreCode: string | null
}

export type PlacementReason = 'matched' | 'no-cost-centre' | 'no-match' | 'ambiguous'

export interface PlacementResult {
  placed: boolean
  orgUnitId: string | null
  regionId: string | null
  reason: PlacementReason
}

const UNPLACED = (reason: PlacementReason): PlacementResult => ({
  placed: false,
  orgUnitId: null,
  regionId: null,
  reason,
})

export function decidePlacement(
  costCentre: string | null | undefined,
  candidates: readonly PlacementCandidate[],
): PlacementResult {
  const target = normalizeCostCentre(costCentre)
  if (target === null) return UNPLACED('no-cost-centre')

  const hits = candidates.filter((c) => normalizeCostCentre(c.costCentreCode) === target)
  if (hits.length === 0) return UNPLACED('no-match')
  if (hits.length > 1) return UNPLACED('ambiguous')

  const hit = hits[0]!
  return { placed: true, orgUnitId: hit.orgUnitId, regionId: hit.regionId, reason: 'matched' }
}
