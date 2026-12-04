<script setup lang="ts">
import M365CompanyCard from '../m365/CompanyCard.vue'
import { computed, onMounted, ref, watch } from 'vue'
import ScopeRegionalView from './ScopeRegionalView.vue'
import { useReportState } from '../../composables/useReportState'
import { resolveDriversAxis } from './driver-axes'
import { rollingTrendWindow } from './trend-window'
import { useDrillGrants, useDrillWindow, useHasFinanceScope } from '../../composables/useDrillContract'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { usePagedPeople } from '../../composables/usePagedPeople'
import {
  behaviourOnScreen,
  cutOnScreen,
  driversForAxis,
  teammateCutOnScreen,
  tableSharesTeammateCut,
  trendOnScreen,
} from './regional/teammate-cut'
import type { RegionalReport, RegionalDriversResp, RegionalTrendResp } from './regional/regional-view-types'
import type { ActiveTrend } from '#shared/reports/types'
import type { BehaviourReport } from '#shared/reports/behaviour'
import { useLoadingFromStatus } from '../../composables/useBusyAfterMount'

const rs = useReportState()

const drillGrants = useDrillGrants()
const drillWindow = useDrillWindow()
// why(rbac): /admin bounces non-admins, so the org-homing fix link is shown to admins only.
const { isAdmin: canFixHoming, isOrgWide, regionId: sessionRegionId } = useAdminAccess()
const canSeeFinance = useHasFinanceScope()

const axis = computed(() => resolveDriversAxis(rs.axis.value, { inPractice: Boolean(rs.ou.value) }))

const scopeQuery = computed<Record<string, string>>(() => {
  const q: Record<string, string> = {}
  if (rs.from.value && rs.to.value) {
    q.from = rs.from.value
    q.to = rs.to.value
  } else if (rs.month.value) {
    q.month = rs.month.value
  }
  if (rs.region.value) q.region = rs.region.value
  if (rs.ou.value) q.ou = rs.ou.value
  return q
})
const driversQuery = computed(() => ({
  ...scopeQuery.value,
  axis: axis.value,
  lane: rs.lane.value,
}))
const modelQuery = computed(() => ({ ...scopeQuery.value, axis: 'model', lane: rs.lane.value }))
const teammateQuery = computed(() => ({
  ...scopeQuery.value,
  axis: 'teammate',
  lane: rs.lane.value,
}))

const ROLLING_DAYS = 60
const { clock } = useServerClock()
const trendScopeQuery = computed<Record<string, string>>(() => {
  const band = rs.from.value && rs.to.value
    ? { from: rs.from.value, to: rs.to.value }
    : clock.value
      ? rollingTrendWindow(clock.value, ROLLING_DAYS)
      : null
  const q: Record<string, string> = band ? { from: band.from, to: band.to } : {}
  if (rs.region.value) q.region = rs.region.value
  if (rs.ou.value) q.ou = rs.ou.value
  return q
})
const trendWindowLabel = computed(() =>
  rs.from.value && rs.to.value ? `${rs.from.value} → ${rs.to.value}` : `Last ${ROLLING_DAYS} days`,
)

const {
  data: report,
  status: reportStatus,
  error,
} = useFetch<RegionalReport>('/api/v1/reports/region', {
  query: scopeQuery,
  key: 'reports-regional',
  lazy: true,
  server: false,
  retry: false,
})
const pending = useLoadingFromStatus(reportStatus)
// why(perf): driven by hand so it can skip the teammate axis, whose URL teammateDrivers already has in flight (Nuxt dedupes per key, not per URL).
const {
  data: axisDrivers,
  error: driversError,
  pending: driversPending,
  execute: fetchAxisDrivers,
} = useFetch<RegionalDriversResp>('/api/v1/reports/region/drivers', {
  query: driversQuery,
  key: 'reports-regional-drivers',
  lazy: true,
  server: false,
  retry: false,
  immediate: false,
  watch: false,
})
onMounted(() => {
  watch(
    driversQuery,
    () => {
      if (!tableSharesTeammateCut(axis.value)) void fetchAxisDrivers()
    },
    { immediate: true },
  )
})
const { data: modelDrivers, error: modelError, pending: modelPending } = useFetch<RegionalDriversResp>('/api/v1/reports/region/drivers', {
  query: modelQuery,
  key: 'reports-regional-drivers-model',
  lazy: true,
  server: false,
  retry: false,
})
const { data: teammateDrivers, error: teammateError, pending: teammatePending } = useFetch<RegionalDriversResp>('/api/v1/reports/region/drivers', {
  query: teammateQuery,
  key: 'reports-regional-drivers-teammate',
  lazy: true,
  server: false,
  retry: false,
})
const { data: trend, error: trendError, pending: trendPending } = useFetch<RegionalTrendResp>('/api/v1/reports/region/trend', {
  query: trendScopeQuery,
  key: 'reports-regional-trend',
  lazy: true,
  server: false,
  retry: false,
})
const { data: activeTrend, error: activeError, pending: activePending } = useFetch<ActiveTrend>('/api/v1/reports/region/active-trend', {
  query: trendScopeQuery,
  key: 'reports-regional-active-trend',
  lazy: true,
  server: false,
  retry: false,
})
const {
  data: behaviour,
  error: behaviourError,
  pending: behaviourPending,
} = useFetch<BehaviourReport>('/api/v1/reports/region/behaviour', {
  query: trendScopeQuery,
  key: 'reports-regional-behaviour',
  lazy: true,
  server: false,
  retry: false,
})

const headingRegionId = computed(() => report.value?.region?.id ?? null)

// why(rbac): the placement link needs an admin who can open THAT region's admin page; everyone else gets plain words, never a bounce.
const placementHref = computed<string | null>(() => {
  const rid = headingRegionId.value
  if (!rid || !canFixHoming.value) return null
  if (!isOrgWide.value && sessionRegionId.value !== rid) return null
  return `/admin/regions/${rid}?tab=teammates&placement=unplaced`
})
const teammateCut = computed(() => teammateCutOnScreen(teammateDrivers.value, headingRegionId.value))
const people = usePagedPeople<RegionalDriversResp>({
  first: teammateCut,
  fetchPage: (p) =>
    $fetch<RegionalDriversResp>('/api/v1/reports/region/drivers', { query: { ...teammateQuery.value, ...p }, retry: false }),
})
const drivers = computed(() => {
  const cut = driversForAxis(axis.value, headingRegionId.value, axisDrivers.value, teammateDrivers.value)
  if (!cut || !tableSharesTeammateCut(axis.value)) return cut
  const meta = people.meta.value
  return { ...cut, rows: people.rows.value, people: meta ?? undefined, headlineUsd: meta?.totalUsd ?? cut.headlineUsd }
})
const modelCut = computed(() => cutOnScreen(modelDrivers.value, 'model', headingRegionId.value))
const trendCut = computed(() => trendOnScreen(trend.value, headingRegionId.value))
const behaviourCut = computed(() => behaviourOnScreen(behaviour.value, headingRegionId.value))
const tablePending = computed(() =>
  tableSharesTeammateCut(axis.value) ? teammatePending.value : driversPending.value,
)
const tableError = computed(() =>
  tableSharesTeammateCut(axis.value) ? teammateError.value : driversError.value,
)

const anyPending = computed(
  () =>
    pending.value ||
    tablePending.value ||
    modelPending.value ||
    teammatePending.value ||
    trendPending.value ||
    activePending.value ||
    behaviourPending.value,
)
const hasSettledOnce = ref(false)
watch(anyPending, (busy) => {
  if (!busy && report.value) hasSettledOnce.value = true
})

const anyError = computed(
  () =>
    error.value ??
    tableError.value ??
    modelError.value ??
    teammateError.value ??
    trendError.value ??
    activeError.value ??
    behaviourError.value ??
    undefined,
)

const refetching = computed(
  () => anyPending.value && Boolean(report.value) && hasSettledOnce.value && !anyError.value,
)

const concentration = computed(() => {
  const c = teammateCut.value?.concentration
  return c && c.totalUsd > 0 ? c : null
})


const exportParams = computed(() => ({
  scope: 'region',
  report: 'drivers',
  axis: axis.value,
  lane: rs.lane.value,
  ...scopeQuery.value,
}))
const windowSlug = computed(() =>
  rs.from.value && rs.to.value ? `${rs.from.value}_${rs.to.value}` : (rs.month.value ?? 'current'),
)
const exportFilename = computed(
  () => `tokenscope-regional-drivers-${axis.value}-${windowSlug.value}.csv`,
)

// why(rbac): a drill opened without a region (an old practice link) clears back to the unit's own region, which the server already confirmed, not to the reader's all-regions landing.
function onClearDrill() {
  rs.patch({ ou: null, region: rs.region.value ?? headingRegionId.value })
}

function onRegion(regionId: string) {
  rs.patch({ region: regionId || null, ou: null })
}
</script>

<template>
  <ScopeRegionalView
    :report="report ?? null"
    :drivers="drivers"
    :model-drivers="modelCut"
    :concentration="concentration"
    :trend="trendCut"
    :active-trend="activeTrend ?? null"
    :behaviour="behaviourCut"
    :lane="rs.lane.value"
    :trend-window-label="trendWindowLabel"
    :pending="pending"
    :refetching="refetching"
    :error="anyError"
    :drivers-axis="axis"
    :export-params="exportParams"
    :export-filename="exportFilename"
    :drill-grants="drillGrants"
    :drill-window="drillWindow"
    :can-fix-homing="canFixHoming"
    :can-see-finance="canSeeFinance"
    :placement-href="placementHref"
    :drivers-people-search="people.search.value"
    :drivers-loading-more="people.loadingMore.value"
    :drivers-people-error="!!people.error.value"
    :drivers-people-stale="people.searchPending.value"
    :drivers-people-reloaded="people.reloaded.value"
    @update:drivers-people-search="people.search.value = $event"
    @drivers-more="people.loadMore()"
    @drivers-retry="people.retry()"
    @update:region="onRegion"
    @update:drivers-axis="rs.patch({ axis: $event })"
    @drill="rs.patch({ ou: $event })"
    @clear-drill="onClearDrill"
  >
    <template #chargeback-aside>
      <M365CompanyCard :can-see-finance="canSeeFinance" />
    </template>
  </ScopeRegionalView>
</template>
