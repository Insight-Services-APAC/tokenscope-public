import {
  PLACEMENT_APPLY_MAX,
  type PlacementApplyItem,
  type PlacementApplyResponse,
  type PlacementApplySetRequest,
  type PlacementApplySetResponse,
  type PlacementApplyRow,
} from '#shared/placement/placement-check'
import type { PlacementGroupKey } from '#shared/placement/placement-check-filter'
import { buildPlacementApplyItems } from './placement-check-view'

export async function applyPlacementInBatches(
  items: readonly PlacementApplyItem[],
): Promise<{ done: PlacementApplyResponse; error: unknown }> {
  const done: PlacementApplyResponse = { batchId: '', results: [] }
  try {
    for (let i = 0; i < items.length; i += PLACEMENT_APPLY_MAX) {
      const res = await $fetch<PlacementApplyResponse>('/api/v1/admin/placement-check/apply', {
        method: 'POST',
        body: { items: items.slice(i, i + PLACEMENT_APPLY_MAX) },
      })
      done.batchId ||= res.batchId
      done.results.push(...res.results)
    }
  } catch (e: unknown) {
    return { done, error: e }
  }
  return { done, error: null }
}

const groupKey = (g: PlacementGroupKey): PlacementGroupKey => ({
  verdict: g.verdict,
  from: { regionId: g.from.regionId, orgUnitId: g.from.orgUnitId },
  to: { regionId: g.to.regionId, orgUnitId: g.to.orgUnitId },
})

export async function readApplySet(
  groups: readonly PlacementGroupKey[],
  manualIds: Iterable<string> = [],
): Promise<{ rows: PlacementApplyRow[]; error: unknown }> {
  const body: PlacementApplySetRequest = { groups: groups.map(groupKey), manualIds: [...manualIds] }
  try {
    const res = await $fetch<PlacementApplySetResponse>('/api/v1/admin/placement-check/apply-set', { method: 'POST', body })
    return { rows: res.rows, error: null }
  } catch (e: unknown) {
    return { rows: [], error: e }
  }
}

export async function applyShownRows(rows: readonly PlacementApplyRow[]): Promise<{ done: PlacementApplyResponse; error: unknown }> {
  return applyPlacementInBatches(buildPlacementApplyItems(rows, true))
}
