import { computed, type ComputedRef } from 'vue'
import {
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from '../components/reporting/drill-contract'
import { useReportState } from './useReportState'


interface DrillMetaResp {
  drill?: { teammate: DrillGrants['teammate']; project: DrillGrants['project'] }
  scopes?: string[]
}

// why(rbac): fail closed while in flight or on error: nothing is a door until the server names the doors
export function useDrillGrants(): ComputedRef<DrillGrants> {
  const { data } = useFetch<DrillMetaResp>('/api/v1/reports/meta', {
    key: 'reports-meta',
    retry: false,
  })
  return computed(() => {
    const d = data.value?.drill
    return d ? { teammate: d.teammate, project: d.project } : NO_DRILL_GRANTS
  })
}

export function useHasFinanceScope(): ComputedRef<boolean> {
  const { data } = useFetch<DrillMetaResp>('/api/v1/reports/meta', {
    key: 'reports-meta',
    retry: false,
  })
  return computed(() => Array.isArray(data.value?.scopes) && data.value.scopes.includes('finance'))
}

export function useDrillWindow(): ComputedRef<Omit<DrillFrame, 'src'>> {
  const rs = useReportState()
  const { today } = useServerClock()
  return computed(() => ({
    month: rs.month.value,
    from: rs.from.value,
    to: rs.to.value,
    today: today.value,
  }))
}
