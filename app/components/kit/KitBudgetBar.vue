<script setup lang="ts">
import { computed } from 'vue'
import KitAtLeast from './KitAtLeast.vue'
import { hatch, kitFloorUsd, kitUsd } from './format'

const props = withDefaults(
  defineProps<{
    used: number
    budget: number | null
    forecast?: number | null
    atLeast?: boolean
    budgetLabel?: string
    small?: boolean
    note?: string
    // why(invariant): a second card's small bar carries its own heading on the number's line.
    heading?: string
  }>(),
  { forecast: null, atLeast: false, budgetLabel: 'Budget', small: false, note: undefined, heading: undefined },
)

const budget = computed(() => (props.budget !== null && props.budget >= 0 ? props.budget : null))
const over = computed(() => (budget.value === null ? 0 : props.used - budget.value))
const scale = computed(() => Math.max(budget.value ?? 0, props.used, props.forecast ?? 0) || 1)
const pct = (v: number) => (v / scale.value) * 100
const at = computed(() => (budget.value === null ? 100 : pct(budget.value)))
const ahead = computed(() => (props.forecast !== null && props.forecast > props.used ? pct(props.forecast - props.used) : 0))
const aheadFill = computed(() =>
  budget.value !== null && (props.forecast ?? 0) > budget.value
    ? hatch('var(--over-hatch)', 'var(--over-hatch-bg)')
    : hatch('var(--use-hatch)', 'var(--use-hatch-bg)'),
)
const noPrice = computed(() => props.atLeast && props.used <= 0)
const sentence = computed(() =>
  [
    noPrice.value ? 'No price yet' : `Used ${props.atLeast ? `at least ${kitFloorUsd(props.used)}` : kitUsd(props.used)}`,
    budget.value === null ? 'no budget' : `${props.budgetLabel.toLowerCase()} ${kitUsd(budget.value)}`,
    ...(props.forecast === null ? [] : [`heading for ${kitUsd(props.forecast)} by month end`]),
  ].join(', '),
)
</script>

<template>
  <div class="flex min-w-0 flex-col tabular-nums">
    <div class="flex flex-wrap items-baseline gap-x-3">
      <h2 v-if="heading" class="mr-auto text-[15px] font-bold text-carbon">{{ heading }}</h2>
      <div class="font-bold leading-tight tracking-tight" :class="small ? 'text-xl' : 'text-[2.15rem]'">
        <span v-if="noPrice">No price yet</span>
        <template v-else>{{ atLeast ? kitFloorUsd(used) : kitUsd(used) }}<KitAtLeast v-if="atLeast" /></template>
      </div>
      <div v-if="budget !== null" class="text-sm font-semibold" :class="over > 0 ? 'text-rag-red' : atLeast ? 'text-carbon-3' : 'text-rag-green'">
        {{ over > 0 ? `${kitUsd(over)} over` : `${atLeast ? 'up to ' : ''}${kitUsd(-over)} left` }}
      </div>
      <div v-else class="text-sm text-carbon-3">No budget</div>
    </div>
    <template v-if="budget !== null">
      <div class="relative mb-2 mt-9 h-3 rounded-md bg-track" role="img" :aria-label="sentence">
        <span class="absolute inset-y-0 left-0 rounded-l-md bg-use" :style="{ width: `${pct(Math.min(used, budget))}%` }" />
        <span v-if="over > 0" class="absolute inset-y-0 bg-over" :style="{ left: `${at}%`, width: `${pct(over)}%` }" />
        <span v-if="ahead > 0" data-testid="month-end" class="absolute inset-y-0" :style="{ left: `${pct(used)}%`, width: `${ahead}%`, background: aheadFill }" />
        <span class="absolute -inset-y-1 -ml-px w-0.5 bg-carbon" :style="{ left: `${at}%` }" />
        <span
          class="absolute -top-7 whitespace-nowrap text-[13px] font-semibold"
          :style="{ right: `${100 - at}%`, transform: at > 35 && at < 85 ? 'translateX(38%)' : at <= 35 ? 'translateX(100%)' : undefined }"
          aria-hidden="true"
          >{{ budgetLabel }} {{ kitUsd(budget) }}</span
        >
      </div>
      <div class="flex justify-between gap-3 text-[13px] text-carbon-3">
        <span>$0</span>
        <span v-if="forecast !== null">Month end about <b>{{ kitUsd(forecast) }}</b></span>
        <span v-else-if="note">{{ note }}</span>
      </div>
    </template>
  </div>
</template>
