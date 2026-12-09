<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import ScopeCostCentreView from './ScopeCostCentreView.vue'
import { useReportState } from '../../composables/useReportState'
import { resolveBuSplit } from './driver-axes'
import { useDrillGrants, useDrillWindow, useHasFinanceScope } from '../../composables/useDrillContract'
import M365CompanyCard from '../m365/CompanyCard.vue'
import M365UnitLimitLine from '../m365/UnitLimitLine.vue'
import UnitOpening from '../ai-budget/UnitOpening.vue'
import UnitBacking from '../ai-budget/UnitBacking.vue'
import UnitBackingToggle from '../ai-budget/UnitBackingToggle.vue'
import type { CostCentreReport, CostCentreDrill, CostCentreTrend } from './cost-centre/cost-centre-view-types'
import type { MyCostCentresResponse } from '#shared/schemas/cost-centres'
import { ownerWindowLabel } from './window-labels'
import { rollingTrendWindow } from './trend-window'
import { usePagedPeople, type PagedList } from '../../composables/usePagedPeople'
import { OVER_SOFT_CAP_GROUPS, type OverSoftCapGroup, type OverSoftCapRow } from '#shared/reports/types'
import type { CostCentreDriverList } from './cost-centre-report-types'
import { useLoadingFromStatus } from '../../composables/useBusyAfterMount'

const rs = useReportState()

const drillGrants = useDrillGrants()
const canSeeFinance = useHasFinanceScope()
const drillWindow = useDrillWindow()


function windowParams(): Record<string, string> {
  if (rs.from.value && rs.to.value) return { from: rs.from.value, to: rs.to.value }
  if (rs.month.value) return { month: rs.month.value }
  return {}
}
const gridQuery = computed(windowParams)

const {
  data: report,
  status: reportStatus,
  error,
} = useFetch<CostCentreReport>('/api/v1/reports/cost-centres', {
  query: gridQuery,
  key: 'reports-cost-centres',
  lazy: true,
  server: false,
  retry: false,
})
const pending = useLoadingFromStatus(reportStatus)

// why(rbac): ownership is a relationship, so a non-owner gets an empty 200; error stays separate so a 500 is not read as "owns nothing".
const {
  data: owned,
  status: ownedStatus,
  error: ownedError,
} = useFetch<MyCostCentresResponse>('/api/v1/me/cost-centres', {
  query: gridQuery,
  key: 'reports-cost-centres-owned',
  lazy: true,
  server: false,
  // why(perf): useFetch retries a failed GET once by default, so a timed-out read ran a second time behind the first; the report beside it already never retries.
  retry: false,
})
const ownedPending = useLoadingFromStatus(ownedStatus)

const ownedWindowLabel = computed(() => ownerWindowLabel(owned.value?.window))

// why(rbac): the server picks the landing centre; the browser lacks the ownership grant and visibility clamp.
watch(
  [() => report.value?.scope?.defaultCcId ?? null, () => rs.cc.value],
  ([defaultCcId, cc]) => {
    if (!defaultCcId || cc) return
    rs.patch({ cc: defaultCcId })
  },
  { immediate: true },
)

const drill = ref<CostCentreDrill | null>(null)
const drillPending = ref(Boolean(rs.cc.value))
const drillError = ref<unknown>(null)
let drillSeq = 0
async function loadDrill(): Promise<void> {
  const seq = ++drillSeq
  const cc = rs.cc.value
  if (!cc) {
    drill.value = null
    drillError.value = null
    drillPending.value = false
    return
  }
  drill.value = null
  drillPending.value = true
  drillError.value = null
  try {
    const q: Record<string, string> = { ...windowParams() }
    const res = await $fetch<CostCentreDrill>(`/api/v1/reports/cost-centres/${cc}`, {
      query: q,
      retry: false,
    })
    if (drillSeq !== seq) return
    drill.value = res
  } catch (e) {
    if (drillSeq !== seq) return
    drillError.value = e
    drill.value = null
  } finally {
    if (drillSeq === seq) drillPending.value = false
  }
}
watch([() => rs.cc.value, () => rs.month.value, () => rs.from.value, () => rs.to.value], loadDrill)
onMounted(loadDrill)

const peopleFirst = computed(() => drill.value?.people ?? null)
const pagedPeople = usePagedPeople({
  first: peopleFirst,
  fetchPage: (p) => {
    const cc = drill.value?.cc.id
    if (!cc) return Promise.reject(new Error('no Business Unit open'))
    return $fetch<CostCentreDriverList>(`/api/v1/reports/cost-centres/${cc}/people`, {
      query: { ...windowParams(), ...p },
      retry: false,
    })
  },
})

function pagedOverSoftCapGroup(group: OverSoftCapGroup) {
  return usePagedPeople<PagedList<OverSoftCapRow>, OverSoftCapRow>({
    first: computed(() => {
      const osc = drill.value?.overSoftCap
      if (!osc) return null
      return { rows: osc.over.filter((r) => r.group === group), people: osc.groups?.[group] }
    }),
    fetchPage: (p) => {
      const cc = drill.value?.cc.id
      if (!cc) return Promise.reject(new Error('no Business Unit open'))
      return $fetch<PagedList<OverSoftCapRow>>(`/api/v1/reports/cost-centres/${cc}/over-soft-cap`, {
        query: { ...windowParams(), group, ...p },
        retry: false,
      })
    },
    keyOf: (r) => r.teammateId,
  })
}
const pagedOverSoftCap = Object.fromEntries(
  OVER_SOFT_CAP_GROUPS.map((g) => [g, pagedOverSoftCapGroup(g)]),
) as Record<OverSoftCapGroup, ReturnType<typeof pagedOverSoftCapGroup>>

const { clock } = useServerClock()
const ROLLING_DAYS = 60
const trend = ref<CostCentreTrend | null>(null)
const trendPending = ref(Boolean(rs.cc.value))
const trendError = ref<unknown>(null)
let trendSeq = 0
const trendWindow = computed(() =>
  clock.value ? rollingTrendWindow(clock.value, ROLLING_DAYS) : null,
)
const trendWindowLabel = computed(() => {
  const w = trendWindow.value ?? trend.value?.window
  return w ? `${w.from} \u2192 ${w.to}` : ''
})
async function loadTrend(): Promise<void> {
  const cc = rs.cc.value
  const band = trendWindow.value
  const seq = ++trendSeq
  if (!cc || !band) {
    trend.value = null
    trendError.value = null
    trendPending.value = false
    return
  }
  trend.value = null
  trendPending.value = true
  trendError.value = null
  try {
    const res = await $fetch<CostCentreTrend>(`/api/v1/reports/cost-centres/${cc}/trend`, {
      query: { from: band.from, to: band.to },
      retry: false,
    })
    if (trendSeq !== seq) return
    trend.value = res
  } catch (e) {
    if (trendSeq !== seq) return
    trendError.value = e
    trend.value = null
  } finally {
    if (trendSeq === seq) trendPending.value = false
  }
}
watch([() => rs.cc.value, trendWindow], loadTrend)
onMounted(loadTrend)

// why(rbac): the who-stands-behind view is offered when the server lists two or more units; a 404 inside it (Budget switch off) hides it.
const unitCount = computed(() => (report.value?.scope as { options?: unknown[] } | undefined)?.options?.length ?? 0)
const showBacking = ref(false)
const { data: caps } = useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', { key: 'me-capabilities', lazy: true, server: false, default: () => null })
function openUnit(id: string): void {
  showBacking.value = false
  rs.patch({ cc: id })
}

const exportParams = computed(() => ({ scope: 'cost-centre', report: 'cards', ...windowParams() }))
const windowSlug = computed(() =>
  rs.from.value && rs.to.value ? `${rs.from.value}_${rs.to.value}` : (rs.month.value ?? 'current'),
)
const exportFilename = computed(() => `tokenscope-business-units-${windowSlug.value}.csv`)

const buSplit = computed(() => resolveBuSplit(rs.axis.value))
function drillExport(axis: string) {
  const p: Record<string, string> = { scope: 'cost-centre', report: 'drivers', axis, ...windowParams() }
  if (rs.cc.value) p.cc = rs.cc.value
  return p
}
const budgetsExportParams = computed(() => drillExport('project'))
const peopleExportParams = computed(() => drillExport('teammate'))
const budgetsExportFilename = computed(
  () => `tokenscope-business-unit-drivers-project-${windowSlug.value}.csv`,
)
const splitExportParams = computed(() => drillExport(buSplit.value))
const splitExportFilename = computed(
  () => `tokenscope-business-unit-drivers-${buSplit.value}-${windowSlug.value}.csv`,
)
const peopleExportFilename = computed(
  () => `tokenscope-business-unit-drivers-teammate-${windowSlug.value}.csv`,
)

const overSoftCapExportParams = computed(() => {
  const p: Record<string, string> = { scope: 'cost-centre', report: 'over-soft-cap', ...windowParams() }
  if (rs.cc.value) p.cc = rs.cc.value
  return p
})
const overSoftCapExportFilename = computed(
  () => `tokenscope-business-unit-over-base-allowance-${windowSlug.value}.csv`,
)
</script>

<template>
  <div>
  <AlertsAlertList menu="business-units" hide-when-empty />
  <UnitBackingToggle :features="caps?.features" :unit-count="unitCount" :open="showBacking" @toggle="showBacking = !showBacking" />
  <UnitBacking v-if="showBacking && caps?.features?.includes('ai-budget')" @open="openUnit" />
  <UnitOpening v-else-if="rs.cc.value" :key="rs.cc.value" :unit-id="rs.cc.value" />
  <M365UnitLimitLine v-if="rs.cc.value && drill?.cc?.id" :key="drill.cc.id" :unit-id="drill.cc.id" />
  <ScopeCostCentreView
    :report="report ?? null"
    :owned="owned?.cost_centres ?? null"
    :owned-window-label="ownedWindowLabel"
    :owned-pending="ownedPending"
    :owned-freshness="owned?.totals_freshness ?? null"
    :owned-error="ownedError"
    :drill="drill"
    :is-drill="Boolean(rs.cc.value)"
    :pending="pending"
    :error="error"
    :drill-pending="drillPending"
    :drill-error="drillError"
    :trend="trend"
    :trend-pending="trendPending"
    :trend-error="trendError"
    :trend-window-label="trendWindowLabel"
    :lane="rs.lane.value"
    :export-params="exportParams"
    :export-filename="exportFilename"
    :over-soft-cap-export-params="overSoftCapExportParams"
    :over-soft-cap-export-filename="overSoftCapExportFilename"
    :budgets-export-params="budgetsExportParams"
    :budgets-export-filename="budgetsExportFilename"
    :people-export-params="peopleExportParams"
    :people-export-filename="peopleExportFilename"
    :split-axis="buSplit"
    :split-export-params="splitExportParams"
    :split-export-filename="splitExportFilename"
    :drill-grants="drillGrants"
    :drill-window="drillWindow"
    :paged-people="pagedPeople"
    :paged-over-soft-cap="pagedOverSoftCap"
    @drill="rs.patch({ cc: $event })"
    @update:split="rs.patch({ axis: $event })"
  >
    <template #chargeback-aside>
      <M365CompanyCard units :can-see-finance="canSeeFinance" />
    </template>
  </ScopeCostCentreView>
  </div>
</template>
