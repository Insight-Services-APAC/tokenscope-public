<script setup lang="ts">
import { computed } from 'vue'
import type { HistoryPoint } from '#shared/finops/opportunities'
import { formatDay, formatRange } from '../../utils/finops-format'

const props = defineProps<{ points: HistoryPoint[] }>()

const W = 240
const H = 48
// why(invariant): two nights make a line that reads as a trend; until the third, the latest night is a dot and the panel says when history starts.
const MIN_LINE_POINTS = 3

const drawn = computed(() => props.points.length >= MIN_LINE_POINTS)
const max = computed(() => Math.max(1, ...props.points.map((p) => p.high)))
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`)
// why(invariant): placed by date, not by position, so weekly points followed by nightly ones keep their true spacing.
const x = (i: number) => {
  const from = dayMs(props.points[0]!.day)
  const span = dayMs(props.points[props.points.length - 1]!.day) - from
  return span > 0 ? ((dayMs(props.points[i]!.day) - from) / span) * W : W
}
const y = (v: number) => H - (v / max.value) * (H - 4) - 2

const band = computed(() => {
  if (!props.points.length) return ''
  const top = props.points.map((p, i) => `${x(i)},${y(p.high)}`)
  const bottom = props.points.map((p, i) => `${x(i)},${y(p.low)}`).reverse()
  return [...top, ...bottom].join(' ')
})
const line = computed(() => props.points.map((p, i) => `${x(i)},${y(p.high)}`).join(' '))

const first = computed(() => props.points[0])
const last = computed(() => props.points[props.points.length - 1])

const summary = computed(() => {
  if (!first.value || !last.value) return 'No history yet.'
  if (!drawn.value)
    return `History starts ${formatDay(first.value.day)}: ${formatRange(last.value)} a month on ${formatDay(last.value.day)}. The line draws from the third night.`
  return `From ${formatRange(first.value)} a month on ${formatDay(first.value.day)} to ${formatRange(last.value)} on ${formatDay(last.value.day)}.`
})
</script>

<template>
  <figure class="m-0 max-w-[260px]" data-testid="finops-history">
    <svg :viewBox="`0 0 ${W} ${H}`" :width="W" :height="H" role="img" :aria-label="summary" class="max-w-full">
      <template v-if="drawn">
        <polygon :points="band" class="fill-brand-harmony/15" />
        <polyline :points="line" fill="none" class="stroke-brand-harmony" stroke-width="1.5" />
      </template>
      <template v-else-if="first">
        <text :x="W / 2" :y="H / 2" text-anchor="middle" dominant-baseline="middle" class="fill-carbon-3 text-[11px]" data-testid="finops-history-start">History starts {{ formatDay(first.day) }}</text>
        <circle :cx="W - 3" :cy="H / 2" r="3" class="fill-brand-harmony" data-testid="finops-history-dot" />
      </template>
    </svg>
    <figcaption class="text-[11px] text-carbon-3 mt-1">{{ summary }} Practice levers only; idle seats are counted today.</figcaption>
  </figure>
</template>
