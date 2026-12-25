<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import DriversTable from './DriversTable.vue'
import { gapNote, partialText } from './charge-text'
import { usePagedPeople } from '../../composables/usePagedPeople'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { useReportingLineStamp } from '../../composables/useReportingLineStamp'
import { fmtInstant, fmtTimeAgo } from '../../composables/useFormat'
import { placementClocksWords } from '#shared/placement/precedence'
import { useViewerZone } from '../../composables/useViewerZone'
import { earlyFetchOption } from '../../utils/early-fetch'
import type { DriverRow } from '#shared/reports/types'
import type { DrillTarget } from './drill-contract'
import {
  REPORTING_LINE_AXES,
  REPORTING_LINE_AXIS_LABELS,
  REPORTING_LINE_BASIS,
  REPORTING_LINE_BASIS_NOTE,
  type ReportingLineAxis,
  type ReportingLineReport,
} from '#shared/reports/reporting-line'

const props = withDefaults(
  defineProps<{
    endpoint: string
    params: Record<string, string | number | boolean | null | undefined>
    windowLabel?: string
    wrapped?: boolean
    title?: string
    testid?: string
    usageOnly?: boolean
  }>(),
  { windowLabel: 'Spend', wrapped: false, title: 'By reporting line', testid: 'reporting-line', usageOnly: false },
)

const { isPlatform } = useAdminAccess()
const { timeZone: viewerZone } = useViewerZone()

const axis = ref<ReportingLineAxis>('manager')
const parent = ref<string | null>(null)
const stamp = useReportingLineStamp()

// why(perf): a parent passes params as a fresh object each render, so the query is rebuilt from a string that only changes with its values; a watch on the object refetched the groups every time the page redrew.
const queryText = computed(() => {
  const q: Record<string, string> = {}
  for (const [k, v] of Object.entries(props.params)) if (v != null && v !== '') q[k] = String(v)
  q.axis = axis.value
  if (parent.value) q.parent = parent.value
  if (stamp.value) q._v = stamp.value
  return JSON.stringify(q)
})
const query = computed(() => JSON.parse(queryText.value) as Record<string, string>)

interface Wrapped {
  hasReports: boolean
  report?: ReportingLineReport
}
const {
  data: raw,
  error: fetchError,
  refresh,
  status,
} = useLazyFetch<ReportingLineReport | Wrapped | null>(() => props.endpoint, {
  query,
  server: false,
  default: () => null,
  watch: [query],
  $fetch: earlyFetchOption,
})

const hidden = computed(() => props.wrapped && raw.value != null && !(raw.value as Wrapped).hasReports)
// why(invariant): only the wrapped answer says whether the reader has a team; the page lays itself out on it.
const emit = defineEmits<{ team: [hasReports: boolean] }>()
watch(raw, (v) => v && props.wrapped && emit('team', (v as Wrapped).hasReports), { immediate: true })
// why(invariant): the table adds plain numbers, so a group with no price adds nothing and says Unknown in words.
type TableReport = Omit<ReportingLineReport, 'rows'> & { rows: DriverRow[] }
const forTable = (r: ReportingLineReport): TableReport => ({
  ...r,
  rows: r.rows.map((x) => {
    const { text } = partialText(x.usd, x.chargeIncomplete)
    return { ...x, usd: x.usd ?? 0, ...(text ? { usdText: text } : {}) }
  }),
})

const report = computed<TableReport | null>(() => {
  const v = raw.value
  if (!v) return null
  const r = props.wrapped ? (v as Wrapped).report : (v as ReportingLineReport)
  return r ? forTable(r) : null
})

// why(invariant): from the rows as well, because a group can lack a price though the total does not.
const partialNote = computed(() => {
  const v = raw.value
  const r = props.wrapped ? (v as Wrapped | null)?.report : (v as ReportingLineReport | null)
  return gapNote([r?.chargeIncomplete, ...(r?.rows ?? []).map((x) => x.chargeIncomplete)])
})

const paged = usePagedPeople<{ rows: DriverRow[]; people?: ReportingLineReport['people'] }>({
  first: report,
  fetchPage: async (p) =>
    await $fetch<ReportingLineReport | Wrapped>(props.endpoint, { query: { ...query.value, ...p } }).then(
      (r) => forTable(props.wrapped ? ((r as Wrapped).report as ReportingLineReport) : (r as ReportingLineReport)),
    ),
  scopeKey: () => JSON.stringify(query.value),
})

function setAxis(a: ReportingLineAxis) {
  if (a === axis.value) return
  axis.value = a
  parent.value = null
}
function drillInto(row: DriverRow) {
  parent.value = row.key
}
function drillable(row: DriverRow): DrillTarget | null {
  return axis.value === 'manager' && row.dims?.has_reports === 'true' ? { kind: 'action' } : null
}
function goTo(oid: string | null) {
  parent.value = oid
}

const trail = computed(() => report.value?.trail ?? [])
const showRows = computed(() => paged.rows.value)
const meta = computed(() => paged.meta.value)
const loading = computed(() => (status.value === 'pending' || status.value === 'idle') && !report.value && fetchError.value == null)
const noDataYet = computed(() => report.value?.billedLane?.availability === 'no-data-yet')
const directoryEmpty = computed(() => !!report.value && !report.value.directory.read)
const groupNoun = { one: 'group', many: 'groups' }
const labelColumn = computed(() =>
  axis.value === 'manager'
    ? parent.value
      ? 'Direct report (with their reports)'
      : 'Person at the top of a chain'
    : 'Job function',
)
const builtAt = computed(() => {
  const iso = report.value?.directory.builtAt
  return iso ? fmtInstant(iso, viewerZone.value) : null
})

const checkWords = computed(() => {
  const c = report.value?.directory.check
  return c ? placementClocksWords(c, fmtTimeAgo) : null
})
</script>

<template>
  <UiCard v-if="!hidden && usageOnly && (raw != null || fetchError)" :data-testid="testid">
    <div class="text-sm font-semibold text-carbon-1">{{ title }}</div>
    <UiFetchErrorBanner v-if="fetchError" :error="fetchError" label="spend by reporting line" @retry="refresh" />
    <p v-else class="mt-1 text-xs text-carbon-2" :data-testid="`${testid}-usage-only`">
      Your team’s spend by reporting line is shown in the Usage lens. Switch the lens to Usage to see it.
    </p>
  </UiCard>
  <UiCard v-else-if="!hidden && !usageOnly" :data-testid="testid">
    <div class="flex flex-wrap items-baseline justify-between gap-2 mb-1">
      <div class="text-sm font-semibold text-carbon-1">
        {{ title }}
        <div class="text-[11px] font-normal text-carbon-3" :data-testid="`${testid}-basis`">{{ REPORTING_LINE_BASIS }}</div>
      </div>
      <div class="flex gap-1" role="tablist" aria-label="Group spend by">
        <button
          v-for="a in REPORTING_LINE_AXES"
          :key="a"
          type="button"
          role="tab"
          :aria-selected="axis === a"
          :data-testid="`${testid}-axis-${a}`"
          class="px-3 py-1 text-[12px] rounded-md border"
          :class="axis === a ? 'bg-brand-harmony text-white border-brand-harmony' : 'border-calm-2 text-carbon-2 hover:bg-calm-1'"
          @click="setAxis(a)"
        >
          {{ REPORTING_LINE_AXIS_LABELS[a] }}
        </button>
      </div>
    </div>
    <p class="text-[11px] text-carbon-3 mb-3" :data-testid="`${testid}-basis-note`">{{ REPORTING_LINE_BASIS_NOTE }}</p>

    <UiFetchErrorBanner v-if="fetchError" :error="fetchError" label="spend by reporting line" @retry="refresh" />
    <p v-else-if="loading" class="text-xs text-carbon-3 italic py-6 text-center" :data-testid="`${testid}-loading`">
      Loading spend by reporting line…
    </p>
    <template v-else-if="report">
      <p
        v-if="directoryEmpty"
        class="text-xs text-carbon-2 bg-calm-1 rounded-md p-3 mb-3"
        :data-testid="`${testid}-no-directory`"
      >
        No reporting lines have been built from the directory yet, so nobody has a manager or job function. Spend
        that belongs to a person is listed without a chain, and charges that belong to no person stay under “Not tied to a
        person”, until the next directory refresh.
      </p>

      <p
        v-if="noDataYet"
        class="text-xs text-carbon-2 bg-calm-1 rounded-md p-3"
        :data-testid="`${testid}-no-data-yet`"
      >
        No billed data for this period yet. The provider figures have not been derived, which is not the same as no spend.
      </p>
      <template v-else>
      <nav
        v-if="axis === 'manager'"
        class="flex flex-wrap items-center gap-1 text-[12px] mb-2"
        aria-label="Manager chain"
        :data-testid="`${testid}-trail`"
      >
        <button
          v-if="parent || trail.length"
          type="button"
          class="text-brand-harmony hover:underline"
          :data-testid="`${testid}-trail-top`"
          @click="goTo(null)"
        >
          All managers
        </button>
        <span v-else class="text-carbon-2">All managers</span>
        <template v-for="(p, i) in trail" :key="p.oid">
          <span class="text-carbon-3" aria-hidden="true">/</span>
          <button
            v-if="i < trail.length - 1"
            type="button"
            class="text-brand-harmony hover:underline"
            :data-testid="`${testid}-trail-item`"
            @click="goTo(p.oid)"
          >
            {{ p.label }}
          </button>
          <span v-else class="font-semibold text-carbon-1" aria-current="page">{{ p.label }}</span>
        </template>
      </nav>

      <DriversTable
        :rows="showRows"
        :headline-usd="report.headlineUsd ?? 0"
        :headline-text="partialText(report.headlineUsd, report.chargeIncomplete).text"
        :sumback-label="`the ${windowLabel.toLowerCase()} total`"
        denominator-label="the report total"
        share-in-head
        :label-column-label="labelColumn"
        :value-column-label="windowLabel"
        :billed-lane="report.billedLane"
        :chargeback-coverage="report.chargebackCoverage"
        :drillable="drillable"
        :people="meta"
        :people-search="paged.search.value"
        :loading-more="paged.loadingMore.value"
        :people-error="!!paged.error.value"
        :people-stale="paged.searchPending.value"
        :people-reloaded="paged.reloaded.value"
        :noun-one="groupNoun.one"
        :noun-many="groupNoun.many"
        @update:people-search="paged.setSearch"
        @more="paged.loadMore()"
        @retry="paged.retry()"
        @drill="drillInto"
      />
      <p v-if="partialNote" class="mt-2 text-[12px] text-carbon-2" :data-testid="`${testid}-partly-priced`">{{ partialNote }}</p>
      <p
        v-if="!showRows.length"
        class="text-xs text-carbon-3 italic py-4 text-center"
        :data-testid="`${testid}-empty`"
      >
        No spend in this range.
      </p>
      </template>
      <p v-if="builtAt" class="mt-2 text-[11px] text-carbon-3" :data-testid="`${testid}-built`">
        Reporting lines as of the directory read on {{ builtAt }}.
      </p>
      <p v-if="checkWords" class="mt-1 text-[11px] text-carbon-3" :data-testid="`${testid}-check`">{{ checkWords }}</p>

      <p v-if="axis === 'job-function'" class="mt-1 text-[11px] text-carbon-3" :data-testid="`${testid}-field`">
        Job function comes from the directory’s {{ report.jobFunctionFieldLabel.toLowerCase() }}.
        <NuxtLink
          v-if="isPlatform"
          to="/admin/policies/directory-exclusions"
          class="text-brand-harmony hover:underline"
          :data-testid="`${testid}-field-link`"
        >Change in Settings.</NuxtLink>
      </p>
    </template>
  </UiCard>
</template>
