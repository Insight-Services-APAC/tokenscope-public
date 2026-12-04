import type { RegionalDriversResp, RegionalTrendResp } from '../regional-report-types'
import type { BehaviourReport } from '#shared/reports/behaviour'
import type { RegionWidth } from '#shared/reports/types'

interface RegionScoped {
  width: RegionWidth
  region?: { id: string } | null
}

export const TEAMMATE_AXIS = 'teammate'

export function tableSharesTeammateCut(tableAxis: string): boolean {
  return tableAxis === TEAMMATE_AXIS
}

function regionOnScreen<T extends RegionScoped>(
  resp: T | null | undefined,
  headingRegionId: string | null | undefined,
): T | null {
  if (!resp || resp.width !== 'region') return null
  return (resp.region?.id ?? null) === (headingRegionId ?? null) ? resp : null
}

export function cutOnScreen(
  resp: RegionalDriversResp | null | undefined,
  axis: string,
  headingRegionId: string | null | undefined,
): RegionalDriversResp | null {
  if (!resp || resp.axis !== axis) return null
  return regionOnScreen(resp, headingRegionId)
}

export function trendOnScreen(
  trend: RegionalTrendResp | null | undefined,
  headingRegionId: string | null | undefined,
): RegionalTrendResp | null {
  return regionOnScreen(trend, headingRegionId)
}

export function driversForAxis(
  tableAxis: string,
  headingRegionId: string | null | undefined,
  axisResponse: RegionalDriversResp | null | undefined,
  teammateResponse: RegionalDriversResp | null | undefined,
): RegionalDriversResp | null {
  const serving = tableSharesTeammateCut(tableAxis) ? teammateResponse : axisResponse
  return cutOnScreen(serving, tableAxis, headingRegionId)
}

export function teammateCutOnScreen(
  teammateResponse: RegionalDriversResp | null | undefined,
  headingRegionId: string | null | undefined,
): RegionalDriversResp | null {
  return cutOnScreen(teammateResponse, TEAMMATE_AXIS, headingRegionId)
}

export function behaviourOnScreen(
  behaviour: BehaviourReport | null | undefined,
  headingRegionId: string | null | undefined,
): BehaviourReport | null {
  return regionOnScreen(behaviour, headingRegionId)
}
