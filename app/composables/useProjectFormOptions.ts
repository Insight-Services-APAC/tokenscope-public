import { computed } from 'vue'
import { shiftUtcDay, utcMonthEnd } from '#shared/reports/clock'

export interface PickerUnit {
  id: string
  display_name: string
  path: string
  region_id: string
  region_code: string
  region_name: string
}

export interface PickerRegion {
  id: string
  code: string
  name: string
}

export function defaultBudgetPeriod(today: string): { from: string; to: string } {
  return { from: `${today.slice(0, 8)}01`, to: shiftUtcDay(utcMonthEnd(today), 1) }
}

export function utcMidnight(day: string): string {
  return `${day}T00:00:00Z`
}

export interface ProjectCapabilities {
  can_create_projects: boolean
  pm_own_region_only: boolean
  region_id: string
}

export function useProjectCapabilities() {
  const { data } = useFetch<ProjectCapabilities | null>('/api/v1/me/capabilities', {
    key: 'me-capabilities',
    default: () => null,
  })
  return { capabilities: data }
}

export function useBusinessUnits() {
  const { data, error, pending } = useFetch<{ units: PickerUnit[]; my_unit_id: string | null }>(
    '/api/v1/pickers/business-units',
    { key: 'picker-business-units', default: () => ({ units: [], my_unit_id: null }) },
  )
  const units = computed(() => data.value?.units ?? [])
  const regions = computed<PickerRegion[]>(() => {
    const seen = new Map<string, PickerRegion>()
    for (const u of units.value) {
      if (!seen.has(u.region_id)) seen.set(u.region_id, { id: u.region_id, code: u.region_code, name: u.region_name })
    }
    return [...seen.values()]
  })
  const myUnitId = computed(() => data.value?.my_unit_id ?? null)
  return { units, regions, myUnitId, error, pending }
}
