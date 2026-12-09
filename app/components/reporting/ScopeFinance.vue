<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ScopeFinanceView from './ScopeFinanceView.vue'
import FinancePeriodControl from './FinancePeriodControl.vue'
import SettlingStateChip from './SettlingStateChip.vue'
import CoverageMarker from './CoverageMarker.vue'
import { useReportState } from '../../composables/useReportState'
import { useDrillGrants } from '../../composables/useDrillContract'
import { useAdminAccess } from '../../composables/useAdminAccess'
import type { DrillFrame } from './drill-contract'
import type { FinanceReport, FinanceDrill, AnthropicCharge } from './finance-report-types'
import { usePagedPeople, type PagedList } from '../../composables/usePagedPeople'
import type { DriverRow, SettlingState } from '#shared/reports/types'
import { monthLabel, quarterLabel } from './window-labels'
import { lastCompleteMonth } from './period-presets'
import M365FinancePanel from '../m365/FinancePanel.vue'
import FinanceTrust from './finance/FinanceTrust.vue'
import CostOfPursuit from './finance/CostOfPursuit.vue'



const rs = useReportState()

const { today, financial } = useServerClock()
const financeDefaultMonth = computed(() =>
  today.value ? lastCompleteMonth(today.value) : null,
)

const drillGrants = useDrillGrants()

const isRange = computed(() => Boolean(rs.from.value && rs.to.value))
const effectiveMonth = computed<string | null>(() => rs.month.value ?? financeDefaultMonth.value)

const windowQuery = computed<Record<string, string>>(() => {
  const q: Record<string, string> = {}
  if (isRange.value) {
    q.from = rs.from.value as string
    q.to = rs.to.value as string
  } else if (effectiveMonth.value) {
    q.month = effectiveMonth.value
  }
  return q
})

// why(rbac): /admin bounces non-admins, so the org-homing fix link is shown to admins only.
const { isAdmin: canFixHoming } = useAdminAccess()

const drillWindow = computed<Omit<DrillFrame, 'src'>>(() =>
  isRange.value
    ? { month: null, from: rs.from.value as string, to: rs.to.value as string }
    : { month: effectiveMonth.value ?? null, from: null, to: null },
)

const indexQuery = computed<Record<string, string>>(() => {
  const q: Record<string, string> = { ...windowQuery.value }
  if (rs.region.value) q.region = rs.region.value
  return q
})

const windowResolved = computed(() => isRange.value || effectiveMonth.value != null)
const m365Month = computed<string | null>(() => (isRange.value ? String(rs.to.value).slice(0, 7) : effectiveMonth.value))
const {
  data: report,
  pending,
  error,
  execute: executeReport,
} = useFetch<FinanceReport>('/api/v1/reports/finance', {
  query: indexQuery,
  key: 'reports-finance',
  lazy: true,
  server: false,
  immediate: false,
  retry: false,
})
watch(
  windowResolved,
  (resolved) => {
    if (resolved) void executeReport()
  },
  { immediate: true },
)

const drill = ref<FinanceDrill | null>(null)
const drillWindowQuery = ref<Record<string, string>>({})
const drillPending = ref(false)
const drillError = ref<unknown>(null)
watch(
  [() => rs.cc.value, windowQuery, windowResolved],
  async () => {
    const cc = rs.cc.value
    if (!cc || !windowResolved.value) {
      drill.value = null
      drillError.value = null
      drillPending.value = false
      return
    }
    drillPending.value = true
    drillError.value = null
    try {
      const q = { ...windowQuery.value }
      const res = await $fetch<FinanceDrill>(`/api/v1/reports/finance/${cc}`, {
        query: q,
        retry: false,
      })
      drillWindowQuery.value = q
      drill.value = res
    } catch (e) {
      drillError.value = e
      drill.value = null
    } finally {
      drillPending.value = false
    }
  },
  { immediate: true },
)

function financePeopleFetch<R>(list: 'anthropic' | 'overage') {
  return (p: { limit: number; after?: string; q?: string }) => {
    const cou = drill.value?.cou.id
    if (!cou) return Promise.reject(new Error('no Business Unit open'))
    return $fetch<PagedList<R>>(`/api/v1/reports/finance/${cou}/people`, {
      query: { ...drillWindowQuery.value, list, ...p },
      retry: false,
    })
  }
}
const pagedFinancePeople = {
  anthropic: usePagedPeople<PagedList<AnthropicCharge>, AnthropicCharge>({
    first: computed(() =>
      drill.value ? { rows: drill.value.anthropicCharges, people: drill.value.anthropicPeople } : null,
    ),
    fetchPage: financePeopleFetch<AnthropicCharge>('anthropic'),
    keyOf: (r) => r.teammateId,
  }),
  overage: usePagedPeople<PagedList<DriverRow>, DriverRow>({
    first: computed(() => drill.value?.overageDrivers ?? null),
    fetchPage: financePeopleFetch<DriverRow>('overage'),
  }),
}

const windowLabel = computed(() => {
  if (isRange.value) {
    return (
      (financial.value ? quarterLabel(rs.from.value as string, rs.to.value as string, financial.value.startMonth) : null) ??
      `${rs.from.value} → ${rs.to.value}`
    )
  }
  return effectiveMonth.value ? monthLabel(effectiveMonth.value) : ''
})
const isDefaultMonth = computed(
  () =>
    !isRange.value &&
    financeDefaultMonth.value != null &&
    effectiveMonth.value === financeDefaultMonth.value,
)

const RANK: Record<SettlingState, number> = { estimated: 0, settling: 1, settled: 2 }
const consolidatedState = computed(() => {
  const ps = report.value?.meta.providerStates ?? []
  const first = ps[0]
  if (!first) return null
  return ps.reduce((min, p) => (RANK[p.state] < RANK[min.state] ? p : min), first)
})
const coverage = computed(() => report.value?.meta.coverage ?? null)

const exportMonth = computed<string | null>(() =>
  isRange.value ? (rs.from.value as string).slice(0, 7) : effectiveMonth.value,
)
const exportParams = computed(() => {
  const p: Record<string, string> = { scope: 'finance', report: 'ledger' }
  if (exportMonth.value) p.month = exportMonth.value
  if (rs.region.value) p.region = rs.region.value
  return p
})
const exportFilename = computed(() => `tokenscope-finance-ledger-${exportMonth.value}.csv`)
</script>

<template>
  <div data-testid="scope-finance-container">
    <header class="flex items-start justify-between gap-4 flex-wrap mb-6">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
          Reporting · Chargeback &amp; reconciliation
        </div>
        <h2 class="text-2xl font-extrabold tracking-[-0.8px] text-carbon mt-0.5">Finance</h2>
        <div class="mt-2 flex items-center gap-3 flex-wrap">
          <span class="text-[12px] font-semibold text-carbon-2 tabular-nums" data-testid="finance-window-label">
            {{ windowLabel }}
          </span>
          <SettlingStateChip
            v-if="consolidatedState"
            :state="consolidatedState.state"
            :horizon-date="consolidatedState.settlesAt"
            data-testid="finance-settling"
          />
          <CoverageMarker :coverage="coverage" />
          <span
            v-if="isDefaultMonth"
            class="text-[11px] text-carbon-3 italic"
          >Finance defaults to the last complete month — an in-progress month can't be charged back.</span>
        </div>
      </div>

      <FinancePeriodControl class="shrink-0" />
    </header>

    <FinanceTrust v-if="!rs.cc.value && !isRange" :query="windowQuery" :enabled="windowResolved" />

    <CostOfPursuit v-if="!rs.cc.value" :region="rs.region.value" />

    <ScopeFinanceView
      :report="report ?? null"
      :drill="drill"
      :is-drill="Boolean(rs.cc.value)"
      :pending="pending"
      :error="error"
      :drill-pending="drillPending"
      :drill-error="drillError"
      :export-params="exportParams"
      :export-filename="exportFilename"
      :ledger-month-only="isRange"
      :drill-grants="drillGrants"
      :drill-window="drillWindow"
      :paged-people="pagedFinancePeople"
      :can-fix-homing="canFixHoming"
      @drill="rs.patch({ cc: $event })"
      @clear-drill="rs.patch({ cc: null })"
    />

    <M365FinancePanel v-if="!rs.cc.value && m365Month" :month="m365Month" />
  </div>
</template>
