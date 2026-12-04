<script setup lang="ts">
import { computed } from 'vue'
import type { UnitOpeningHead } from '#shared/ai-budget/unit-opening'
import { dayMonth, usd0 } from '#shared/ai-budget/unit-opening'
import { compactUsd } from './chart-geometry'
import { buildUnitChart } from './unit-chart-geometry'

const props = defineProps<{ head: UnitOpeningHead }>()
const LAYOUT = { width: 760, height: 280, left: 52, right: 20, top: 16, bottom: 28 }
const chart = computed(() =>
  buildUnitChart({ days: props.head.days, lastMonth: props.head.lastMonthCumulative, budgetUsd: props.head.budgetUsd, layout: LAYOUT }),
)
const baseY = LAYOUT.height - LAYOUT.bottom
const rows = computed(() => props.head.days.filter((d) => d.cumulativeActualUsd !== null || d.cumulativeForecastUsd !== null))
</script>

<template>
  <figure class="m-0" data-testid="unit-forecast-chart">
    <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mb-2 list-none p-0" aria-label="Chart key">
      <li class="inline-flex items-center gap-1.5"><svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--lane-claude)" stroke-width="3" /></svg>Spent</li>
      <li v-if="chart.forecastPath" class="inline-flex items-center gap-1.5"><svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--lane-claude)" stroke-width="2" stroke-dasharray="4 3" /></svg>Forecast</li>
      <li v-if="chart.budgetY !== null" class="inline-flex items-center gap-1.5"><svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-width="2" /></svg>Budget</li>
      <li v-if="chart.lastMonthPath" class="inline-flex items-center gap-1.5"><svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-opacity="0.45" stroke-width="2" /></svg>Last month</li>
      <li v-if="chart.partialRect" class="inline-flex items-center gap-1.5"><svg width="14" height="12" aria-hidden="true"><rect width="14" height="12" fill="url(#unit-hatch)" stroke="currentColor" /></svg>Not settled yet</li>
    </ul>
    <svg :viewBox="`0 0 ${LAYOUT.width} ${LAYOUT.height}`" class="w-full h-auto text-carbon" role="img" :aria-label="head.chartSentence">
      <defs>
        <pattern id="unit-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="6" height="6" fill="white" fill-opacity="0.55" />
          <line x1="0" y1="0" x2="0" y2="6" stroke="currentColor" stroke-opacity="0.35" stroke-width="2" />
        </pattern>
      </defs>
      <g v-for="tk in chart.ticks" :key="tk.value">
        <line :x1="LAYOUT.left" :x2="chart.endX" :y1="tk.y" :y2="tk.y" stroke="currentColor" stroke-opacity="0.12" />
        <text :x="LAYOUT.left - 6" :y="tk.y + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ compactUsd(tk.value) }}</text>
      </g>
      <rect v-if="chart.partialRect" :x="chart.partialRect.x" :y="LAYOUT.top" :width="chart.partialRect.width" :height="baseY - LAYOUT.top" fill="url(#unit-hatch)" data-testid="unit-chart-partial" />
      <path v-if="chart.lastMonthPath" :d="chart.lastMonthPath" fill="none" stroke="currentColor" stroke-opacity="0.45" stroke-width="2" />
      <line v-if="chart.budgetY !== null" :x1="LAYOUT.left" :x2="chart.endX" :y1="chart.budgetY" :y2="chart.budgetY" stroke="currentColor" stroke-width="2" />
      <path v-if="chart.forecastPath" :d="chart.forecastPath" fill="none" stroke="var(--lane-claude)" stroke-width="2" stroke-dasharray="5 4" />
      <path v-if="chart.actualPath" :d="chart.actualPath" fill="none" stroke="var(--lane-claude)" stroke-width="3" />
      <text v-for="t in chart.dayTicks" :key="t.label" :x="t.x" :y="LAYOUT.height - 8" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.75">{{ t.label }}</text>
    </svg>
    <details class="mt-2 text-[12.5px]">
      <summary class="cursor-pointer text-carbon-2">Show the chart as a table</summary>
      <table class="mt-2 text-[12.5px]" data-testid="unit-chart-table">
        <thead><tr><th scope="col" class="text-left pr-4">Day</th><th scope="col" class="text-right pr-4">Spent so far</th><th scope="col" class="text-right">Forecast</th></tr></thead>
        <tbody>
          <tr v-for="d in rows" :key="d.day">
            <td class="pr-4">{{ dayMonth(d.day) }}<span v-if="d.partial"> (not settled)</span></td>
            <td class="text-right pr-4">{{ d.cumulativeActualUsd === null ? '' : usd0(d.cumulativeActualUsd) }}</td>
            <td class="text-right">{{ d.cumulativeForecastUsd === null ? '' : usd0(d.cumulativeForecastUsd) }}</td>
          </tr>
        </tbody>
      </table>
    </details>
  </figure>
</template>
