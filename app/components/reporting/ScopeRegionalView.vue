<script setup lang="ts">
import { computed } from 'vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import UiRegionSelector from '../ui/RegionSelector.vue'
import { regionSelectorOptions, regionSelectorVisible } from './region-options'
import ReportSkeleton from './ReportSkeleton.vue'
import ReportEmpty from './ReportEmpty.vue'
import ReportBand from './ReportBand.vue'
import DateRangeControl from './DateRangeControl.vue'
import LaneToggle from './LaneToggle.vue'
import UsageOnlyCard from './UsageOnlyCard.vue'
import ChargebackSplitCard from './ChargebackSplitCard.vue'
import { openaiProvisional } from './charge-text'
import ChargebackTrendCard from './ChargebackTrendCard.vue'
import ReportHeaderNotes from './ReportHeaderNotes.vue'
import ExportCsvButton from './ExportCsvButton.vue'
import PrintButton from './PrintButton.vue'
import DriversTable, { type AxisOption } from './DriversTable.vue'
import ReportingLineCard from './ReportingLineCard.vue'
import {
  projectDrillTarget,
  dimFact, teammateDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
  type DrillTarget,
} from './drill-contract'
import ConcentrationCohortCard from './across/ConcentrationCohortCard.vue'
import type { ConcentrationStats } from '#shared/reports/concentration'
import UiCard from '../ui/Card.vue'
import LaneLegend from './LaneLegend.vue'
import ScopeHero from './ScopeHero.vue'
import SurfaceHeroCard from './SurfaceHeroCard.vue'
import ActiveUsersTrendCard from './across/ActiveUsersTrendCard.vue'
import TierExposureCard from './TierExposureCard.vue'
import SpendPerDeveloperCard from './SpendPerDeveloperCard.vue'
import RegionalSpendTrend from './regional/RegionalSpendTrend.vue'
import RegionalPracticeRank from './regional/RegionalPracticeRank.vue'
import RegionalChargebackRank from './regional/RegionalChargebackRank.vue'
import RegionalTopModels from './regional/RegionalTopModels.vue'
import RegionalSignals from './regional/RegionalSignals.vue'
import { buildRegionalTrend } from './regional/build-regional-trend'
import { buildSurfaceHero } from './build-surface-hero'
import { regionOpeningSentence, openingPeriod, BU_NOUN, PRACTICE_NOUN } from '#shared/reports/region-opening'
import { monthLabel } from './window-labels'
import { periodBandWindow, rollingBandNote } from './band-labels'
import { publishPrintFacts, windowFromMeta } from './print-facts'
import { BUDGET_LABEL } from '#shared/reports/vocabulary'
import { SPLIT_AXES, SPLIT_AXIS_LABELS } from '#shared/reports/split-axes'
import {
  buildChargebackLaneTrend,
  buildChargebackLaneTrendWeekly,
  buildChargebackDonut,
  chargebackLegendLanes,
} from './build-chargeback-trend'
import type { ReportLane } from '../../composables/useReportState'
import type { RegionalReport, RegionalDriversResp, RegionalTrendResp } from './regional/regional-view-types'
import { chargebackScopeClause } from '#shared/reports/types'
import type { ActiveTrend, ProviderState, DriverRow } from '#shared/reports/types'
import type { BehaviourReport } from '#shared/reports/behaviour'

const props = withDefaults(
  defineProps<{
    report: RegionalReport | null
    drivers: RegionalDriversResp | null
    modelDrivers: RegionalDriversResp | null
    concentration: ConcentrationStats | null
    trend: RegionalTrendResp | null
    activeTrend: ActiveTrend | null
    behaviour: BehaviourReport | null
    lane?: ReportLane
    trendWindowLabel?: string
    pending: boolean
    refetching?: boolean
    error?: unknown
    driversAxis: string
    exportParams: Record<string, string | number | boolean | null | undefined>
    exportFilename: string
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    canFixHoming?: boolean
    canSeeFinance?: boolean
    placementHref?: string | null
    driversPeopleSearch?: string
    driversLoadingMore?: boolean
    driversPeopleError?: boolean
    driversPeopleStale?: boolean
    driversPeopleReloaded?: boolean
  }>(),
  {
    error: undefined,
    lane: 'usage',
    trendWindowLabel: undefined,
    refetching: false,
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
    canFixHoming: false,
    canSeeFinance: false,
    placementHref: null,
    driversPeopleSearch: '',
    driversLoadingMore: false,
    driversPeopleError: false,
    driversPeopleStale: false,
    driversPeopleReloaded: false,
  },
)

const isChargeback = computed(() => props.lane === 'chargeback')

const emit = defineEmits<{
  'update:region': [regionId: string]
  'update:driversAxis': [axis: string]
  'update:driversPeopleSearch': [q: string]
  driversMore: []
  driversRetry: []
  drill: [ouId: string]
  clearDrill: []
}>()

const regionOptions = computed(() => (props.report ? regionSelectorOptions(props.report) : []))
const showRegionSelector = computed(
  () => Boolean(props.report) && regionSelectorVisible(props.report!),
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

const showRefetchState = computed(() => props.refetching && showData.value)

const drill = computed(() => props.report?.drill ?? null)

const providerStates = computed<ProviderState[]>(() => props.report?.meta.providerStates ?? [])
const coverage = computed(() => props.report?.meta.coverage ?? null)

const built = computed(() =>
  buildRegionalTrend(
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


const windowLabel = computed(() => {
  const meta = props.report?.meta
  if (!meta) return ''
  return meta.range ? `${meta.range.from} → ${meta.range.to}` : monthLabel(meta.month)
})

// why(invariant): the leaders are named only from rows on the headline's own basis: none while the headline leaves out monthly Copilot charges for a part month that the rank still holds, and the Unattributed row stays in the whole without being named as a leader
function openingGroups(r: NonNullable<typeof props.report>, chargeback: boolean) {
  if (drill.value) return []
  if (chargeback) {
    if (r.copilot?.partialMonthUnavailable === true) return []
    return r.chargebackByCostCentre.map((g) => ({ label: g.label, value: g.value, incomplete: Boolean(g.chargeIncomplete), isDefault: g.key === '__unallocated' }))
  }
  return r.practices.map((g) => ({ label: g.label, value: g.value, isDefault: g.isDefault || g.key === 'unattributed' }))
}

const openingSentence = computed(() => {
  const r = props.report
  if (!r) return null
  const chargeback = isChargeback.value
  const range = r.meta.range ?? null
  return regionOpeningSentence({
    name: r.budgetCoverage?.scopeLabel ?? r.drill?.displayName ?? r.region?.displayName ?? 'This region',
    lens: chargeback ? 'chargeback' : 'usage',
    totalUsd: chargeback ? r.kpis.chargeableUsd : r.kpis.genuineUsd,
    incomplete: chargeback && Boolean(r.kpis.chargeIncomplete),
    changePct: range ? null : chargeback ? r.kpis.chargeMomDeltaPct : r.kpis.momDeltaPct,
    activeUsers: r.kpis.activeUsers,
    monthLabel: monthLabel(r.meta.month),
    ...openingPeriod(r.meta, chargeback),
    groups: openingGroups(r, chargeback),
    groupNoun: chargeback ? BU_NOUN : PRACTICE_NOUN,
  })
})

const periodWindow = computed(() => (props.report ? periodBandWindow(props.report.meta) : ''))

publishPrintFacts(() => {
  const r = props.report
  if (!r) return null
  return {
    scope: r.budgetCoverage?.scopeLabel ?? r.drill?.displayName ?? r.region?.displayName ?? 'Region',
    ...windowFromMeta(r.meta),
    lens: props.lane === 'chargeback' ? 'chargeback' : 'usage',
    settling: r.meta.providerStates.map((p) => ({ vendor: p.vendor, state: p.state })),
  }
})
const rollingWindow = computed(() => props.trendWindowLabel ?? windowLabel.value)
const sameWindow = computed(() => rollingWindow.value === periodWindow.value)
const rollingNote = computed(() =>
  props.report ? (rollingBandNote(props.report.meta, sameWindow.value) ?? undefined) : undefined,
)
const rollingBasis = computed(() => (sameWindow.value ? 'daily' : 'rolling · daily'))

const AXIS_OPTIONS: AxisOption[] = [
  { value: 'project', label: BUDGET_LABEL },
  { value: 'practice', label: 'Practice' },
  { value: 'teammate', label: 'Teammate' },
  { value: 'surface', label: 'Surface' },
  ...SPLIT_AXES.map((value) => ({ value, label: SPLIT_AXIS_LABELS[value] })),
]
const DRILL_AXIS_OPTIONS: AxisOption[] = AXIS_OPTIONS.filter((o) => o.value !== 'practice')

const driversDenominator = computed(() => {
  const scope = drill.value ? 'practice' : 'region'
  if (props.drivers?.measureLanes?.rows !== 'billed') return `${scope} usage`
  const clause = chargebackScopeClause(props.drivers?.chargebackCoverage)
  return `${scope} billed spend${clause ? ` — ${clause}` : ''}`
})

function onTableDrill(row: DriverRow) {
  if (
    props.driversAxis === 'practice' &&
    row.key !== 'unattributed' &&
    !row.key.startsWith('__null')
  ) {
    emit('drill', row.key)
  }
}

const drillGrants = computed(() => props.drillGrants)
const drillFrame = computed<DrillFrame>(() => {
  const d = props.drivers
  const src = !d ? null : d.width === 'all-regions' ? 'across' : d.region ? `region:${d.region.id}` : null
  return { ...props.drillWindow, src }
})

function driversDrillable(row: DriverRow): DrillTarget | null {
  if (props.driversAxis === 'practice') {
    return row.key !== 'unattributed' && !row.key.startsWith('__null') ? { kind: 'action' } : null
  }
  if (props.driversAxis === 'teammate') {
    if (row.key.startsWith('__null')) return null
    return teammateDrillTarget(
      drillGrants.value,
      {
        id: row.key,
        isActive: dimFact(row.dims, 'teammate_active'),
        // why(rbac): an unconfirmed shadow identity 403s at the destination, so its row is a name, never a link.
        isProvisional: dimFact(row.dims, 'teammate_provisional'),
      },
      drillFrame.value,
    )
  }
  if (props.driversAxis === 'project') {
    return projectDrillTarget(drillGrants.value, row.dims?.project_code ?? null, drillFrame.value)
  }
  return null
}
</script>

<template>
  <div data-testid="scope-regional">
    <header class="flex items-start justify-between gap-4 flex-wrap mb-6">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
          Reporting · Region
        </div>
        <h2 class="text-2xl font-extrabold tracking-[-0.8px] text-carbon mt-0.5">
          {{ report?.region?.displayName ?? 'Region' }}
        </h2>
        <div class="mt-2 flex items-center gap-3 flex-wrap" data-testid="regional-settling">
          <UiRegionSelector
            v-if="showRegionSelector && !drill"
            :model-value="report?.region?.id ?? ''"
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
          <span
            v-if="showRefetchState"
            class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-carbon-3"
            data-testid="regional-refetching"
            role="status"
          >
            <span
              class="inline-block h-1.5 w-1.5 rounded-full bg-brand-harmony animate-pulse"
              aria-hidden="true"
            />
            Updating figures…
          </span>
        </div>
      </div>

      <div class="flex items-start gap-4 flex-wrap min-w-0 max-w-full">
        <LaneToggle :show-caption="false" />
        <DateRangeControl />
      </div>
    </header>

    <nav
      v-if="drill && report"
      class="mb-6 text-[12px] text-carbon-3"
      aria-label="Breadcrumb"
      data-testid="regional-drill-crumb"
    >
      <button type="button" class="hover:text-brand-harmony hover:underline" @click="emit('clearDrill')">
        {{ report.region?.displayName ?? 'Region' }}
      </button>
      <span class="mx-1.5">›</span>
      <span class="text-carbon-1 font-semibold">{{ drill.displayName }}</span>
    </nav>

    <ReportSkeleton v-if="showSkeleton" :kpis="6" />

    <UiFetchErrorBanner v-else-if="showError" :error="error" />

    <ReportEmpty
      v-else-if="isEmpty"
      headline="Nothing to report for this region and period yet."
      sub="As sessions and bills land for the selected range, this regional view fills in."
    />

    <div
      v-else-if="showData && report"
      data-testid="regional-data"
      class="space-y-8 transition-opacity duration-200"
      :class="showRefetchState ? 'opacity-50' : ''"
      :aria-busy="showRefetchState ? 'true' : 'false'"
    >

      <ReportBand data-testid="regional-band-period">
        <p
          class="text-lg leading-snug font-semibold text-carbon"
          data-testid="regional-opening"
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
          <slot name="chargeback-aside" />
        </template>

        <template v-if="!drill">
          <RegionalPracticeRank
            v-if="!isChargeback && report.practices.length"
            :practices="report.practices"
            :placement-href="props.placementHref"
            @select="emit('drill', $event)"
          />
          <RegionalChargebackRank
            v-else-if="isChargeback"
            :rows="report.chargebackByCostCentre"
            :can-fix-homing="props.canFixHoming"
            :can-see-finance="props.canSeeFinance"
          />
        </template>

        <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div class="lg:col-span-2 space-y-4">
            <RegionalTopModels
              :rows="modelDrivers ? modelDrivers.rows : null"
              :lane="modelDrivers?.measureLanes?.rows ?? 'attributed'"
              :chargeback-coverage="modelDrivers?.chargebackCoverage"
              :headline-usd="modelDrivers?.headlineUsd ?? null"
              :billed-lane="modelDrivers?.billedLane"
            />

            <UiCard>
              <div class="text-sm font-semibold text-carbon-1 mb-3">{{ drill ? 'Users' : 'Drivers' }}</div>
              <DriversTable
                v-if="drivers"
                :rows="drivers.rows"
                :headline-usd="drivers.headlineUsd"
                :axis="driversAxis"
                :axis-options="drill ? DRILL_AXIS_OPTIONS : AXIS_OPTIONS"
                :denominator-label="driversDenominator"
                :billed-lane="drivers.billedLane"
                :chargeback-coverage="drivers.chargebackCoverage"
                :axis-note="drivers.axisNote"
                :drillable="driversDrillable"
                :people="drivers.people ?? null"
                :people-search="driversPeopleSearch"
                :loading-more="driversLoadingMore"
                :people-error="driversPeopleError"
                :people-stale="driversPeopleStale"
                :people-reloaded="driversPeopleReloaded"
                @update:axis="emit('update:driversAxis', $event)"
                @update:people-search="emit('update:driversPeopleSearch', $event)"
                @more="emit('driversMore')"
                @retry="emit('driversRetry')"
                @drill="onTableDrill"
              />
              <p v-else class="text-xs text-carbon-3 italic py-8 text-center">Loading drivers…</p>
            </UiCard>
          </div>

          <ConcentrationCohortCard v-if="!isChargeback" :stats="concentration" />
          <UsageOnlyCard v-else-if="isChargeback" title="Spend concentration" :min-height="160" />
        </div>

        <ReportingLineCard
          endpoint="/api/v1/reports/region/reporting-lines"
          :params="exportParams"
          testid="regional-reporting-line"
        />

        <RegionalSignals
          v-if="!isChargeback && report.exceptions.length"
          :exceptions="report.exceptions"
          :velocity-threshold="report.velocityThreshold"
          :drill-grants="drillGrants"
          :drill-frame="drillFrame"
        />
      </ReportBand>

      <ReportBand
        :window-label="rollingWindow"
        :basis="rollingBasis"
        :note="rollingNote"
        data-testid="regional-band-rolling"
      >
        <template v-if="!isChargeback">
          <ActiveUsersTrendCard :active="activeTrend" :window-label="trendWindowLabel ?? windowLabel" />

          <RegionalSpendTrend
            :series="built.series"
            :forecast-from="built.forecastFrom"
            :window-label="trendWindowLabel ?? windowLabel"
          />

          <SpendPerDeveloperCard
            :series="behaviour?.perDeveloper ?? null"
            :window-label="trendWindowLabel ?? windowLabel"
          />

          <SurfaceHeroCard :built="surfaceHero" :window-label="trendWindowLabel ?? windowLabel" />
        </template>
        <template v-else>
          <ChargebackTrendCard
            :series="trend?.chargeSeries ?? []"
            :built="chargebackBuilt"
            :built-weekly="chargebackWeekly"
            :lane-mode="chargebackLaneMode"
            :window-label="trendWindowLabel ?? windowLabel"
          />
        </template>

        <TierExposureCard
          :exposure="behaviour?.exposure ?? null"
          :window-label="trendWindowLabel ?? windowLabel"
        />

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
