<script setup lang="ts">
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { computed, ref } from 'vue'
import ChartsDayTable from './DayTable.vue'
import ChartsViewSwitch from './ViewSwitch.vue'
import ChartsDayHits from './DayHits.vue'
import { pickDay } from '../../composables/useDayHits'
import { niceMax, padDays } from '../../composables/useChartScale'
import { chartFont, useChartWidth } from '../../composables/useChartWidth'
import { dayAxis } from '#shared/reports/day-axis'

const props = withDefaults(
  defineProps<{
    series: Array<{ day: string; cost_usd: string }>
    windowDays: number
    endDay: string
    partialDay?: string | null
    height?: number
    format?: (v: number) => string
    emptyLabel?: string
    offerTable?: boolean
    selectable?: boolean
    openDay?: string | null
    peakLabel?: boolean
  }>(),
  { height: 160, format: undefined, partialDay: null, emptyLabel: undefined, offerTable: false, selectable: false, openDay: null, peakLabel: false },
)
const emit = defineEmits<{ 'select-day': [day: string] }>()

const view = ref<'chart' | 'table'>('chart')

const fmtAxis = (v: number) =>
  props.format ? props.format(v) : v >= 10 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`
const fmtPoint = (v: number) => (props.format ? props.format(v) : fmtUsd(v))

const box = ref<HTMLElement | null>(null)
const W = useChartWidth(box)
const axisFont = computed(() => chartFont(W.value))
const PAD = { top: props.peakLabel ? 20 : 10, right: 8, bottom: 22, left: 46 }

const rows = computed(() => props.series.map((s) => ({ day: s.day, value: Number(s.cost_usd) })))
const dense = computed(() =>
  padDays(rows.value, props.windowDays, props.endDay, (day) => ({ day, value: 0 })),
)
const axis = computed(() =>
  dayAxis({
    endDay: props.endDay,
    days: props.windowDays,
    partialDay: props.partialDay,
    presentDays: rows.value.map((r) => r.day),
  }),
)
const partial = computed(() => {
  const p = axis.value.partialDay
  if (!p) return null
  const row = rows.value.find((r) => r.day === p)
  return row ? { day: p, value: row.value } : null
})
const max = computed(() =>
  niceMax(Math.max(...dense.value.map((d) => d.value), partial.value?.value ?? 0, 0)),
)
const hasData = computed(() => dense.value.some((d) => d.value > 0) || (partial.value?.value ?? 0) > 0)

const innerW = computed(() => W.value - PAD.left - PAD.right)
const innerH = computed(() => props.height - PAD.top - PAD.bottom)
const axisLen = computed(() => dense.value.length + (partial.value ? 1 : 0))
const x = (i: number) =>
  PAD.left + (axisLen.value <= 1 ? 0 : (i / (axisLen.value - 1)) * innerW.value)
const y = (v: number) => PAD.top + innerH.value * (1 - v / max.value)

const linePath = computed(() =>
  dense.value.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(d.value).toFixed(1)}`).join(' '),
)
const areaPath = computed(
  () =>
    `${linePath.value} L${x(dense.value.length - 1).toFixed(1)},${(PAD.top + innerH.value).toFixed(1)} L${PAD.left},${(PAD.top + innerH.value).toFixed(1)} Z`,
)
const gridLines = computed(() => [0.25, 0.5, 0.75, 1].map((f) => ({ f, yv: y(max.value * f) })))
const tableDays = computed(() => [...dense.value.map((d) => d.day), ...(partial.value ? [partial.value.day] : [])])
const spansYears = computed(() => new Set(tableDays.value.map((d) => d.slice(0, 4))).size > 1)
const hoverDay = (day: string) => fmtUtcDay(day, { year: spansYears.value })
const tableValue = computed(() => {
  const m = new Map(dense.value.map((d) => [d.day, d.value]))
  if (partial.value) m.set(partial.value.day, partial.value.value)
  return (day: string) => m.get(day) ?? 0
})

const hits = computed(() => {
  const step = axisLen.value <= 1 ? innerW.value : innerW.value / (axisLen.value - 1)
  const lo = PAD.left
  const hi = PAD.left + innerW.value
  return tableDays.value.map((day, i) => {
    const from = Math.max(lo, x(i) - step / 2)
    const to = Math.min(hi, x(i) + step / 2)
    return {
      day,
      label: `${hoverDay(day)} (UTC), ${fmtPoint(tableValue.value(day))}. Open this day.`,
      x: from,
      width: Math.max(0, to - from),
    }
  })
})

// why(invariant): only a settled day can be the highest; the day still filling is not compared.
const peak = computed(() => {
  if (!props.peakLabel) return null
  let at = -1
  dense.value.forEach((d, i) => {
    if (d.value > 0 && (at < 0 || d.value > dense.value[at]!.value)) at = i
  })
  if (at < 0) return null
  const d = dense.value[at]!
  const px = x(at)
  return {
    day: d.day,
    x: px,
    y: y(d.value) - 8,
    anchor: px < W.value * 0.25 ? 'start' : px > W.value * 0.75 ? 'end' : 'middle',
    text: `${fmtUtcDay(d.day)} ${fmtPoint(d.value)}${props.selectable ? ', open this day' : ''}`,
  }
})

const xLabels = computed(() => {
  const d = dense.value
  if (!d.length) return []
  const idx = [...new Set([0, Math.floor(d.length / 2), d.length - 1])]
  const labels = idx.map((i) => ({ i, label: fmtUtcDay(d[i]!.day) }))
  // why(invariant): the axis ends on the day still filling, so that end says it is not finished.
  if (partial.value) labels[labels.length - 1] = { i: d.length, label: `${fmtUtcDay(partial.value.day)}, so far` }
  return labels
})
</script>

<template>
  <div ref="box" data-testid="trend-area">
    <ChartsViewSwitch v-if="offerTable && hasData" v-model="view" label="Show daily spend as" />
    <svg
      v-if="hasData && view === 'chart'"
      :viewBox="`0 0 ${W} ${height}`"
      class="w-full"
      :role="selectable ? 'group' : 'img'"
      :class="{ 'cursor-pointer': selectable }"
      aria-label="Daily spend trend"
      @click="selectable && pickDay($event, hits, W, (d) => emit('select-day', d))"
    >
      <line
        v-for="g in gridLines"
        :key="g.f"
        :x1="PAD.left" :x2="W - PAD.right" :y1="g.yv" :y2="g.yv"
        stroke="var(--calm-2, #eee)" stroke-width="1" pointer-events="none"
      />
      <text
        v-for="g in gridLines"
        :key="'t' + g.f"
        :x="PAD.left - 6" :y="g.yv + 3"
        text-anchor="end" class="fill-carbon-3" :font-size="axisFont" pointer-events="none"
      >{{ fmtAxis(max * g.f) }}</text>
      <path :d="areaPath" fill="var(--brand-harmony)" opacity="0.10" />
      <path :d="linePath" fill="none" stroke="var(--brand-harmony)" stroke-width="2" />
      <g v-for="(d, i) in dense" :key="d.day">
        <circle v-if="d.value > 0" :cx="x(i)" :cy="y(d.value)" r="2.5" fill="var(--brand-harmony)">
          <title>{{ hoverDay(d.day) }}: {{ fmtPoint(d.value) }}</title>
        </circle>
      </g>
      <text
        v-if="peak"
        :x="peak.x" :y="peak.y" :text-anchor="peak.anchor"
        class="fill-carbon" font-size="11" font-weight="700" pointer-events="none"
        data-testid="trend-area-peak"
      >{{ peak.text }}</text>
      <g v-if="partial" :data-partial-day="partial.day" data-testid="trend-area-partial">
        <line
          :x1="x(dense.length - 1)" :x2="x(dense.length)"
          :y1="y(dense[dense.length - 1]?.value ?? 0)" :y2="y(partial.value)"
          stroke="var(--brand-harmony)" stroke-width="1.5" stroke-opacity="0.55" stroke-dasharray="3 3"
        />
        <line
          :x1="x(dense.length)" :x2="x(dense.length)"
          :y1="y(partial.value) - 4" :y2="y(partial.value) + 4"
          stroke="var(--brand-harmony)" stroke-width="1.5" stroke-opacity="0.55"
          stroke-linecap="round"
        />
        <title>{{ hoverDay(partial.day) }}: {{ fmtPoint(partial.value) }} · still accruing</title>
      </g>
      <text
        v-for="l in xLabels"
        :key="l.i"
        :x="x(l.i)" :y="height - 6"
        :text-anchor="l.i === axisLen - 1 ? 'end' : l.i === 0 ? 'start' : 'middle'" class="fill-carbon-3" :font-size="axisFont" pointer-events="none"
      >{{ l.label }}</text>
      <ChartsDayHits
        v-if="selectable"
        :hits="hits"
        :y="PAD.top"
        :height="innerH"
        :open-day="openDay"
        @select="emit('select-day', $event)"
      />
    </svg>
    <ChartsDayTable
      v-else-if="hasData"
      :days="tableDays"
      :columns="[{ key: '', label: 'Spend' }]"
      :value="tableValue"
      :partial-day="partial?.day ?? null"
      :format="fmtPoint"
      caption="Daily spend, one row per UTC day"
      :openable="selectable"
      @open-day="emit('select-day', $event)"
    />
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center" data-testid="trend-area-empty">
      {{ emptyLabel ?? 'No spend in this window yet.' }}
    </p>
    <p
      v-if="hasData && partial"
      class="text-[10px] text-carbon-3 italic mt-1 text-right"
      data-testid="trend-area-partial-note"
    >today partial, still accruing</p>
  </div>
</template>
