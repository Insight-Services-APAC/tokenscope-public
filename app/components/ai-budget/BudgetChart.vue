<script setup lang="ts">
import { computed } from 'vue'
import type { AiBudgetSummary } from '#shared/ai-budget/types'
import { fmtUtcDay } from '../../composables/useFormat'
import { buildStacked, compactUsd, stackOrder } from './chart-geometry'
import { TOOL_COLOUR } from './view-state'

const props = defineProps<{ summary: AiBudgetSummary; label: string }>()

const LAYOUT = { width: 760, height: 330, left: 52, right: 56, top: 18, bottom: 28 }

const openaiBilled = computed(() => props.summary.codex === null)
const order = computed(() => stackOrder(openaiBilled.value))
const chart = computed(() =>
  buildStacked({
    year: props.summary.year,
    days: props.summary.chart.days,
    forecast: props.summary.chart.forecast,
    budgetYearUsd: props.summary.budget.year_usd,
    openaiBilled: openaiBilled.value,
    today: props.summary.clock.today,
    layout: LAYOUT,
  }),
)
const labelOf = (t: string) => props.summary.tools.find((x) => x.tool === t)?.label ?? t
const kindNote = (t: string) => {
  const x = props.summary.tools.find((y) => y.tool === t)
  return x?.indicative ? 'indicative, not billed' : x?.estimated ? 'estimated' : ''
}
const present = computed(() => order.value.filter((t) => props.summary.tools.some((x) => x.tool === t)))
const hasForecast = computed(() => props.summary.chart.forecast.length > 0)
const baseY = computed(() => LAYOUT.height - LAYOUT.bottom)
</script>

<template>
  <figure class="m-0" data-testid="ai-budget-chart">
    <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mb-2 list-none p-0" aria-label="Chart key">
      <li v-for="t in present" :key="t" class="inline-flex items-center gap-1.5">
        <span class="inline-block w-3 h-3 rounded-sm" :style="{ background: TOOL_COLOUR[t] }" aria-hidden="true" />
        {{ labelOf(t) }}<span v-if="kindNote(t)"> ({{ kindNote(t) }})</span>
      </li>
      <li class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-width="2" /></svg>
        Budget
      </li>
      <li v-if="hasForecast" class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-width="2" stroke-dasharray="4 3" /></svg>
        Forecast
      </li>
      <li v-if="chart.hasPartial" class="inline-flex items-center gap-1.5">
        <svg width="14" height="12" aria-hidden="true"><rect width="14" height="12" fill="url(#ai-budget-hatch)" stroke="currentColor" stroke-width="1" /></svg>
        Not settled yet
      </li>
    </ul>
    <svg
      :viewBox="`0 0 ${LAYOUT.width} ${LAYOUT.height}`"
      class="w-full h-auto text-carbon"
      role="img"
      :aria-label="label"
    >
      <defs>
        <pattern id="ai-budget-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="white" fill-opacity="0.55" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="currentColor" stroke-opacity="0.35" stroke-width="2" />
        </pattern>
      </defs>
      <g v-for="tk in chart.ticks" :key="tk.value">
        <line :x1="LAYOUT.left" :x2="LAYOUT.width - LAYOUT.right" :y1="tk.y" :y2="tk.y" stroke="currentColor" stroke-opacity="0.12" />
        <text :x="LAYOUT.left - 6" :y="tk.y + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ compactUsd(tk.value) }}</text>
      </g>
      <g v-for="t in order" :key="t">
        <path v-if="chart.settledAreas[t]" :d="chart.settledAreas[t]" :fill="TOOL_COLOUR[t]" fill-opacity="0.9" />
        <path v-if="chart.partialAreas[t]" :d="chart.partialAreas[t]" :fill="TOOL_COLOUR[t]" fill-opacity="0.45" data-testid="ai-budget-chart-partial" />
        <path v-if="chart.partialAreas[t]" :d="chart.partialAreas[t]" fill="url(#ai-budget-hatch)" />
        <path v-if="chart.forecastLines[t]" :d="chart.forecastLines[t]" fill="none" :stroke="TOOL_COLOUR[t]" stroke-width="2" stroke-dasharray="5 4" />
      </g>
      <path v-if="chart.budgetLine" :d="chart.budgetLine" fill="none" stroke="currentColor" stroke-width="2" />
      <path v-if="chart.budgetFuture" :d="chart.budgetFuture" fill="none" stroke="currentColor" stroke-width="2" stroke-opacity="0.7" />
      <g v-if="chart.todayX !== null">
        <line :x1="chart.todayX" :x2="chart.todayX" :y1="LAYOUT.top" :y2="baseY" stroke="currentColor" stroke-dasharray="2 3" />
        <text :x="chart.todayX - 4" :y="LAYOUT.top + 10" text-anchor="end" font-size="11" fill="currentColor">Today, {{ fmtUtcDay(summary.clock.today) }}</text>
      </g>
      <text v-for="m in chart.monthTicks" :key="m.label" :x="m.x + 2" :y="LAYOUT.height - 8" font-size="11" fill="currentColor" fill-opacity="0.75">{{ m.label }}</text>
    </svg>
    <figcaption class="text-[12px] text-carbon-2 mt-2" data-testid="ai-budget-chart-rule">
      {{ summary.settle_rule }}
      <span v-for="n in summary.chart.notes" :key="n" class="block">{{ n }}</span>
    </figcaption>
  </figure>
</template>
