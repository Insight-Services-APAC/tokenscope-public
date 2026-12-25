<script setup lang="ts">
import { CODEX_LABEL, CODEX_TOOL } from '#shared/usage/openai-surface'
import { computed } from 'vue'
import InfoDot from '../../ui/InfoDot.vue'
import DriversTable from '../DriversTable.vue'
import ReportingLineCard from '../ReportingLineCard.vue'
import {
  projectDrillTarget,
  dimFact, teammateDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
  type DrillTarget,
} from '../drill-contract'
import ExportCsvButton from '../ExportCsvButton.vue'
import PrintButton from '../PrintButton.vue'
import CcOverSoftCap from './CcOverSoftCap.vue'
import CcChargeParts from './CcChargeParts.vue'
import CcPeopleBreakdownCard from './CcPeopleBreakdownCard.vue'
import TierExposureCard from '../TierExposureCard.vue'
import { fmtUsd } from '../../../composables/useFormat'
import { chargeText } from '../charge-text'
import { codexUsdText } from '../../ai-budget/view-state'
import { BUDGET_LABEL, BUDGET_LABEL_PLURAL, BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { SPLIT_AXES, SPLIT_AXIS_LABELS, splitAxisGapReason, type SplitAxis } from '#shared/reports/split-axes'
import type { ChargebackCoverage, DriverRow, OverSoftCapGroup, OverSoftCapRow } from '#shared/reports/types'
import type { CostCentreDrill } from './cost-centre-view-types'
import type { PagedPeople, PagedPeopleOf } from '../../../composables/usePagedPeople'

const props = withDefaults(
  defineProps<{
  drill: CostCentreDrill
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
  lane?: 'usage' | 'chargeback'
  pagedPeople?: PagedPeople
  pagedOverSoftCap?: Record<OverSoftCapGroup, PagedPeopleOf<OverSoftCapRow>>
  }>(),
  {
    overSoftCapExportParams: undefined,
    overSoftCapExportFilename: undefined,
    splitAxis: SPLIT_AXES[0],
    splitExportParams: undefined,
    splitExportFilename: undefined,
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
    lane: 'usage',
    pagedPeople: undefined,
    pagedOverSoftCap: undefined,
  },
)

const emit = defineEmits<{
  'update:split': [axis: string]
}>()

const chargebackLens = computed(() => props.lane === 'chargeback')

const SPLIT_OPTIONS = SPLIT_AXES.map((value) => ({ value, label: SPLIT_AXIS_LABELS[value] }))
const split = computed(() => props.drill.splits?.[props.splitAxis] ?? null)
// why(invariant): there is no chargeback grain below the unit, so in that lens the split says outright that it is attributed usage and does not add up to the charge.
const splitCoverage = computed<ChargebackCoverage | undefined>(() =>
  chargebackLens.value
    ? { providers: [], gaps: [{ provider: null, reason: splitAxisGapReason(props.splitAxis) }] }
    : undefined,
)

const peopleRows = computed(() => props.pagedPeople?.rows.value ?? props.drill.people.rows)
const peopleMeta = computed(() => props.pagedPeople?.meta.value ?? props.drill.people.people ?? null)
const peopleHeadline = computed(() => peopleMeta.value?.totalUsd ?? props.drill.people.headlineUsd)
function onPeopleSearch(q: string): void {
  props.pagedPeople?.setSearch(q)
}

const drillGrants = computed(() => props.drillGrants)
const drillFrame = computed<DrillFrame>(() => ({
  ...props.drillWindow,
  src: `cc:${props.drill.cc.id}`,
}))
function budgetsDrillable(row: DriverRow): DrillTarget | null {
  return projectDrillTarget(drillGrants.value, row.dims?.project_code ?? null, drillFrame.value)
}
function peopleDrillable(row: DriverRow): DrillTarget | null {
  if (row.key.startsWith('__null')) return null
  return teammateDrillTarget(
    drillGrants.value,
    {
      id: row.key,
      isActive: dimFact(row.dims, 'teammate_active'),
      isProvisional: dimFact(row.dims, 'teammate_provisional'),
    },
    drillFrame.value,
  )
}
const windowLabel = computed(() =>
  props.drill.meta.range
    ? `${props.drill.meta.range.from} → ${props.drill.meta.range.to}`
    : props.drill.meta.month,
)

const VENDOR_BAR_COLOR: Record<string, string> = {
  'claude-code': 'var(--lane-claude)',
  'copilot-cli': 'var(--lane-copilot)',
  [CODEX_TOOL]: 'var(--lane-openai)',
  'other': 'var(--lane-other)',
}
function vendorPct(value: number): number {
  const total = vendorSlices.value.reduce((a, s) => a + s.value, 0)
  return total > 0 ? (value / total) * 100 : 0
}

const vendorSlices = computed(() => {
  const v = props.drill.vendor
  return [
    { name: 'Anthropic', key: 'claude-code', value: v.claudeUsd },
    { name: 'GitHub Copilot', key: 'copilot-cli', value: v.copilotUsd },
    { name: CODEX_LABEL, key: CODEX_TOOL, value: v.codexUsd },
    { name: 'Other', key: 'other', value: v.otherUsd },
  ].filter((s) => s.value > 0)
})

const hasAllocation = computed(() => props.drill.allocationUsd > 0)

const zeroBurnTagged = computed(() => hasAllocation.value && props.drill.burnUsd === 0)
</script>

<template>
  <div data-testid="cc-drill-data" class="space-y-6">
    <nav class="text-[12px] text-carbon-3" aria-label="Breadcrumb" data-testid="cc-drill-crumb">
      <span class="font-semibold">{{ BU_LABEL_PLURAL }}</span>
      <span class="mx-1.5">›</span>
      <span class="text-carbon-1 font-semibold">{{ drill.cc.displayName }}</span>
      <span class="text-carbon-3"> · {{ drill.cc.regionCode.toUpperCase() }}</span>
    </nav>

    <p class="text-[11px] text-carbon-3 italic" data-testid="cc-drill-lane-note">
      Burn = usage <span class="font-semibold not-italic">homed to this {{ BU_LABEL }}</span> —
      <span class="font-semibold not-italic">not</span> a person's total usage.
      <span v-if="chargebackLens" data-testid="cc-drill-lane-mismatch">
        The headline above is what this {{ BU_LABEL }} is
        <span class="font-semibold not-italic">charged</span>; the tables below
        stay on <span class="font-semibold not-italic">attributed usage</span>,
        because there is no chargeback breakdown of who drove a charge. They do not
        add up to it, and are not meant to.
      </span>
    </p>

    <div
      class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] px-5 py-4 flex flex-col gap-1.5 min-w-0"
      data-testid="cc-burn-headline"
    >
      <span class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3">
        {{ chargebackLens ? 'Charged' : 'Burn' }}
      </span>
      <span
        class="text-[26px] leading-none font-bold tracking-[-0.5px] tabular-nums text-carbon"
        :data-testid="chargebackLens ? 'cc-charge-figure' : 'cc-burn-figure'"
      >
        {{ chargebackLens ? chargeText(drill.chargeUsd, drill.chargeIncomplete) : codexUsdText(drill.burnUsd, drill.burnLowerBound === true) }}
      </span>
      <CcChargeParts v-if="chargebackLens" :drill="drill" />
      <span
        v-if="chargebackLens && drill.copilotChargebackPartialMonth"
        class="text-[12px] text-carbon-2"
        data-testid="cc-charge-partial-month"
      >
        {{ drill.kpis.openaiChargeableUsd === undefined ? 'Anthropic charge' : 'Anthropic and OpenAI charges' }} only — Copilot's pooled charge is monthly, so any share of
        it is excluded over a partial-month range.
      </span>
      <span v-if="hasAllocation" class="text-[12px] text-carbon-2">
        of <span class="font-semibold tabular-nums">{{ fmtUsd(drill.allocationUsd) }}</span>
        allocated — <span class="italic">derived</span>, the roll-up of this {{ BU_LABEL }}'s
        {{ BUDGET_LABEL_PLURAL.toLowerCase() }}
      </span>
      <span v-else class="text-[12px] text-carbon-3">no budget set for this {{ BU_LABEL }}</span>
      <span v-if="zeroBurnTagged" class="text-[11px] text-carbon-3 italic" data-testid="cc-drill-no-tagged">
        no tagged usage — burn counts only project-tagged usage
      </span>
    </div>

    <CcOverSoftCap
      :data="drill.overSoftCap"
      :export-params="overSoftCapExportParams"
      :export-filename="overSoftCapExportFilename"
      :drill-grants="props.drillGrants"
      :drill-frame="drillFrame"
      :paged="props.pagedOverSoftCap"
    />

    <CcPeopleBreakdownCard
      v-if="drill.peopleUsage && !chargebackLens"
      :unit="drill.cc"
      :people="drill.peopleUsage"
      :period-label="windowLabel"
    />

    <section
      v-if="vendorSlices.length"
      class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-5"
      data-testid="cc-drill-vendor-split"
    >
      <div class="flex items-baseline gap-2">
        <div class="text-sm font-semibold text-carbon-1">Burn by vendor</div>
        <InfoDot label="About burn by vendor">
          This is the attributed-usage burn, never the billed chargeback figure. Copilot
          pooled usage carries no {{ BU_LABEL }}, so it is outside this burn — a
          reader can see that money elsewhere and cannot find it here.
          <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
        </InfoDot>
      </div>
      <div class="mt-3 flex h-[18px] w-full overflow-hidden rounded" data-testid="cc-drill-vendor-bar">
        <i
          v-for="s in vendorSlices"
          :key="s.key"
          class="block h-full"
          :style="{ width: vendorPct(s.value) + '%', background: VENDOR_BAR_COLOR[s.key] }"
          :title="`${s.name} ${fmtUsd(s.value)}`"
        />
      </div>
      <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-carbon-2 tabular-nums">
        <span v-for="s in vendorSlices" :key="s.key" class="inline-flex items-center gap-1.5">
          <span class="inline-block h-2 w-2 rounded-[2px]" :style="{ background: VENDOR_BAR_COLOR[s.key] }" />
          {{ s.name }} {{ codexUsdText(s.value, drill.burnLowerBound === true) }}<template v-if="!drill.burnLowerBound"> · {{ Math.round(vendorPct(s.value)) }}%</template>
        </span>
      </div>
    </section>

    <div class="grid gap-5 lg:grid-cols-2 items-start" data-testid="cc-drill-heroes">
      <section
        class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-5 space-y-4 min-w-0"
        data-testid="cc-hero-budgets"
      >
        <div class="flex items-baseline gap-2">
          <div class="text-sm font-semibold text-carbon-1">{{ BUDGET_LABEL_PLURAL }}</div>
          <InfoDot :label="`About ${BUDGET_LABEL_PLURAL.toLowerCase()}`">
            <span data-testid="cc-hero-budgets-note">
              Every {{ BUDGET_LABEL.toLowerCase() }} this {{ BU_LABEL }} owns that carried spend,
              against its own allocation — each budget's spend, for the budgets
              <span class="font-semibold">this {{ BU_LABEL }} owns</span>.
            </span>
            <span class="mt-1.5 block" data-testid="cc-drill-project-axis-note">
              {{ BUDGET_LABEL_PLURAL }} total {{ fmtUsd(drill.budgets.headlineUsd) }} on their own
              denominator — the {{ codexUsdText(drill.burnUsd, drill.burnLowerBound === true) }} burn above is not meant to match it.
            </span>
          </InfoDot>
        </div>
        <DriversTable
          :rows="drill.budgets.rows"
          :headline-usd="drill.budgets.headlineUsd"
          sumback-label="these projects' own totals"
          :denominator-label="drill.budgets.denominatorLabel"
          :label-column-label="BUDGET_LABEL"
          :value-column-label="windowLabel"
          :drillable="budgetsDrillable"
        />
        <div class="flex justify-end gap-2 print:hidden">
          <PrintButton />
          <ExportCsvButton
            endpoint="/api/v1/reports/export"
            :params="budgetsExportParams"
            :filename="budgetsExportFilename"
          />
        </div>
      </section>

      <section
        class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-5 space-y-4 min-w-0"
        data-testid="cc-hero-people"
      >
        <div class="flex items-baseline gap-2">
          <div class="text-sm font-semibold text-carbon-1">People</div>
          <InfoDot label="About people">
            <span data-testid="cc-hero-people-note">
              Everyone whose spend homed to this {{ BU_LABEL }} — each person's spend
              <span class="font-semibold">homed to this {{ BU_LABEL }}</span>, not their total usage.
            </span>
          </InfoDot>
        </div>
        <DriversTable
          :rows="peopleRows"
          :headline-usd="peopleHeadline"
          :sumback-label="drill.people.denominatorLabel"
          :denominator-label="drill.people.denominatorLabel"
          label-column-label="Person"
          :value-column-label="windowLabel"
          :drillable="peopleDrillable"
          :people="peopleMeta"
          :people-search="pagedPeople?.search.value ?? ''"
          :loading-more="pagedPeople?.loadingMore.value ?? false"
          :people-error="!!pagedPeople?.error.value"
          :people-stale="pagedPeople?.searchPending.value ?? false"
          :people-reloaded="pagedPeople?.reloaded.value ?? false"
          @update:people-search="onPeopleSearch"
          @more="pagedPeople?.loadMore()"
          @retry="pagedPeople?.retry()"
        />
        <div class="flex justify-end print:hidden">
          <ExportCsvButton
            endpoint="/api/v1/reports/export"
            :params="peopleExportParams"
            :filename="peopleExportFilename"
          />
        </div>
      </section>
    </div>

    <section
      v-if="split"
      class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] p-5 space-y-4 min-w-0"
      data-testid="cc-hero-split"
    >
      <div class="text-sm font-semibold text-carbon-1">Burn split</div>
      <DriversTable
        :rows="split.rows"
        :headline-usd="split.headlineUsd"
        :axis="splitAxis"
        :axis-options="SPLIT_OPTIONS"
        :sumback-label="`this ${BU_LABEL}'s burn`"
        :denominator-label="split.denominatorLabel"
        :value-column-label="windowLabel"
        :axis-note="split.axisNote"
        :chargeback-coverage="splitCoverage"
        @update:axis="emit('update:split', $event)"
      />
      <div class="flex justify-end print:hidden">
        <ExportCsvButton
          v-if="splitExportParams && splitExportFilename"
          endpoint="/api/v1/reports/export"
          :params="splitExportParams"
          :filename="splitExportFilename"
        />
      </div>
    </section>

    <ReportingLineCard
      :endpoint="`/api/v1/reports/cost-centres/${drill.cc.id}/reporting-lines`"
      :params="{ month: drillWindow.month ?? undefined, from: drillWindow.from ?? undefined, to: drillWindow.to ?? undefined, lane: lane }"
      :window-label="windowLabel"
      testid="cc-reporting-line"
    />

    <TierExposureCard
      v-if="chargebackLens"
      :exposure="drill.exposure"
      :window-label="windowLabel"
      data-testid="cc-tier-exposure"
    />
  </div>
</template>
