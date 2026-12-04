<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import DriversTable, { type AxisOption } from '../DriversTable.vue'
import {
  projectDrillTarget,
  dimFact, teammateDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
  type DrillTarget,
} from '../drill-contract'
import { BUDGET_LABEL } from '#shared/reports/vocabulary'
import { SPLIT_AXES, SPLIT_AXIS_LABELS } from '#shared/reports/split-axes'
import { chargebackScopeClause } from '#shared/reports/types'
import type { ReportLane } from '../../../composables/useReportState'
import type { DriverRow } from '#shared/reports/types'
import type { AcrossDriversResp } from './across-view-types'

const props = withDefaults(
  defineProps<{
    drivers: AcrossDriversResp | null
    axis: string
    lane?: ReportLane
    periodLabel?: string
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    peopleSearch?: string
    peopleLoadingMore?: boolean
    peopleError?: boolean
    peopleStale?: boolean
    peopleReloaded?: boolean
  }>(),
  {
    peopleSearch: '',
    peopleLoadingMore: false,
    peopleError: false,
    peopleStale: false,
    peopleReloaded: false,
    lane: 'usage',
    periodLabel: 'Spend',
    drillGrants: () => NO_DRILL_GRANTS,
    drillWindow: () => ({}),
  },
)

const emit = defineEmits<{
  'update:axis': [axis: string]
  'update:peopleSearch': [q: string]
  peopleMore: []
  peopleRetry: []
}>()

const drillGrants = computed(() => props.drillGrants)
const drillFrame = computed<DrillFrame>(() => ({ ...props.drillWindow, src: 'across' }))
function driversDrillable(row: DriverRow): DrillTarget | null {
  if (props.axis === 'teammate') {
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
  if (props.axis === 'project') {
    return projectDrillTarget(drillGrants.value, row.dims?.project_code ?? null, drillFrame.value)
  }
  return null
}

const AXIS_OPTIONS: AxisOption[] = [
  { value: 'project', label: BUDGET_LABEL },
  { value: 'practice', label: 'Practice' },
  { value: 'teammate', label: 'Teammate' },
  { value: 'surface', label: 'Surface' },
  ...SPLIT_AXES.map((value) => ({ value, label: SPLIT_AXIS_LABELS[value] })),
]

const rowsLane = computed(() => props.drivers?.measureLanes?.rows ?? 'attributed')
const isBilled = computed(() => rowsLane.value === 'billed')
const laneDiverges = computed(() => props.lane === 'chargeback' && !isBilled.value)

const scopeClause = computed(() => chargebackScopeClause(props.drivers?.chargebackCoverage))
const denominatorLabel = computed(() =>
  isBilled.value
    ? `company billed spend${scopeClause.value ? ` — ${scopeClause.value}` : ''}`
    : 'company usage',
)
const laneWord = computed(() => (isBilled.value ? 'billed' : 'attributed'))
const headerNote = computed(
  () =>
    `What is driving whole-company spend on the ${laneWord.value} lane${
      isBilled.value && scopeClause.value ? ` · ${scopeClause.value}` : ''
    }.`,
)
const sumBackNote = computed(() =>
  laneDiverges.value
    ? `This pivot answers on the ${laneWord.value} lane and sums to its own total, not to the billed headline.`
    : "Every pivot sums to that lane's total.",
)

</script>

<template>
  <UiCard data-testid="across-drivers-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Top drivers</div>
      <div class="text-[11px] text-carbon-3" data-testid="across-drivers-lane">{{ headerNote }}</div>
    </div>
    <p class="text-[11px] text-carbon-3 mb-3" data-testid="across-drivers-sumback-note">
      {{ sumBackNote }}
    </p>

    <DriversTable
      v-if="drivers"
      :rows="drivers.rows"
      :headline-usd="drivers.headlineUsd"
      :axis="axis"
      :axis-options="AXIS_OPTIONS"
      :denominator-label="denominatorLabel"
      :value-column-label="periodLabel"
      :billed-lane="drivers.billedLane"
      :chargeback-coverage="drivers.chargebackCoverage"
      :axis-note="drivers.axisNote"
      :drillable="driversDrillable"
      :people="drivers.people ?? null"
      :people-search="peopleSearch"
      :loading-more="peopleLoadingMore"
      :people-error="peopleError"
      :people-stale="peopleStale"
      :people-reloaded="peopleReloaded"
      @update:axis="emit('update:axis', $event)"
      @update:people-search="emit('update:peopleSearch', $event)"
      @more="emit('peopleMore')"
      @retry="emit('peopleRetry')"
    />
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center">Loading drivers…</p>
  </UiCard>
</template>
