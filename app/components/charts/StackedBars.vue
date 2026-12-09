<script setup lang="ts">
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { computed, ref } from 'vue'
import ChartsDayTable from './DayTable.vue'
import ChartsViewSwitch from './ViewSwitch.vue'
import ChartsDayHits from './DayHits.vue'
import { pickDay } from '../../composables/useDayHits'
import { niceMax, seriesColor } from '../../composables/useChartScale'
import { dayAxis } from '#shared/reports/day-axis'

const props = withDefaults(
  defineProps<{
    rows: Array<{ day: string; key: string; value: number }>
    keyOrder?: string[]
    labelFor?: (key: string) => string
    windowDays: number
    height?: number
    format?: (v: number) => string
    endDay: string
    partialDay?: string | null
    remainderKeys?: string[]
    offerTable?: boolean
    selectable?: boolean
    openDay?: string | null
  }>(),
  {
    offerTable: false,
    selectable: false,
    openDay: null,
    height: 160,
    keyOrder: undefined,
    labelFor: undefined,
    format: undefined,
    partialDay: null,
    remainderKeys: () => [],
  },
)

const emit = defineEmits<{ 'select-day': [day: string] }>()

const fmtVal = (v: number) => (props.format ? props.format(v) : fmtUsd(v))

const W = 720
const PAD = { top: 10, right: 8, bottom: 6, left: 46 }

const keys = computed(() => {
  const out = [...(props.keyOrder ?? [])]
  for (const r of props.rows) if (!out.includes(r.key)) out.push(r.key)
  return out
})

const byDay = computed(() => {
  const m = new Map<string, Map<string, number>>()
  for (const r of props.rows) {
    const inner = m.get(r.day) ?? new Map<string, number>()
    inner.set(r.key, (inner.get(r.key) ?? 0) + r.value)
    m.set(r.day, inner)
  }
  return m
})
const axis = computed(() =>
  dayAxis({
    endDay: props.endDay,
    days: props.windowDays,
    partialDay: props.partialDay,
    presentDays: byDay.value.keys(),
  }),
)
const dense = computed(() =>
  axis.value.days.map((day) => ({ day, m: byDay.value.get(day) ?? new Map<string, number>() })),
)

const max = computed(() =>
  niceMax(Math.max(...dense.value.map((d) => [...d.m.values()].reduce((a, b) => a + b, 0)), 0)),
)
const hasData = computed(() => max.value > 0 && props.rows.length > 0)
const spansYears = computed(() => new Set(axis.value.days.map((d) => d.slice(0, 4))).size > 1)
const hoverDay = (day: string) => fmtUtcDay(day, { year: spansYears.value })

const innerW = computed(() => W - PAD.left - PAD.right)
const innerH = computed(() => props.height - PAD.top - PAD.bottom)
const slot = computed(() => innerW.value / Math.max(1, dense.value.length))
const barW = computed(() => Math.max(2, slot.value * 0.7))

interface Seg {
  day: string
  key: string
  x: number
  y: number
  h: number
  color: string
  value: number
}
const segments = computed<Seg[]>(() => {
  const out: Seg[] = []
  dense.value.forEach((d, i) => {
    let acc = 0
    keys.value.forEach((k, ki) => {
      const v = d.m.get(k) ?? 0
      if (v <= 0) return
      const h = (v / max.value) * innerH.value
      acc += h
      out.push({
        day: d.day,
        key: k,
        x: PAD.left + i * slot.value + (slot.value - barW.value) / 2,
        y: PAD.top + innerH.value - acc,
        h,
        color: seriesColor(ki),
        value: v,
      })
    })
  })
  return out
})

const hits = computed(() =>
  dense.value.map((d, i) => ({
    day: d.day,
    label: `${hoverDay(d.day)} (UTC), ${fmtVal([...d.m.values()].reduce((a, b) => a + b, 0))}. Open this day.`,
    x: PAD.left + i * slot.value,
    width: slot.value,
  })),
)

const xLabels = computed(() => {
  const d = dense.value
  if (!d.length) return []
  return [0, Math.floor(d.length / 2), d.length - 1].map((i) => ({
    leftPct: ((PAD.left + i * slot.value + slot.value / 2) / W) * 100,
    label: fmtUtcDay(d[i]!.day),
  }))
})

const entries = computed(() => keys.value.map((k, ki) => ({ key: k, color: seriesColor(ki) })))
const legendEntries = computed(() => entries.value.filter((e) => !props.remainderKeys.includes(e.key)))
const remainderEntries = computed(() =>
  entries.value
    .filter((e) => props.remainderKeys.includes(e.key))
    .map((e) => ({
      ...e,
      total: dense.value.reduce((a, d) => a + (d.m.get(e.key) ?? 0), 0),
    }))
    .filter((e) => e.total > 0),
)
const display = (k: string) => (props.labelFor ? props.labelFor(k) : k)
const partialOnAxis = computed(() => axis.value.partialDay != null)

const view = ref<'chart' | 'table'>('chart')
const tableColumns = computed(() =>
  keys.value
    .filter((k) => dense.value.some((d) => (d.m.get(k) ?? 0) > 0))
    .map((k) => ({ key: k, label: display(k) })),
)
const tableValue = (day: string, key: string) => byDay.value.get(day)?.get(key) ?? 0
</script>

<template>
  <div data-testid="stacked-bars">
    <ChartsViewSwitch v-if="offerTable && hasData" v-model="view" label="Show the daily breakdown as" />
    <template v-if="hasData && view === 'chart'">
      <svg
        :viewBox="`0 0 ${W} ${height}`"
        preserveAspectRatio="none"
        :style="{ height: `${height}px` }"
        class="block w-full"
        :role="selectable ? 'group' : 'img'"
        :class="{ 'cursor-pointer': selectable }"
        aria-label="Stacked daily breakdown"
        @click="selectable && pickDay($event, hits, W, (d) => emit('select-day', d))"
      >
        <rect
          v-for="(s, i) in segments"
          :key="i"
          :x="s.x" :y="s.y" :width="barW" :height="s.h"
          :fill="s.color" rx="1"
          :fill-opacity="s.day === partialDay ? 0.45 : undefined"
          :data-partial="s.day === partialDay ? 'true' : undefined"
        >
          <title>{{ hoverDay(s.day) }} · {{ display(s.key) }}: {{ fmtVal(s.value) }}</title>
        </rect>
        <ChartsDayHits
          v-if="selectable"
          :hits="hits"
          :y="PAD.top"
          :height="innerH"
          :open-day="openDay"
          @select="emit('select-day', $event)"
        />
      </svg>
      <div class="relative h-3.5" data-testid="stacked-bars-x-labels">
        <span
          v-for="l in xLabels"
          :key="l.label"
          class="absolute -translate-x-1/2 text-[9px] text-carbon-3 whitespace-nowrap"
          :style="{ left: `${l.leftPct.toFixed(2)}%` }"
        >{{ l.label }}</span>
      </div>
    </template>
    <ChartsDayTable
      v-else-if="hasData"
      :days="axis.days"
      :columns="tableColumns"
      :value="tableValue"
      :partial-day="axis.partialDay"
      :format="fmtVal"
      caption="Daily breakdown, one row per UTC day"
      :openable="selectable"
      @open-day="emit('select-day', $event)"
    />
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center">No data in this window yet.</p>
    <div v-if="hasData && view === 'chart'" class="flex flex-wrap gap-x-4 gap-y-1 mt-1 px-1">
      <span
        v-for="e in legendEntries"
        :key="e.key"
        class="inline-flex items-center gap-1.5 text-[10px] text-carbon-2"
      >
        <span class="inline-block w-2 h-2 rounded-sm" :style="{ background: e.color }" aria-hidden="true" />
        {{ display(e.key) }}
      </span>
      <span
        v-if="partialOnAxis"
        class="ml-auto text-[10px] text-carbon-3 italic"
        title="drawn faded until the day completes"
        data-testid="stacked-bars-partial-note"
      >today partial</span>
    </div>
    <p
      v-if="hasData && remainderEntries.length"
      class="mt-1.5 px-1 text-[10px] leading-snug text-carbon-3"
      data-testid="stacked-bars-remainder-note"
    >
      In the bars, not a model:<span v-for="e in remainderEntries" :key="e.key">
        <span
          class="inline-block w-2 h-2 rounded-sm align-middle mx-1"
          :style="{ background: e.color }"
          aria-hidden="true"
        />{{ fmtVal(e.total) }} {{ display(e.key) }}</span>
    </p>
  </div>
</template>
