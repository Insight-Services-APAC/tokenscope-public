<script setup lang="ts">
import { computed } from 'vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import ReportSkeleton from './ReportSkeleton.vue'
import ReportEmpty from './ReportEmpty.vue'
import ExportCsvButton from './ExportCsvButton.vue'
import PrintButton from './PrintButton.vue'
import FinanceBillCheck from './finance/FinanceBillCheck.vue'
import FinanceBillCompare from './finance/FinanceBillCompare.vue'
import FinanceExemptGap from './finance/FinanceExemptGap.vue'
import FinanceCouTable from './finance/FinanceCouTable.vue'
import FinanceChangedSinceRecorded from './finance/FinanceChangedSinceRecorded.vue'
import FinanceDrill from './finance/FinanceDrill.vue'
import {
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from './drill-contract'
import type { FinanceReport, FinanceDrill as FinanceDrillData, FinancePagedPeople } from './finance-report-types'
import { billMonthsWindow, publishPrintFacts } from './print-facts'
import { openaiCharged } from './finance/openai-words'
import UsageLateLine from './UsageLateLine.vue'

const props = withDefaults(
  defineProps<{
    report: FinanceReport | null
    drill: FinanceDrillData | null
    isDrill: boolean
    pending: boolean
    error?: unknown
    drillPending: boolean
    drillError?: unknown
    exportParams: Record<string, string | number | boolean | null | undefined>
    exportFilename: string
    ledgerMonthOnly?: boolean
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    canFixHoming?: boolean
    pagedPeople?: FinancePagedPeople
  }>(),
  {
    error: undefined,
    drillError: undefined,
    ledgerMonthOnly: false,
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
    canFixHoming: false,
    pagedPeople: undefined,
  },
)

publishPrintFacts(() => {
  const m = (props.isDrill ? props.drill?.meta : props.report?.meta) ?? null
  if (!m) return null
  const span = billMonthsWindow(m)
  const scope = props.isDrill && props.drill
    ? `Finance: ${props.drill.cou.displayName}`
    : props.report?.region
      ? `Finance, Business Units in ${props.report.regionName ?? 'the selected region'} (the bill check is whole-company)`
      : 'Finance, all Business Units'
  return {
    scope,
    ...span,
    lens: 'chargeback',
    settling: m.providerStates.map((p) => ({ vendor: p.vendor, state: p.state })),
  }
})

const emit = defineEmits<{
  drill: [couId: string]
  clearDrill: []
}>()

const indexError = computed(() => Boolean(props.error))
const indexSkeleton = computed(() => !indexError.value && !props.report)
const indexEmpty = computed(() => {
  const r = props.report
  if (!r) return false
  return (
    r.cous.length === 0 &&
    r.billCheck.chargebackUsd === 0 &&
    r.billCheck.billUsd === 0 &&
    !r.openai &&
    r.exemptGap.indicativeUsageUsd === 0
  )
})
const indexData = computed(() => Boolean(props.report) && !indexError.value && !indexEmpty.value)

const drillErr = computed(() => Boolean(props.drillError))
const drillSkeleton = computed(() => !drillErr.value && !props.drill)
const drillEmpty = computed(
  () =>
    Boolean(props.drill) &&
    props.drill!.anthropicChargeableUsd === 0 &&
    props.drill!.chargeableUsd === 0 &&
    props.drill!.anthropicCharges.length === 0 &&
    (props.drill!.copilot.pooledLines?.length ?? 0) === 0 &&
    (props.drill!.copilot.poolUtilisation?.usageGrossUsd ?? 0) === 0,
)
const drillData = computed(() => Boolean(props.drill) && !drillErr.value && !drillEmpty.value)

const copilotPending = computed(() => props.report?.copilot.pending ?? false)
// why(rbac): an amount with no person has no region either, so a region's own table never holds it.
const openaiUnmatched = computed(() => {
  const r = props.report
  return r && !r.region && r.openai?.state === 'read' && openaiCharged(r.billCheck) ? r.openai.unmatched : null
})
const unclassifiedWarning = computed(() => props.report?.copilot.unclassifiedWarning ?? false)
</script>

<template>
  <div data-testid="scope-finance">
    <template v-if="isDrill">
      <ReportSkeleton v-if="drillSkeleton" />
      <UiFetchErrorBanner v-else-if="drillErr" :error="drillError" />
      <ReportEmpty
        v-else-if="drillEmpty"
        headline="No chargeback rows for this Business Unit and month yet."
        sub="As the month's bills land and reconcile, the per-teammate and pooled charges fill in."
      />
      <template v-else-if="drillData && drill">
        <div class="flex justify-end print:hidden">
          <PrintButton />
        </div>
        <FinanceDrill
          :drill="drill"
          :drill-grants="drillGrants"
          :drill-window="drillWindow"
          :paged-people="pagedPeople"
          @clear-drill="emit('clearDrill')"
        />
      </template>
    </template>

    <template v-else>
      <ReportSkeleton v-if="indexSkeleton" :kpis="3" />
      <UiFetchErrorBanner v-else-if="indexError" :error="error" />
      <template v-else-if="indexEmpty">
        <UsageLateLine class="mb-4" :freshness="report?.meta.usageFreshness" />
        <ReportEmpty
          headline="No finance data for this period yet."
          sub="Pick a settled month — as the provider bills land and reconcile, the chargeback pack fills in."
        />
      </template>
      <div v-else-if="indexData && report" data-testid="finance-index-data" class="space-y-6">
        <UsageLateLine :freshness="report.meta.usageFreshness" />
        <span class="block text-[11px] text-carbon-3 italic" data-testid="finance-homing">{{ report.homingNote }}</span>

        <div
          v-if="unclassifiedWarning"
          role="status"
          class="rounded-md border border-rag-amber/40 bg-rag-amber/10 px-3 py-2 text-[12px] text-[#92400E]"
          data-testid="finance-unclassified-warning"
        >
          <span class="font-semibold">Copilot chargeback is enabled with unclassified Copilot spend in this period.</span>
          Unclassified lines stay excluded from every chargeable figure — classify the SKU and re-run the month.
        </div>

        <FinanceBillCheck :check="report.billCheck" :copilot-pending="copilotPending" :openai="report.openai" />

        <FinanceBillCompare :check="report.billCheck" :copilot-pending="copilotPending" :openai="report.openai" />

        <FinanceExemptGap :gap="report.exemptGap" :copilot-pending="copilotPending" />

        <FinanceChangedSinceRecorded
          v-if="report.changedSinceRecorded"
          :changed="report.changedSinceRecorded"
          :export-params="{ ...exportParams, report: 'changed' }"
          :export-filename="exportFilename.replace('-ledger-', '-changed-since-recorded-')"
        />

        <FinanceCouTable
          :cous="report.cous"
          :openai-unmatched="openaiUnmatched"
          :openai-total-complete="report.region ? null : (report.billCheck.openai?.chargedComplete ?? null)"
          :copilot-pending="copilotPending"
          :can-fix-homing="props.canFixHoming"
          @drill="emit('drill', $event)"
        />

        <div class="flex justify-end items-center gap-2 pt-2 print:hidden">
          <PrintButton />
          <span
            v-if="ledgerMonthOnly"
            class="text-[11px] text-carbon-3 italic"
            data-testid="finance-ledger-month-only"
          >The ledger export is month-grained — select a single month to export it.</span>
          <ExportCsvButton
            v-else
            endpoint="/api/v1/reports/export"
            :params="exportParams"
            :filename="exportFilename"
          />
        </div>
      </div>
    </template>
  </div>
</template>
