<script setup lang="ts">
import { computed } from 'vue'
import { trendAbsentText, trendShape, trendSummary, type PracticeUnit } from '../../utils/finops-practice'

const props = defineProps<{
  weeks: string[]
  points: (number | null)[]
  unit: PracticeUnit
  colour: string
  weeksPending: number
}>()

const BOX = { width: 108, height: 32, pad: 4 }

const summary = computed(() => trendSummary(props.weeks, props.points, props.unit))
const shape = computed(() => trendShape(props.weeks, props.points, props.unit, BOX))
</script>

<template>
  <svg
    v-if="summary"
    :viewBox="`0 0 ${BOX.width} ${BOX.height}`"
    :width="BOX.width"
    :height="BOX.height"
    class="block shrink-0 max-w-full"
    role="img"
    :aria-label="summary"
    data-testid="practice-trend"
  >
    <polyline v-for="(l, i) in shape.lines" :key="`line-${i}`" :points="l" fill="none" :stroke="colour" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" data-testid="practice-trend-line" />
    <circle v-for="(d, i) in shape.dots" :key="`dot-${i}`" :cx="d.x" :cy="d.y" r="3" :fill="colour" data-testid="practice-trend-dot" />
  </svg>
  <p v-else class="m-0 text-xs text-carbon-2" data-testid="practice-trend-none">{{ trendAbsentText(weeksPending) }}</p>
</template>
