<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import ModelSplitPanel from '../ModelSplitPanel.vue'
import { chargebackScopeClause } from '#shared/reports/types'
import type {
  BilledLaneMeta,
  ChargebackCoverage,
  DriverRow,
  MeasureLane,
} from '#shared/reports/types'

const props = withDefaults(
  defineProps<{
    rows: DriverRow[] | null
    lane?: MeasureLane
    chargebackCoverage?: ChargebackCoverage
    headlineUsd?: number | null
    billedLane?: BilledLaneMeta
  }>(),
  {
    lane: 'attributed',
    chargebackCoverage: undefined,
    headlineUsd: null,
    billedLane: undefined,
  },
)

const scopeClause = computed(() => chargebackScopeClause(props.chargebackCoverage))
const caption = computed(() =>
  props.lane === 'billed'
    ? `Model spend across the region · billed lane, per the provider${scopeClause.value ? ` · ${scopeClause.value}` : ''}`
    : 'Model spend across the region · attributed usage lane',
)
const gaps = computed(() => props.chargebackCoverage?.gaps ?? [])
</script>

<template>
  <UiCard data-testid="regional-top-models">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Top models</div>
      <div class="text-[11px] text-carbon-3" data-testid="regional-top-models-lane">{{ caption }}</div>
    </div>
    <div
      v-if="gaps.length"
      class="mt-3 rounded-md border border-calm-2 bg-calm-1/50 px-3 py-2"
      data-testid="regional-top-models-gaps"
      role="note"
    >
      <p v-for="(g, i) in gaps" :key="i" class="text-[11px] leading-snug text-carbon-2">
        {{ g.reason }}
      </p>
    </div>
    <div class="mt-3">
      <ModelSplitPanel
        :rows="rows"
        :denominator-usd="headlineUsd"
        :lane="lane"
        :billed-lane="billedLane"
        :top-n="10"
      />
    </div>
  </UiCard>
</template>
