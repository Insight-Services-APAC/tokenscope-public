<script setup lang="ts">
import { computed } from 'vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import ReportSkeleton from './ReportSkeleton.vue'
import ReportEmpty from './ReportEmpty.vue'
import DateRangeControl from './DateRangeControl.vue'
import LaneToggle from './LaneToggle.vue'
import ScopeHero from './ScopeHero.vue'
import { chargeText, sumCharges } from './charge-text'
import { codexUsdText } from '../ai-budget/view-state'
import ReportBand from './ReportBand.vue'
import ActiveUsersTrendCard from './across/ActiveUsersTrendCard.vue'
import SpendTrendCard from './across/SpendTrendCard.vue'
import SpendPerDeveloperCard from './SpendPerDeveloperCard.vue'
import SurfaceHeroCard from './SurfaceHeroCard.vue'
import { buildRegionalTrend } from './regional/build-regional-trend'
import { buildSurfaceHero } from './build-surface-hero'
import CcHeaderNotes from './cost-centre/CcHeaderNotes.vue'
import CcScopeLine from './cost-centre/CcScopeLine.vue'
import ExportCsvButton from './ExportCsvButton.vue'
import PrintButton from './PrintButton.vue'
import { publishPrintFacts, windowFromMeta } from './print-facts'
import CcKpiTile from './cost-centre/CcKpiTile.vue'
import CcBudgetTable from './cost-centre/CcBudgetTable.vue'
import CcProjectTable from './cost-centre/CcProjectTable.vue'
import {
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from './drill-contract'

import CcDrill from './cost-centre/CcDrill.vue'
import CcPeopleBreakdownTable from './cost-centre/CcPeopleBreakdownTable.vue'
import type { PagedPeople, PagedPeopleOf } from '../../composables/usePagedPeople'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import type { ReportLane } from '../../composables/useReportState'
import type { ProviderState, OverSoftCapGroup, OverSoftCapRow } from '#shared/reports/types'
import type { CostCentreCard as PnlCostCentreCard } from '#shared/schemas/cost-centres'
import type { CostCentreReport, CostCentreDrill, CostCentreTrend } from './cost-centre/cost-centre-view-types'
import type { SplitAxis } from '#shared/reports/split-axes'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import UsageLateLine from './UsageLateLine.vue'
import AssignedFreshnessNote from '../projects/AssignedFreshnessNote.vue'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'

const props = withDefaults(
  defineProps<{
    report: CostCentreReport | null
    owned?: PnlCostCentreCard[] | null
    ownedWindowLabel?: string
    ownedPending?: boolean
    ownedFreshness?: AssignedFreshness | null
    ownedError?: unknown
    drill: CostCentreDrill | null
    trend?: CostCentreTrend | null
    trendPending?: boolean
    trendError?: unknown
    trendWindowLabel?: string
    isDrill: boolean
    pending: boolean
    error?: unknown
    drillPending: boolean
    drillError?: unknown
    lane?: ReportLane
    exportParams: Record<string, string | number | boolean | null | undefined>
    exportFilename: string
    overSoftCapExportParams?: Record<string, string | number | boolean | null | undefined>
    overSoftCapExportFilename?: string
    budgetsExportParams: Record<string, string | number | boolean | null | undefined>
    budgetsExportFilename: string
    peopleExportParams: Record<string, string | number | boolean | null | undefined>
    peopleExportFilename: string
    splitAxis?: SplitAxis
    splitExportParams?: Record<string, string | number | boolean | null | undefined>
    splitExportFilename?: string
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    pagedPeople?: PagedPeople
    pagedOverSoftCap?: Record<OverSoftCapGroup, PagedPeopleOf<OverSoftCapRow>>
  }>(),
  {
    error: undefined,
    drillError: undefined,
    overSoftCapExportParams: undefined,
    overSoftCapExportFilename: undefined,
    lane: 'usage',
    owned: null,
    ownedWindowLabel: '',
    ownedPending: false,
    ownedFreshness: null,
    ownedError: undefined,
    trend: null,
    trendPending: false,
    trendError: undefined,
    trendWindowLabel: '',
    splitAxis: undefined,
    splitExportParams: undefined,
    splitExportFilename: undefined,
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
    pagedPeople: undefined,
    pagedOverSoftCap: undefined,
  },
)

const isChargeback = computed(() => props.lane === 'chargeback')

const ccTrendSeries = computed(() =>
  props.trend ? buildRegionalTrend(props.trend.series, null, null).series : [],
)
const surfaceHero = computed(() =>
  props.trend?.window
    ? buildSurfaceHero(props.trend.usageWeeklyLanes ?? [], {
        from: props.trend.window.from,
        to: props.trend.window.to,
        today: props.trend.window.to,
      })
    : null,
)

const ownedCentres = computed<PnlCostCentreCard[]>(() => props.owned ?? [])
const ownedErr = computed(() => !isChargeback.value && Boolean(props.ownedError))
const ownedLoading = computed(
  () => !isChargeback.value && props.ownedPending && props.owned == null && !props.ownedError,
)
const showOwnedProjects = computed(
  () => !isChargeback.value && !ownedErr.value && ownedCentres.value.length > 0,
)

const emit = defineEmits<{
  drill: [ccId: string]
  'update:split': [axis: string]
}>()

const scope = computed(() => props.report?.scope ?? null)
const selectedCcId = computed(() => props.drill?.cc.id ?? null)

const gridError = computed(() => Boolean(props.error))
const gridSkeleton = computed(() => !gridError.value && !props.report)
const gridEmpty = computed(() => Boolean(props.report) && props.report!.cards.length === 0)
const gridData = computed(() => Boolean(props.report) && !gridError.value && !gridEmpty.value)

const showPeopleBreakdown = computed(
  () => !isChargeback.value && (props.report?.cards ?? []).some((c) => c.peopleUsage != null),
)
const gridPeriodLabel = computed(() => {
  const m = props.report?.meta
  if (!m) return ''
  return m.range ? `${m.range.from} → ${m.range.to}` : m.month
})

const drillErr = computed(() => Boolean(props.drillError))
const drillSkeleton = computed(() => !drillErr.value && !props.drill)
const trendHasSpend = computed(() => (props.trend?.series ?? []).some((p) => Number(p.value) > 0))

const drillEmpty = computed(
  () =>
    Boolean(props.drill) &&
    props.drill!.burnUsd === 0 &&
    props.drill!.chargeUsd === 0 &&
    props.drill!.budgets.rows.length === 0 &&
    props.drill!.people.rows.length === 0 &&
    props.drill!.overSoftCap.rosterUsd === 0 &&
    (props.drill!.peopleUsage?.peopleWithUsage ?? 0) === 0,
)
const drillData = computed(() => Boolean(props.drill) && !drillErr.value && !drillEmpty.value)

const drillEmptyCopy = computed(() => {
  const name = props.drill?.cc.displayName ?? 'this Business Unit'
  const staffed = (props.drill?.overSoftCap.rosterCount ?? 0) > 0
  return {
    headline: `No usage recorded for ${name} in this period.`,
    sub:
      (staffed
        ? `Nobody homed to ${name} recorded usage in this period, across both the tagged and untagged lanes. Usage follows the project it is tagged to, so a person's spend can land on a different ${BU_LABEL} from the one they sit in.`
        : `No-one is currently homed to ${name}, and no project tagged to it recorded usage in this period. Usage follows the project it is tagged to, so spend by people who belong here can be landing elsewhere — check placements in admin, or pick another ${BU_LABEL} above.`) +
      (trendHasSpend.value
        ? ' The rolling window below covers a different range and does carry spend.'
        : ''),
  }
})

const activeMeta = computed(() => (props.isDrill ? props.drill?.meta : props.report?.meta) ?? null)
const providerStates = computed<ProviderState[]>(() => activeMeta.value?.providerStates ?? [])
const coverage = computed(() => activeMeta.value?.coverage ?? null)

publishPrintFacts(() => {
  const m = activeMeta.value
  if (!m) return null
  return {
    scope: props.isDrill && props.drill ? props.drill.cc.displayName : BU_LABEL_PLURAL,
    ...windowFromMeta(m),
    lens: props.lane === 'chargeback' ? 'chargeback' : 'usage',
    settling: m.providerStates.map((p) => ({ vendor: p.vendor, state: p.state })),
  }
})

const summary = computed(() => props.report?.summary ?? null)
const ccCount = computed(() => props.report?.cards.length ?? 0)
const overallUtil = computed(() => {
  const s = summary.value
  if (!s || s.totalAllocationUsd <= 0 || s.burnLowerBound) return null
  return s.totalBurnUsd / s.totalAllocationUsd
})
const totalCharge = computed(() =>
  sumCharges((props.report?.cards ?? []).map((c) => ({ usd: c.chargeUsd, incomplete: c.chargeIncomplete }))),
)
const copilotPartialMonth = computed(() => props.report?.copilotChargebackPartialMonth === true)

</script>

<template>
  <div data-testid="scope-cost-centre">
    <header class="flex items-start justify-between gap-4 flex-wrap mb-6">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
          Reporting · {{ BU_LABEL_PLURAL }}
        </div>
        <h2 class="text-2xl font-extrabold tracking-[-0.8px] text-carbon mt-0.5">{{ BU_LABEL_PLURAL }}</h2>
        <CcScopeLine
          class="mt-1.5"
          :scope="scope"
          :selected-cc-id="selectedCcId"
          :window-label="ownedWindowLabel"
          @select="emit('drill', $event)"
        />
        <div class="mt-2 flex items-center gap-3 flex-wrap" data-testid="cc-settling">
          <CcHeaderNotes
            :provider-states="providerStates"
            :coverage="coverage"
            placement-note
            :lane="lane"
          />
        </div>
      </div>

      <div class="flex items-start gap-4 flex-wrap min-w-0 max-w-full">
        <LaneToggle :show-caption="false" />
        <DateRangeControl />
      </div>
    </header>

    <template v-if="isDrill">
      <ReportSkeleton v-if="drillSkeleton" />
      <UiFetchErrorBanner v-else-if="drillErr" :error="drillError" />
      <template v-else-if="drillEmpty">
        <UsageLateLine class="mb-4" :freshness="drill?.meta.usageFreshness" />
        <ReportEmpty :headline="drillEmptyCopy.headline" :sub="drillEmptyCopy.sub" />
      </template>
      <template v-else-if="drillData && drill">
      <UsageLateLine class="mb-4" :freshness="drill.meta.usageFreshness" />
      <ReportBand data-testid="cc-band-period">
        <ScopeHero :report="drill" :lane="lane" />
      </ReportBand>
      <CcDrill
        :drill="drill"
        :lane="lane"
        :over-soft-cap-export-params="overSoftCapExportParams"
        :over-soft-cap-export-filename="overSoftCapExportFilename"
        :budgets-export-params="budgetsExportParams"
        :budgets-export-filename="budgetsExportFilename"
        :people-export-params="peopleExportParams"
        :people-export-filename="peopleExportFilename"
        :split-axis="splitAxis"
        :split-export-params="splitExportParams"
        :split-export-filename="splitExportFilename"
        :drill-grants="props.drillGrants"
        :drill-window="props.drillWindow"
        :paged-people="props.pagedPeople"
        :paged-over-soft-cap="props.pagedOverSoftCap"
        @update:split="emit('update:split', $event)"
      />

      </template>

      <ReportBand
        v-if="isDrill && (trend || trendPending || trendError)"
        :window-label="trendWindowLabel"
        basis="rolling · daily · through the last settled day"
        note="This is a rolling window, so it does not add up to the calendar month above."
        data-testid="cc-band-rolling"
      >
        <UiFetchErrorBanner v-if="trendError" :error="trendError" />
        <ReportSkeleton v-else-if="trendPending && !trend" />
        <template v-else-if="trend">
          <ActiveUsersTrendCard :active="trend.activeTrend" :window-label="trendWindowLabel" />
          <SpendTrendCard
            class="mt-4"
            :series="ccTrendSeries"
            :window-label="trendWindowLabel"
          />
          <SpendPerDeveloperCard
            class="mt-4"
            :series="trend.perDeveloper"
            :window-label="trendWindowLabel"
          />
          <SurfaceHeroCard class="mt-4" :built="surfaceHero" :window-label="trendWindowLabel" />
        </template>
      </ReportBand>
    </template>

    <template v-else>
      <ReportSkeleton v-if="gridSkeleton" :kpis="6" />
      <UiFetchErrorBanner v-else-if="gridError" :error="error" />
      <ReportEmpty
        v-else-if="gridEmpty"
        :headline="`No ${BU_LABEL_PLURAL} in your scope for this period.`"
        :sub="`When you own a ${BU_LABEL} — or one sits in your org — its burn and budget risk appear here.`"
      />
      <div v-else-if="gridData && report" data-testid="cc-grid-data" class="space-y-6">
        <UsageLateLine :freshness="report.meta.usageFreshness" />

        <div
          v-if="summary"
          class="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(168px,1fr))]"
          data-testid="cc-summary-strip"
        >
          <CcKpiTile
            v-if="isChargeback"
            label="Total chargeback"
            :value="chargeText(totalCharge.usd, totalCharge.incomplete)"
            :sub="`across ${ccCount} ${ccCount === 1 ? BU_LABEL : BU_LABEL_PLURAL}`"
            :hint="`Cost-of-record cross-charged to these ${BU_LABEL_PLURAL}`"
            data-testid="cc-summary-primary"
          />
          <CcKpiTile
            v-else
            label="Total burn"
            :value="codexUsdText(summary.totalBurnUsd, summary.burnLowerBound === true)"
            :sub="`across ${ccCount} ${ccCount === 1 ? BU_LABEL : BU_LABEL_PLURAL}`"
            :hint="`Usage tagged to a ${BU_LABEL}'s budgets`"
            data-testid="cc-summary-primary"
          />
          <CcKpiTile
            label="Total allocation"
            :value="fmtUsd(summary.totalAllocationUsd)"
            :sub="isChargeback ? 'current effective budget' : (overallUtil != null ? `${fmtPct(overallUtil)} utilised overall` : summary.burnLowerBound ? 'some usage has no price yet' : 'no budgets set yet')"
          />
          <template v-if="!isChargeback">
            <CcKpiTile
              label="Over budget"
              :value="String(summary.countOverBudget)"
              rag="over"
              sub="at or over allocation"
            />
            <CcKpiTile
              label="Near budget"
              :value="String(summary.countNearBudget)"
              rag="warn"
              sub="≥ 80% of allocation"
            />
            <CcKpiTile
              label="On track"
              :value="String(summary.countOnTrack)"
              rag="ok"
              sub="under 80% of budget"
            />
            <CcKpiTile
              label="Not started"
              :value="String(summary.countNotStarted)"
              rag="none"
              muted
              sub="budgeted, nothing spent yet"
            />
            <CcKpiTile
              label="No budget set"
              :value="String(summary.countNoAllocation)"
              rag="none"
              muted
              sub="no allocation yet"
            />
          </template>
        </div>
        <p class="text-[11px] text-carbon-3 italic" data-testid="cc-unattributed-gap-note">
          Spend with no teammate reaches no {{ BU_LABEL }}, so these totals do not sum to the
          whole-company figure.
        </p>
        <p
          v-if="isChargeback"
          class="text-[11px] text-carbon-3 italic"
          data-testid="cc-summary-scope-note"
        >Over / near / on-track budget health is burn (usage) based — switch to Usage to see it.</p>
        <p
          v-if="isChargeback && copilotPartialMonth"
          class="text-[11px] text-carbon-3 italic"
          data-testid="cc-copilot-partial-month-note"
        >Copilot pooled chargeback is monthly — not shown for a partial-month range (Anthropic is day-accurate).</p>
        <slot v-if="isChargeback" name="chargeback-aside" />

        <div v-if="ownedErr" class="space-y-2" data-testid="cc-owned-projects-error">
          <h3 class="text-sm font-semibold text-carbon-1">Projects in my {{ BU_LABEL_PLURAL }}</h3>
          <UiFetchErrorBanner :error="ownedError" />
        </div>
        <div v-else-if="ownedLoading" class="space-y-2" data-testid="cc-owned-projects-pending">
          <h3 class="text-sm font-semibold text-carbon-1">Projects in my {{ BU_LABEL_PLURAL }}</h3>
          <ReportSkeleton :kpis="0" :rows="3" />
        </div>
        <div v-else-if="showOwnedProjects" class="space-y-2" data-testid="cc-owned-projects">
          <div class="flex items-baseline justify-between gap-3 flex-wrap">
            <h3 class="text-sm font-semibold text-carbon-1">Projects in my {{ BU_LABEL_PLURAL }}</h3>
            <p class="text-[11px] text-carbon-3">Budget vs burn · select a project for its team</p>
          </div>
          <p v-if="ownedFreshness" class="-mt-1" data-testid="cc-owned-totals-freshness">
            <AssignedFreshnessNote :freshness="ownedFreshness" what="project-total" />
          </p>
          <CcProjectTable
            :cards="ownedCentres"
            :window-label="ownedWindowLabel"
            :drill-grants="props.drillGrants"
            :drill-window="props.drillWindow"
          />
        </div>



        <CcPeopleBreakdownTable
          v-if="showPeopleBreakdown"
          :cards="report.cards"
          :period-label="gridPeriodLabel"
          @select="emit('drill', $event)"
        />

        <CcBudgetTable :cards="report.cards" :lane="lane" @select="emit('drill', $event)" />

        <div class="flex justify-end gap-2 pt-2 print:hidden">
          <PrintButton />
          <ExportCsvButton
            endpoint="/api/v1/reports/export"
            :params="exportParams"
            :filename="exportFilename"
          />
        </div>
      </div>
    </template>
  </div>
</template>
