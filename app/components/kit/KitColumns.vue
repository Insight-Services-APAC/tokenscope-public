<script setup lang="ts">
import { computed, useId } from 'vue'
import KitHover from './KitHover.vue'
import { kitPoint, kitUsd, pointName, pointTick } from './format'
import { moneyScale } from './scale'
import { pointStats } from '#shared/usage/cube'

const props = withDefaults(
  defineProps<{
    points: readonly string[]
    series: readonly number[]
    label: string
    picked?: { label: string; series: readonly number[]; colour: string; atLeast?: boolean } | null
    colour?: string
    partial?: string | null
    clickable?: boolean
    selected?: number | null
    atLeast?: boolean
    // why(invariant): with these, what is not picked is drawn in its own parts and colours, and the picked series plus these make the whole.
    others?: ReadonlyArray<{ series: readonly number[]; colour: string }> | null
  }>(),
  { picked: null, colour: 'var(--use)', partial: null, clickable: false, selected: null, atLeast: false, others: null },
)
defineEmits<{ select: [index: number] }>()

const hatchId = `kit-hatch-${useId()}`
const scale = computed(() => moneyScale(Math.max(0, ...props.series)))
const top = computed(() => scale.value.top)
const ticks = computed(() => scale.value.ticks.map((usd) => ({ usd, y: 100 - (usd / top.value) * 100 })))
const slot = computed(() => 100 / Math.max(1, props.points.length))
const biggest = computed(() => pointStats(props.series, props.points, props.partial).biggest)
const height = (usd: number) => (usd / top.value) * 100

const columns = computed(() =>
  props.points.map((point, i) => {
    const total = props.series[i] ?? 0
    const own = props.picked ? Math.min(total, props.picked.series[i] ?? 0) : total
    const fill = props.picked?.colour ?? props.colour
    let from = own
    const rest = props.picked && props.others
      ? props.others.map((o) => {
          const part = { usd: o.series[i] ?? 0, from, fill: o.colour, faded: true }
          from += part.usd
          return part
        })
      : [{ usd: total - own, from: own, fill: props.colour, faded: true }]
    const parts = [{ usd: own, from: 0, fill, faded: false }, ...rest].filter((p) => p.usd > 0)
    return { point, x: i * slot.value + slot.value * 0.22, parts, partial: point === props.partial }
  }),
)

const lines = computed(() =>
  props.points.map((point, i) => {
    const total = props.series[i] ?? 0
    return [
      `${pointName(point)}: ${kitPoint(total, props.atLeast)}${point === props.partial ? ' so far' : ''}`,
      ...(props.picked ? [`${props.picked.label} ${kitPoint(props.picked.series[i] ?? 0, props.picked.atLeast === true)}`] : []),
    ]
  }),
)

const showTick = (i: number) => props.points.length <= 12 || i === 0 || (i + 1) % 5 === 0
</script>

<template>
  <figure class="min-w-0 tabular-nums" role="group" :aria-label="label">
    <div class="grid grid-cols-[2.8rem_minmax(0,1fr)] gap-x-2 pt-5">
      <div class="relative h-44 text-right text-xs font-semibold text-carbon-3" aria-hidden="true">
        <span v-for="t in ticks" :key="t.y" class="absolute right-0 -translate-y-1/2" :style="{ top: `${t.y}%` }">{{ kitUsd(t.usd) }}</span>
      </div>
      <div class="relative h-44">
        <svg class="h-full w-full overflow-visible" aria-hidden="true">
          <defs>
            <pattern :id="hatchId" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(25)">
              <rect width="3" height="6" class="fill-white" opacity="0.65" />
            </pattern>
          </defs>
          <line v-for="t in ticks" :key="t.y" x1="0" x2="100%" :y1="`${t.y}%`" :y2="`${t.y}%`" class="stroke-calm-2" />
          <g v-for="c in columns" :key="c.point" :data-partial="c.partial || undefined">
            <template v-for="p in c.parts" :key="p.from">
              <rect :x="`${c.x}%`" :y="`${100 - height(p.from + p.usd)}%`" :width="`${slot * 0.56}%`" :height="`${height(p.usd)}%`" rx="2" :fill="p.fill" :opacity="p.faded ? 0.25 : 1" />
              <rect v-if="c.partial" :x="`${c.x}%`" :y="`${100 - height(p.from + p.usd)}%`" :width="`${slot * 0.56}%`" :height="`${height(p.usd)}%`" rx="2" :fill="`url(#${hatchId})`" />
            </template>
          </g>
        </svg>
        <span
          v-if="biggest"
          class="pointer-events-none absolute -translate-y-full whitespace-nowrap text-xs font-bold text-carbon"
          :style="{ left: `${(biggest.index + 0.5) * slot}%`, top: `${100 - height(biggest.usd)}%`, transform: `translate(-${(biggest.index + 0.5) * slot}%, -100%)` }"
          aria-hidden="true"
          >{{ kitUsd(biggest.usd) }}</span
        >
        <KitHover inside :lines="lines" :clickable="clickable" :selected="selected" @select="$emit('select', $event)" />
      </div>
      <span />
      <div class="relative mt-1 h-4 text-xs font-semibold text-carbon-3" aria-hidden="true">
        <template v-for="(p, i) in points" :key="p">
          <span v-if="showTick(i)" class="absolute -translate-x-1/2 whitespace-nowrap" :style="{ left: `${(i + 0.5) * slot}%` }">{{ pointTick(p) }}</span>
        </template>
      </div>
    </div>
  </figure>
</template>
