export const PLACEMENT_FILTERS = ['all', 'unplaced', 'placed'] as const

export type PlacementFilter = (typeof PLACEMENT_FILTERS)[number]

export function isPlacementFilter(v: unknown): v is PlacementFilter {
  return typeof v === 'string' && (PLACEMENT_FILTERS as readonly string[]).includes(v)
}
