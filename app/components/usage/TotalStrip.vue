<script setup lang="ts">
import { computed } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitCard from '../kit/KitCard.vue'
import { kitFloorUsd, kitUsd } from '../kit/format'
import { monthChange } from './month-change'
import { dayWords, monthName, ordinal } from './my-usage'
import { pointStats, type CubeTotal } from '#shared/usage/cube'
import { chargeText } from '../reporting/charge-text'
import type { MyMonthResponse, SpendCube } from '#shared/schemas/my-month'
import { monthLongWords } from '#shared/format/month-words'

const props = defineProps<{
  cube: SpendCube
  total: CubeTotal
  // why(invariant): absent over every month.
  month?: MyMonthResponse | null
  currentMonth: string | null
  // why(invariant): only the month running now carries what reaches the Business Unit.
  charge?: { chargeable_usd: string | null; charge_incomplete?: true; attributed_usage_usd: string; cost_centre?: string | null } | null
  notes?: readonly string[]
  // why(invariant): a known gap in what was received makes the total a floor, as it does on Home.
  missing?: boolean
  // why(invariant): the gap is this month's own (a late or stalled feed), so a change against the month before is "at least".
  short?: boolean
}>()
const emit = defineEmits<{ charge: [] }>()

const stats = computed(() => pointStats(props.total.series, props.cube.points, props.cube.partial))
const monthly = computed(() => props.cube.axis === 'month')

const title = computed(() => {
  const m = props.month
  if (!m) {
    const [first, last] = [props.cube.points[0], props.cube.points.at(-1)]
    if (!first || !last) return 'All months'
    return first === last ? monthName(first, props.currentMonth) : `${monthName(first, props.currentMonth)} to ${monthName(last, props.currentMonth)}`
  }
  const name = monthName(m.month, props.currentMonth)
  const last = props.cube.points.at(-1)
  if (!m.is_current || !last) return name
  // why(invariant): the words name the last day the amount covers, which may still be filling; only the comparison stops at the settled day.
  return `${name}, to the ${ordinal(Number(last.slice(8, 10)))}${last === props.cube.partial ? ', so far' : ''}`
})

// why(invariant): a running month is compared over its settled days only, against as many days of the month before.
const comparison = computed(() => {
  const m = props.month
  if (!m) {
    if (props.total.at_least) return null
    // why(invariant): the month still running is no whole month, so it is in neither the sum nor the count.
    const whole = props.total.series.filter((v, i) => v > 0 && props.cube.points[i] !== props.cube.partial)
    return whole.length ? `${kitUsd(whole.reduce((a, v) => a + v, 0) / whole.length)} a month on average` : null
  }
  if (!m.previous) return 'My first month'
  if (m.previous.at_least) return null
  const running = m.is_current
  // why(invariant): a shorter month before caps the days, so 29 days are never held against 28.
  const days = running ? Math.min(m.settled_through.slice(0, 7) === m.month ? Number(m.settled_through.slice(8, 10)) : 0, m.previous.days.length) : m.previous.days.length
  if (days === 0) return null
  const sum = (s: readonly number[]) => s.reduce((a, v) => a + v, 0)
  const now = sum(running ? props.total.series.slice(0, days) : props.total.series)
  const then = sum(m.previous.days.slice(0, running ? days : undefined))
  const before = monthLongWords(m.previous.month)
  const by = running ? ` by day ${days}` : ''
  if (then <= 0) return props.short || props.total.at_least ? null : `Nothing in ${before}${by}`
  return monthChange(now, then, `${before}${by}`, props.short || props.total.at_least)
})

const biggest = computed(() => {
  const b = stats.value.biggest
  if (!b) return null
  return `${monthly.value ? monthName(b.point, props.currentMonth) : dayWords(b.point)}, ${kitUsd(b.usd)}`
})

const charged = computed(() => {
  const c = props.charge
  if (!c) return null
  if (c.charge_incomplete !== true && c.chargeable_usd !== null && Math.round(Number(c.chargeable_usd) * 100) >= Math.round(Number(c.attributed_usage_usd) * 100) && Number(c.chargeable_usd) > 0) return 'All of it'
  return chargeText(c.chargeable_usd === null ? null : Number(c.chargeable_usd), c.charge_incomplete)
})
</script>

<template>
  <KitCard>
    <div class="flex flex-wrap items-center justify-between gap-x-10 gap-y-3" data-testid="total-strip">
      <div>
        <h2 class="text-[15px] font-bold">{{ title }}</h2>
        <div class="flex flex-wrap items-baseline gap-x-3">
          <p class="text-[34px] font-extrabold leading-tight tabular-nums" data-testid="total">
            <template v-if="total.at_least && total.usd <= 0">No price yet</template>
            <template v-else>{{ total.at_least || missing ? kitFloorUsd(total.usd) : kitUsd(total.usd) }}<KitAtLeast v-if="total.at_least || missing" /></template>
          </p>
          <p v-if="comparison" class="font-semibold" data-testid="comparison">{{ comparison }}</p>
        </div>
      </div>
      <dl class="flex flex-wrap gap-x-10 gap-y-2 text-[15px]">
        <div v-if="biggest">
          <dt class="text-[13px] text-carbon-3">{{ monthly ? 'Biggest month' : 'Biggest day' }}</dt>
          <dd class="font-semibold">{{ biggest }}</dd>
        </div>
        <div v-if="stats.usual > 0 && !total.at_least">
          <dt class="text-[13px] text-carbon-3">{{ monthly ? 'Usual month' : 'Usual day' }}</dt>
          <dd class="font-semibold">{{ kitUsd(stats.usual) }}</dd>
        </div>
        <!-- why(invariant): the one way into "Where my usage counts", so it stands on every month, with or without a charge to show. -->
        <div>
          <dt class="text-[13px] text-carbon-3">{{ charged ? 'Charged to my Business Unit' : 'Where my usage counts' }}</dt>
          <dd class="font-semibold">
            <button type="button" class="underline decoration-dotted underline-offset-4" data-testid="charge-open" @click="emit('charge')">{{ charged ?? 'Projects and defaults' }}</button>
          </dd>
        </div>
      </dl>
    </div>
    <p v-if="notes?.length" class="mt-2 text-[13px] text-carbon-3" data-testid="strip-notes">{{ notes.join(' ') }}</p>
  </KitCard>
</template>
