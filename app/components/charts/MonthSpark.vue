<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    // why(invariant): null is an amount nobody knows: the line breaks there and never touches zero.
    data: (number | null)[]
    span?: number
    partial?: boolean
    color?: string
    height?: number
  }>(),
  { span: undefined, partial: undefined, color: undefined, height: 28 },
)

const VB_W = 350
const BASELINE = 26
const TOP = 2

const n = computed(() => props.data.length)
const span = computed(() => Math.max(props.span ?? n.value, n.value, 1))
const den = computed(() => Math.max(span.value - 1, 1))
const peak = computed(() => Math.max(...props.data.map((v) => v ?? 0), 0) || 1)

const x = (i: number) => (i / den.value) * VB_W
const y = (v: number) => BASELINE - (v / peak.value) * (BASELINE - TOP)

const lastIsPartial = computed(() => props.partial === true)
const settledCount = computed(() => (lastIsPartial.value ? n.value - 1 : n.value))

const lines = computed(() => {
  const runs: string[][] = [[]]
  props.data.slice(0, settledCount.value).forEach((v, i) => {
    if (v === null) runs.push([])
    else runs.at(-1)!.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`)
  })
  // why(invariant): a day alone between two unknown ones is drawn as a dot, its point twice.
  return runs.flatMap((r) => (r.length === 0 ? [] : [(r.length === 1 && runs.length > 1 ? [r[0], r[0]] : r).join(' ')]))
})
const dots = computed(() =>
  Array.from({ length: Math.max(0, span.value - n.value) }, (_, k) => x(n.value + k)),
)
const endpoint = computed(() => {
  if (n.value === 0 || props.partial === undefined) return null
  const v = props.data[n.value - 1]
  if (v == null) return null
  return { cx: x(n.value - 1), cy: y(v) }
})
const partialSegment = computed(() => {
  if (!lastIsPartial.value || n.value < 2) return null
  const prev = props.data[n.value - 2]
  const last = props.data[n.value - 1]
  if (prev == null || last == null) return null
  return {
    x1: x(n.value - 2), y1: y(prev),
    x2: x(n.value - 1), y2: y(last),
  }
})
const stroke = computed(() => props.color ?? 'var(--brand-vision)')

</script>

<template>
  <svg
    :viewBox="`0 0 ${VB_W} 28`"
    :style="{ height: `${height}px` }"
    class="block w-full"
    aria-hidden="true"
    data-testid="month-spark"
  >
    <circle
      v-for="(cx, i) in dots"
      :key="`d${i}`"
      :cx="cx.toFixed(1)"
      cy="26"
      r="1"
      fill="var(--calm)"
      data-testid="month-spark-dot"
    />
    <polyline
      v-for="(points, i) in lines"
      :key="`l${i}`"
      :points="points"
      fill="none"
      stroke-linecap="round"
      :stroke="stroke"
      stroke-width="1.6"
      vector-effect="non-scaling-stroke"
      data-testid="month-spark-line"
    />
    <line
      v-if="partialSegment"
      :x1="partialSegment.x1.toFixed(1)"
      :y1="partialSegment.y1.toFixed(1)"
      :x2="partialSegment.x2.toFixed(1)"
      :y2="partialSegment.y2.toFixed(1)"
      :stroke="stroke"
      stroke-width="1.6"
      stroke-dasharray="4 3"
      stroke-opacity="0.85"
      data-testid="month-spark-partial-segment"
    />
    <circle
      v-if="endpoint"
      :cx="endpoint.cx.toFixed(1)"
      :cy="endpoint.cy.toFixed(1)"
      r="1.8"
      :fill="lastIsPartial ? 'var(--paper)' : stroke"
      :stroke="stroke"
      stroke-width="1"
      vector-effect="non-scaling-stroke"
      :data-partial="lastIsPartial ? 'true' : 'false'"
      data-testid="month-spark-endpoint"
    />
  </svg>
</template>
