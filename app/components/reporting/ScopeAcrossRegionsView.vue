<script setup lang="ts">
import { computed } from 'vue'
import { regionOpeningSentence, openingPeriod, REGION_NOUN } from '#shared/reports/region-opening'
import { monthLabel } from './window-labels'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import UiRegionSelector from '../ui/RegionSelector.vue'
import { regionSelectorOptions, regionSelectorVisible, ALL_REGIONS_LABEL } from './region-options'
import ReportSkeleton from './ReportSkeleton.vue'
import ReportEmpty from './ReportEmpty.vue'
import ReportBand from './ReportBand.vue'
import DateRangeControl from './DateRangeControl.vue'
import LaneToggle from './LaneToggle.vue'
import ChargebackSplitCard from './ChargebackSplitCard.vue'
import { openaiProvisional } from './charge-text'
import ChargebackTrendCard from './ChargebackTrendCard.vue'
import ReportHeaderNotes from './ReportHeaderNotes.vue'
import ExportCsvButton from './ExportCsvButton.vue'
import PrintButton from './PrintButton.vue'
import LaneLegend from './LaneLegend.vue'
import ScopeHero from './ScopeHero.vue'
import ConcentrationCohortCard from './across/ConcentrationCohortCard.vue'
import SurfaceHeroCard from './SurfaceHeroCard.vue'
import ActiveUsersTrendCard from './across/ActiveUsersTrendCard.vue'
import TierExposureCard from './TierExposureCard.vue'
import SpendPerDeveloperCard from './SpendPerDeveloperCard.vue'
import SpendTrendCard from './across/SpendTrendCard.vue'
import RegionRankCard from './across/RegionRankCard.vue'
import TopDriversCard from './across/TopDriversCard.vue'
import {
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from './drill-contract'
import TopModelsCard from './across/TopModelsCard.vue'
import ReportingLineCard from './ReportingLineCard.vue'
import { buildAcrossTrend } from './across/build-trend'
import { periodBandWindow, rollingBandNote } from './band-labels'
import { publishPrintFacts, windowFromMeta } from './print-facts'
import { buildSurfaceHero } from './build-surface-hero'
import {
  buildChargebackLaneTrend,
  buildChargebackLaneTrendWeekly,
  buildChargebackDonut,
  chargebackLegendLanes,
} from './build-chargeback-trend'
import type { ReportLane } from '../../composables/useReportState'
import type { AcrossReport, AcrossDriversResp } from './across/across-view-types'
import {
  ALL_REGIONS,
  type AcrossTrend,
  type ActiveTrend,
  type ProviderState,
} from '#shared/reports/types'
import type { BehaviourReport } from '#shared/reports/behaviour'

const props = withDefaults(
  defineProps<{
    report: AcrossReport | null
    trend: AcrossTrend | null
    activeTrend: ActiveTrend | null
    behaviour: BehaviourReport | null
    drivers: AcrossDriversResp | null
    modelDrivers: AcrossDriversResp | null
    pending: boolean
    error?: unknown
    driversAxis: string
    lane?: ReportLane
    trendWindowLabel?: string
    driversPeriodLabel?: string
    exportParams: Record<string, string | number | boolean | null | undefined>
    exportFilename: string
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    driversPeopleSearch?: string
    driversLoadingMore?: boolean
    driversPeopleError?: boolean
    driversPeopleStale?: boolean
    driversPeopleReloaded?: boolean
  }>(),
  {
    driversPeopleSearch: '',
    driversLoadingMore: false,
    driversPeopleError: false,
    driversPeopleStale: false,
    driversPeopleReloaded: false,
    error: undefined,
    lane: 'usage',
    trendWindowLabel: undefined,
    driversPeriodLabel: 'Spend',
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
  },
)

const isChargeback = computed(() => props.lane === 'chargeback')

// why(invariant): the company sentence uses the hero's own totals and the region rank's own rows, and names no leader from a chargeback rank that still holds monthly Copilot charges the headline leaves out
const openingSentence = computed(() => {
  const r = props.report
  if (!r) return null
  const chargeback = isChargeback.value
  const groups = chargeback
    ? r.copilot?.partialMonthUnavailable === true
      ? []
      : r.chargebackByRegion.map((g) => ({ label: g.label, value: g.chargeableUsd, incomplete: Boolean(g.chargeIncomplete), isDefault: g.regionId == null }))
    : r.regionCards.map((c) => ({ label: c.displayName, value: c.genuineUsd, isDefault: c.regionId == null }))
  const period = openingPeriod(r.meta, chargeback)
  return regionOpeningSentence({
    name: 'The company',
    lens: chargeback ? 'chargeback' : 'usage',
    totalUsd: chargeback ? r.kpis.chargeableUsd : r.kpis.genuineUsd,
    incomplete: chargeback && Boolean(r.kpis.chargeIncomplete),
    changePct: period.range ? null : chargeback ? r.kpis.chargeMomDeltaPct : r.kpis.momDeltaPct,
    activeUsers: r.kpis.activeUsers,
    monthLabel: monthLabel(r.meta.month),
    ...period,
    groups,
    groupNoun: REGION_NOUN,
  })
})

publishPrintFacts(() => {
  const r = props.report
  if (!r) return null
  return {
    scope: 'All regions',
    ...windowFromMeta(r.meta),
    lens: props.lane === 'chargeback' ? 'chargeback' : 'usage',
    settling: r.meta.providerStates.map((p) => ({ vendor: p.vendor, state: p.state })),
  }
})

const emit = defineEmits<{
  'update:driversAxis': [axis: string]
  'update:driversPeopleSearch': [q: string]
  driversMore: []
  driversRetry: []
  'update:region': [regionId: string]
  'select-region': [regionId: string | null]
}>()

const regionOptions = computed(() =>
  props.report ? regionSelectorOptions(props.report) : [],
)
const showRegionSelector = computed(() =>
  Boolean(props.report) && regionSelectorVisible(props.report!),
)

const showError = computed(() => Boolean(props.error))
const showSkeleton = computed(() => !showError.value && !props.report)
const isEmpty = computed(
  () =>
    Boolean(props.report) &&
    props.report!.kpis.genuineUsd === 0 &&
    props.report!.kpis.chargeableUsd === 0 &&
    props.report!.kpis.activeUsers === 0,
)
const showData = computed(() => Boolean(props.report) && !showError.value && !isEmpty.value)

const periodWindow = computed(() =>
  props.report ? periodBandWindow(props.report.meta) : '',
)
const rollingWindow = computed(() => props.trendWindowLabel ?? periodWindow.value)
const sameWindow = computed(() => rollingWindow.value === periodWindow.value)
const rollingNote = computed(() =>
  props.report ? (rollingBandNote(props.report.meta, sameWindow.value) ?? undefined) : undefined,
)
const rollingBasis = computed(() => (sameWindow.value ? 'daily' : 'rolling · daily'))

const providerStates = computed<ProviderState[]>(() => props.report?.meta.providerStates ?? [])
const coverage = computed(() => props.report?.meta.coverage ?? null)

const built = computed(() =>
  buildAcrossTrend(
    props.trend?.series ?? [],
    props.report?.forecast ?? null,
    props.report?.meta.month ?? null,
  ),
)

const todayUtc = computed(() => props.trend?.window?.to ?? null)
const surfaceHero = computed(() =>
  props.trend?.window
    ? buildSurfaceHero(props.trend.usageWeeklyLanes ?? [], {
        from: props.trend.window.from,
        to: props.trend.window.to,
        today: props.trend.window.to,
      })
    : null,
)

const chargebackTailMonth = computed(() =>
  props.report?.forecast && !props.report.meta.range ? props.report.meta.month : null,
)
const chargebackBuilt = computed(() =>
  buildChargebackLaneTrend(
    props.trend?.chargeLanes ?? [],
    props.trend?.chargeSeries ?? [],
    chargebackTailMonth.value,
  ),
)
const chargebackWeekly = computed(() =>
  props.trend?.window
    ? buildChargebackLaneTrendWeekly(props.trend.chargeLanes ?? [], props.trend.chargeSeries ?? [], todayUtc.value ?? props.trend.window.to)
    : null,
)
const chargebackDonut = computed(() => buildChargebackDonut(props.report?.chargebackLanes ?? []))
const chargebackLegend = computed(() =>
  chargebackLegendLanes([chargebackBuilt.value.laneIds, chargebackDonut.value.laneIds]),
)
const chargebackLaneMode = computed(() => chargebackLegend.value.length >= 2)

</script>

<template>
  <div data-testid="scope-across-regions">
    <header class="flex items-start justify-between gap-4 flex-wrap mb-6">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
          Reporting · Region
        </div>
        <h2 class="text-2xl font-extrabold tracking-[-0.8px] text-carbon mt-0.5">
          {{ ALL_REGIONS_LABEL }}
        </h2>
        <div class="mt-2 flex items-center gap-3 flex-wrap" data-testid="across-settling">
          <UiRegionSelector
            v-if="showRegionSelector"
            :model-value="ALL_REGIONS"
            :options="regionOptions"
            data-testid="region-scope-selector"
            @update:model-value="emit('update:region', $event)"
          />
          <ReportHeaderNotes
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

    <ReportSkeleton v-if="showSkeleton" :kpis="4" />

    <UiFetchErrorBanner v-else-if="showError" :error="error" />

    <ReportEmpty
      v-else-if="isEmpty"
      headline="Nothing to report across the company for this period yet."
      sub="As sessions and bills land for the selected range, this whole-company view fills in."
    />

    <div v-else-if="showData && report" data-testid="across-data" class="space-y-8">
      <ReportBand data-testid="across-band-period">
        <p
          class="text-lg leading-snug font-semibold text-carbon"
          data-testid="across-opening"
        >{{ openingSentence }}</p>
        <ScopeHero :report="report" :lane="lane" />

        <template v-if="isChargeback">
          <LaneLegend :lanes="chargebackLegend" />
          <ChargebackSplitCard
            :split="report.chargebackProviderSplit"
            :donut="chargebackDonut"
            :openai-provisional="openaiProvisional(report.meta)"
            :lane-mode="chargebackLaneMode"
          />
        </template>

        <RegionRankCard
          :cards="report.regionCards"
          :chargeback-rows="report.chargebackByRegion"
          :total-complete="!report.kpis.chargeIncomplete"
          :lane="lane"
          @select="emit('select-region', $event)"
        />

        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4" data-testid="across-drivers-section">
          <TopDriversCard
            class="lg:col-span-2"
            :drivers="drivers"
            :axis="driversAxis"
            :lane="lane"
            :period-label="driversPeriodLabel"
            :drill-grants="props.drillGrants"
            :drill-window="props.drillWindow"
            :people-search="driversPeopleSearch"
            :people-loading-more="driversLoadingMore"
            :people-error="driversPeopleError"
            :people-stale="driversPeopleStale"
            :people-reloaded="driversPeopleReloaded"
            @update:axis="emit('update:driversAxis', $event)"
            @update:people-search="emit('update:driversPeopleSearch', $event)"
            @people-more="emit('driversMore')"
            @people-retry="emit('driversRetry')"
          />
          <div class="space-y-4">
            <TopModelsCard :models="modelDrivers" />
          </div>
        </div>

        <ConcentrationCohortCard :stats="drivers?.concentration ?? null" />

        <ReportingLineCard
          endpoint="/api/v1/reports/region/reporting-lines"
          :params="exportParams"
          testid="across-reporting-line"
        />
      </ReportBand>

      <ReportBand
        :window-label="rollingWindow"
        :basis="rollingBasis"
        :note="rollingNote"
        data-testid="across-band-rolling"
      >
        <template v-if="!isChargeback">
          <ActiveUsersTrendCard :active="activeTrend" :window-label="trendWindowLabel" />

          <SpendTrendCard
            :series="built.series"
            :forecast-from="built.forecastFrom"
            :window-label="trendWindowLabel"
          />

          <SpendPerDeveloperCard
            :series="behaviour?.perDeveloper ?? null"
            :window-label="trendWindowLabel"
          />

          <SurfaceHeroCard :built="surfaceHero" :window-label="trendWindowLabel" />
        </template>
        <template v-else>
          <ChargebackTrendCard
            :series="trend?.chargeSeries ?? []"
            :built="chargebackBuilt"
            :built-weekly="chargebackWeekly"
            :lane-mode="chargebackLaneMode"
            :window-label="trendWindowLabel"
          />
        </template>

        <TierExposureCard :exposure="behaviour?.exposure ?? null" :window-label="trendWindowLabel" />

      </ReportBand>

      <div class="flex justify-end gap-2 pt-2 print:hidden">
        <PrintButton />
        <ExportCsvButton
          endpoint="/api/v1/reports/export"
          :params="exportParams"
          :filename="exportFilename"
        />
      </div>
    </div>
  </div>
</template>
