<script setup lang="ts">
import type { PracticeTrend as TrendFigure } from '#shared/finops/practice'
import UiCard from '../ui/Card.vue'
import PracticeChange from './PracticeChange.vue'
import PracticeTrend from './PracticeTrend.vue'
import { practiceValue, type PracticeUnit } from '../../utils/finops-practice'

defineProps<{
  label: string
  figure: TrendFigure & { lowerBound?: boolean }
  unit: PracticeUnit
  weeks: string[]
  weeksPending: number
  note?: string
}>()
</script>

<template>
  <UiCard class="!px-5 !py-4">
    <h2 class="text-[11px] leading-5 font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">{{ label }}</h2>
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 mt-1.5">
      <p class="text-[28px] leading-8 font-bold text-carbon m-0 tabular-nums"><span v-if="figure.lowerBound && figure.value !== null" class="text-sm font-semibold text-carbon-2">at least </span>{{ figure.value !== null ? practiceValue(unit, figure.value) : figure.lowerBound ? 'Unknown' : 'No data' }}</p>
      <PracticeTrend v-if="figure.value !== null && !figure.lowerBound" :weeks="weeks" :points="figure.points" :unit="unit" :weeks-pending="weeksPending" colour="var(--brand-harmony)" />
    </div>
    <PracticeChange v-if="figure.value !== null" :value="figure.value" :change="figure.change" :unit="unit" better="down" />
    <p v-if="figure.lowerBound" class="text-xs text-carbon-2 m-0" data-testid="practice-floor">Some usage has no price yet, so the change over time is not shown.</p>
    <p v-if="note" class="text-xs text-carbon-2 m-0">{{ note }}</p>
  </UiCard>
</template>
