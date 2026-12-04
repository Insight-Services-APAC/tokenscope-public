<script setup lang="ts">
import { usePagedPeople } from '../../composables/usePagedPeople'
import { computed } from 'vue'
import ScopeAcrossRegionsView from './ScopeAcrossRegionsView.vue'
import { monthLabel } from './window-labels'
import { useReportState } from '../../composables/useReportState'
import { resolveDriversAxis } from './driver-axes'
import { rollingTrendWindow } from './trend-window'
import { useDrillGrants, useDrillWindow } from '../../composables/useDrillContract'
import type { AcrossReport, AcrossDriversResp } from './across/across-view-types'
import { ALL_REGIONS, type AcrossTrend, type ActiveTrend } from '#shared/reports/types'
import type { BehaviourReport } from '#shared/reports/behaviour'
import { useLoadingFromStatus } from '../../composables/useBusyAfterMount'

const rs = useReportState()

const drillGrants = useDrillGrants()
const drillWindow = useDrillWindow()

const axis = computed(() => resolveDriversAxis(rs.axis.value))

const windowQuery = computed<Record<string, string>>(() => {
  const q: Record<string, string> = { region: ALL_REGIONS }
  if (rs.from.value && rs.to.value) {
    q.from = rs.from.value
    q.to = rs.to.value
  } else if (rs.month.value) {
    q.month = rs.month.value
  }
  return q
})

const ROLLING_DAYS = 60
const { clock } = useServerClock()
const trendWindowQuery = computed<Record<string, string>>(() => {
  if (rs.from.value && rs.to.value)
    return { region: ALL_REGIONS, from: rs.from.value, to: rs.to.value }
  if (!clock.value) return { region: ALL_REGIONS } as Record<string, string>
  const band = rollingTrendWindow(clock.value, ROLLING_DAYS)
  return { region: ALL_REGIONS, from: band.from, to: band.to }
})
const trendWindowLabel = computed(() =>
  rs.from.value && rs.to.value
    ? `${rs.from.value} → ${rs.to.value}`
    : `Last ${ROLLING_DAYS} days`,
)

const driversPeriodLabel = computed(() =>
  rs.from.value && rs.to.value
    ? 'Selected range'
    : rs.month.value
      ? monthLabel(rs.month.value)
      : 'This month',
)

const driversQuery = computed<Record<string, string>>(() => ({
  ...windowQuery.value,
  axis: axis.value,
  lane: rs.lane.value,
}))
const modelDriversQuery = computed<Record<string, string>>(() => ({
  ...windowQuery.value,
  axis: 'model',
  lane: rs.lane.value,
}))

const {
  data: report,
  status: reportStatus,
  error,
} = useFetch<AcrossReport>('/api/v1/reports/region', {
  query: windowQuery,
  key: 'reports-across-regions',
  lazy: true,
  server: false,
  retry: false,
})
const pending = useLoadingFromStatus(reportStatus)

const { data: trend } = useFetch<AcrossTrend>('/api/v1/reports/region/trend', {
  query: trendWindowQuery,
  key: 'reports-across-regions-trend',
  lazy: true,
  server: false,
  retry: false,
})

const { data: activeTrend } = useFetch<ActiveTrend>(
  '/api/v1/reports/region/active-trend',
  { query: trendWindowQuery, key: 'reports-across-regions-active-trend', lazy: true, server: false, retry: false },
)

const { data: drivers } = useFetch<AcrossDriversResp>('/api/v1/reports/region/drivers', {
  query: driversQuery,
  key: 'reports-across-regions-drivers',
  lazy: true,
  server: false,
  retry: false,
})

const teammateFirst = computed(() => (drivers.value?.axis === 'teammate' ? drivers.value : null))
const people = usePagedPeople<AcrossDriversResp>({
  first: teammateFirst,
  fetchPage: (p) =>
    $fetch<AcrossDriversResp>('/api/v1/reports/region/drivers', { query: { ...driversQuery.value, ...p }, retry: false }),
})
const driversShown = computed(() => {
  const d = drivers.value ?? null
  if (!d || d.axis !== 'teammate') return d
  const meta = people.meta.value
  return { ...d, rows: people.rows.value, people: meta ?? undefined, headlineUsd: meta?.totalUsd ?? d.headlineUsd }
})

const { data: behaviour } = useFetch<BehaviourReport>(
  '/api/v1/reports/region/behaviour',
  { query: trendWindowQuery, key: 'reports-across-regions-behaviour', lazy: true, server: false, retry: false },
)

const { data: modelDrivers } = useFetch<AcrossDriversResp>(
  '/api/v1/reports/region/drivers',
  { query: modelDriversQuery, key: 'reports-across-regions-model-drivers', lazy: true, server: false, retry: false },
)

const exportParams = computed(() => ({
  scope: 'region',
  report: 'drivers',
  axis: axis.value,
  lane: rs.lane.value,
  ...windowQuery.value,
}))
const windowSlug = computed(() =>
  rs.from.value && rs.to.value ? `${rs.from.value}_${rs.to.value}` : (rs.month.value ?? 'current'),
)
const exportFilename = computed(
  () => `tokenscope-across-regions-drivers-${axis.value}-${windowSlug.value}.csv`,
)

function onSelectRegion(regionId: string | null) {
  if (!regionId) return
  rs.patch({ region: regionId })
}

function onRegionChange(regionId: string) {
  rs.patch({ region: regionId || null })
}
</script>

<template>
  <ScopeAcrossRegionsView
    :report="report ?? null"
    :trend="trend ?? null"
    :active-trend="activeTrend ?? null"
    :behaviour="behaviour ?? null"
    :drivers="driversShown"
    :model-drivers="modelDrivers ?? null"
    :pending="pending"
    :error="error"
    :drivers-axis="axis"
    :lane="rs.lane.value"
    :trend-window-label="trendWindowLabel"
    :drivers-period-label="driversPeriodLabel"
    :export-params="exportParams"
    :export-filename="exportFilename"
    :drill-grants="drillGrants"
    :drill-window="drillWindow"
    :drivers-people-search="people.search.value"
    :drivers-loading-more="people.loadingMore.value"
    :drivers-people-error="!!people.error.value"
    :drivers-people-stale="people.searchPending.value"
    :drivers-people-reloaded="people.reloaded.value"
    @update:drivers-people-search="people.search.value = $event"
    @drivers-more="people.loadMore()"
    @drivers-retry="people.retry()"
    @update:drivers-axis="rs.patch({ axis: $event })"
    @update:region="onRegionChange"
    @select-region="onSelectRegion"
  />
</template>
