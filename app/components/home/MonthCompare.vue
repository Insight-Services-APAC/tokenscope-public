<script setup lang="ts">
import { computed } from 'vue'
import KitCard from '../kit/KitCard.vue'
import KitMonthLine from '../kit/KitMonthLine.vue'
import { monthLongWords } from '#shared/format/month-words'
import { cubeTotal } from '#shared/usage/cube'
import type { MyMonthResponse } from '#shared/schemas/my-month'
import { monthChange } from '../usage/month-change'

const props = defineProps<{
  data: MyMonthResponse
  budget: number | null
  daysInMonth: number
  forecast: number | null
  atLeast: boolean
  // why(invariant): usage is missing from this month in particular, so a comparison can only say "at least".
  short: boolean
}>()

const total = computed(() => cubeTotal(props.data.cube))
const partialLast = computed(() => props.data.cube.partial !== null && props.data.cube.partial === props.data.cube.points.at(-1))
const floor = computed(() => total.value.at_least || props.short)

// why(invariant): both months are compared over the same settled days; the day still filling would read as a fall.
const compared = computed(() => {
  const previous = props.data.previous
  if (!previous) return 'My first month'
  // why(invariant): a shorter month before caps the days, so 29 days are never held against 28.
  const days = Math.min(props.data.cube.points.filter((p) => p !== props.data.cube.partial).length, previous.days.length)
  const sum = (xs: readonly number[]) => xs.slice(0, days).reduce((a, x) => a + x, 0)
  const then = sum(previous.days)
  if (days === 0 || then <= 0 || previous.at_least) return null
  return monthChange(sum(total.value.series), then, `${monthLongWords(previous.month)} by day ${days}`, floor.value)
})
</script>

<template>
  <KitCard title="This month against last" data-testid="month-compare">
    <template #actions>
      <span v-if="compared" class="text-sm font-semibold text-carbon-2" data-testid="compared">{{ compared }}</span>
    </template>
    <KitMonthLine
      class="flex-1"
      :month="data.month"
      :days="total.series"
      :days-in-month="daysInMonth"
      :partial-last="partialLast"
      :forecast="forecast"
      :budget="budget"
      :previous="data.previous?.days ?? null"
      :previous-at-least="data.previous?.at_least ?? false"
      :at-least="total.at_least || atLeast"
    />
  </KitCard>
</template>
