import { ALL_REGIONS } from '#shared/reports/types'
import type { RegionOption } from '../ui/RegionSelector.vue'

export const ALL_REGIONS_LABEL = 'All regions'

export interface RegionSelectorGrantFields {
  regionOptions: RegionOption[]
  allRegionsAvailable: boolean
}

function optionsOf(g: RegionSelectorGrantFields): RegionOption[] {
  return Array.isArray(g?.regionOptions) ? g.regionOptions : []
}

export function regionSelectorOptions(g: RegionSelectorGrantFields): RegionOption[] {
  const all: RegionOption = { id: ALL_REGIONS, code: ALL_REGIONS, displayName: ALL_REGIONS_LABEL }
  return g?.allRegionsAvailable ? [all, ...optionsOf(g)] : optionsOf(g)
}

export function regionSelectorVisible(g: RegionSelectorGrantFields): boolean {
  return regionSelectorOptions(g).length > 1
}
