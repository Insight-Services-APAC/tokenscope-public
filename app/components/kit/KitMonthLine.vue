<script setup lang="ts">
import { computed } from 'vue'
import KitHover from './KitHover.vue'
import { kitFloorUsd, kitPoint, kitUsd, pointName } from './format'
import { MONTH_HEIGHT, MONTH_WIDTH, monthLineGeometry } from './month-geometry'
import { monthLongWords } from '#shared/format/month-words'

const props = withDefaults(
  defineProps<{
    month: string
    days: readonly number[]
    daysInMonth: number
    partialLast?: boolean
    forecast?: number | null
    budget?: number | null
    budgetLabel?: string
    previous?: readonly number[] | null
    atLeast?: boolean
    previousAtLeast?: boolean
    // why(invariant): the small form on a card: no money axis, the budget line says its own amount.
    compact?: boolean
  }>(),
  { partialLast: false, forecast: null, budget: null, budgetLabel: 'Budget', previous: null, atLeast: false, previousAtLeast: false, compact: false },
)

const g = computed(() => monthLineGeometry(props))
const spent = computed(() => g.value.total.at(-1) ?? 0)
const monthName = computed(() => monthLongWords(props.month))
const previousName = computed(() => {
  const [y, m] = props.month.split('-').map(Number)
  return monthLongWords(`${m === 1 ? y! - 1 : y}-${String(m === 1 ? 12 : m! - 1).padStart(2, '0')}`)
})
const pastText = (usd: number) => kitPoint(usd, props.previousAtLeast)
const heading = computed(() => props.forecast !== null && props.budget !== null && props.forecast > props.budget)
const line = computed(() => (g.value.total.length ? `M0,${MONTH_HEIGHT} ${g.value.total.map((usd, i) => `L${((g.value.xPct(i + 1) / 100) * MONTH_WIDTH).toFixed(1)},${((g.value.yPct(usd) / 100) * MONTH_HEIGHT).toFixed(1)}`).join(' ')}` : ''))
const sentence = computed(() =>
  [
    props.atLeast && spent.value < 0.01 ? `No price yet for ${monthName.value}` : `${props.atLeast ? `At least ${kitFloorUsd(spent.value)}` : kitUsd(spent.value)} so far in ${monthName.value}`,
    ...(props.forecast === null ? [] : [`heading for ${kitUsd(props.forecast)} by month end`]),
    ...(props.budget === null ? [] : [`${props.budgetLabel.toLowerCase()} ${kitUsd(props.budget)}`]),
    ...(g.value.past.length ? [`${previousName.value} came to ${pastText(g.value.past.at(-1)!)}`] : []),
  ].join(', '),
)
const lines = computed(() =>
  Array.from({ length: props.daysInMonth }, (_, i) => {
    const day = pointName(`${props.month}-${String(i + 1).padStart(2, '0')}`)
    const now = g.value.total[i]
    const then = g.value.past[i]
    return [
      now === undefined ? day : `${day}: ${kitPoint(now, props.atLeast)}${props.partialLast && i === g.value.total.length - 1 ? ' so far' : ''}`,
      ...(then === undefined ? [] : [`${previousName.value} by then: ${pastText(then)}`]),
    ]
  }),
)
// why(invariant): the two end labels are stacked, never drawn over each other, when the lines finish close together.
const ends = computed(() => {
  const now = props.forecast === null ? null : g.value.yPct(props.forecast)
  const last = g.value.past.at(-1)
  let then = last === undefined ? null : g.value.yPct(last)
  if (now !== null && then !== null && Math.abs(then - now) < 10) then = now + (then < now ? -10 : 10)
  return { now, then }
})
// why(invariant): a line at the top of a small chart has its label under it, clear of the card's own figure.
const labelUnder = computed(() => props.compact && g.value.budgetY !== null && g.value.budgetY < MONTH_HEIGHT * 0.2)
const TICK_ROOM = 4
// why(invariant): today is the last day drawn; it is added to the axis, and takes the place of a tick it would collide with.
const today = computed(() => (props.days.length > 0 && props.days.length < props.daysInMonth ? props.days.length : null))
const xTicks = computed(() => {
  const base = props.compact ? [1, 15, props.daysInMonth] : [1, 8, 15, 22, props.daysInMonth]
  const t = today.value
  return t === null ? base : [...base.filter((d) => Math.abs(d - t) >= TICK_ROOM), t].sort((a, b) => a - b)
})
</script>

<template>
  <figure class="flex min-w-0 flex-col tabular-nums" role="group" :aria-label="sentence">
    <div class="grid gap-x-2 pt-3" :class="compact ? 'grid-cols-[minmax(0,1fr)_3.5rem]' : 'flex-1 grid-cols-[2.8rem_minmax(0,1fr)_5rem] grid-rows-[minmax(12rem,1fr)_auto]'">
      <div v-if="!compact" class="relative text-right text-xs font-semibold text-carbon-3" aria-hidden="true">
        <span v-for="t in g.ticks" :key="t.value" class="absolute right-0 -translate-y-1/2" :style="{ top: `${(t.y / MONTH_HEIGHT) * 100}%` }">{{ kitUsd(t.value) }}</span>
      </div>
      <div class="relative" :class="compact ? 'h-24' : ''">
        <svg :viewBox="`0 0 ${MONTH_WIDTH} ${MONTH_HEIGHT}`" preserveAspectRatio="none" class="absolute inset-0 h-full w-full overflow-visible" fill="none" aria-hidden="true">
          <template v-if="!compact"><line v-for="t in g.ticks" :key="t.value" x1="0" :x2="MONTH_WIDTH" :y1="t.y" :y2="t.y" class="stroke-calm-2" vector-effect="non-scaling-stroke" /></template>
          <line v-else x1="0" :x2="MONTH_WIDTH" :y1="MONTH_HEIGHT" :y2="MONTH_HEIGHT" class="stroke-rule" vector-effect="non-scaling-stroke" />
          <path v-if="g.previousPath" data-testid="previous" :d="g.previousPath" class="stroke-line-past" stroke-width="1.75" vector-effect="non-scaling-stroke" />
          <line v-if="g.budgetY !== null" data-testid="budget" x1="0" :x2="MONTH_WIDTH" :y1="g.budgetY" :y2="g.budgetY" class="stroke-carbon-3" vector-effect="non-scaling-stroke" />
          <path v-if="line" :d="`${line} L${g.todayX},${MONTH_HEIGHT} Z`" class="fill-use" opacity="0.08" />
          <path v-if="g.settledPath" data-testid="spent" :d="g.settledPath" class="stroke-use" stroke-width="2.25" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
          <path v-if="g.partialPath" data-testid="so-far" :d="g.partialPath" class="stroke-use" stroke-width="2.25" stroke-dasharray="2 3" vector-effect="non-scaling-stroke" />
          <path v-if="g.forecastPath" data-testid="forecast" :d="g.forecastPath" :class="heading ? 'stroke-heading' : 'stroke-use'" stroke-width="2" stroke-dasharray="3 6" stroke-linecap="round" vector-effect="non-scaling-stroke" />
        </svg>
        <span
          v-if="days.length"
          class="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-use ring-2 ring-white"
          :style="{ left: `${g.xPct(days.length)}%`, top: `${g.yPct(spent)}%` }"
        />
        <span v-if="budget !== null && g.budgetY !== null" class="pointer-events-none absolute left-1 text-xs font-semibold" :class="labelUnder ? '' : '-translate-y-full'" :style="{ top: `${(g.budgetY / MONTH_HEIGHT) * 100}%` }" aria-hidden="true">{{ budgetLabel }} {{ kitUsd(budget) }}</span>
        <!-- why(invariant): a small line sits inside a card that is one keyboard stop, so it has none of its own. -->
        <KitHover v-if="!compact" :lines="lines" along="line" />
      </div>
      <div class="relative text-xs font-semibold" :class="compact ? 'h-24' : ''" aria-hidden="true">
        <span v-if="forecast !== null" class="absolute left-0 -translate-y-1/2 whitespace-nowrap" :style="{ top: `${ends.now}%` }">{{ kitUsd(forecast) }}</span>
        <span v-if="g.past.length" class="absolute left-0 -translate-y-1/2 whitespace-nowrap text-carbon-3" :style="{ top: `${ends.then}%` }">{{ previousName.slice(0, 3) }} {{ kitUsd(g.past.at(-1)!) }}</span>
      </div>
      <span v-if="!compact" />
      <div class="relative mt-1 h-4 text-xs font-semibold text-carbon-3" aria-hidden="true">
        <span v-for="d in xTicks" :key="d" class="absolute -translate-x-1/2" :class="d === today ? 'text-carbon' : ''" :data-testid="d === today ? 'today-tick' : undefined" :style="{ left: `${g.xPct(d)}%` }">{{ d }}</span>
      </div>
      <span />
    </div>
  </figure>
</template>
