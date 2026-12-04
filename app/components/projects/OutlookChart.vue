<script setup lang="ts">
import { computed } from 'vue'
import type { OutlookChart } from '#shared/schemas/project-outlook'
import { compactUsd } from '../ai-budget/chart-geometry'
import { buildOutlookGeometry } from './outlook-geometry'

const props = defineProps<{ chart: OutlookChart; usedUsd: string; budgetUsd: string | null }>()

const LAYOUT = { width: 560, height: 280, left: 52, right: 16, top: 18, bottom: 34 }
const g = computed(() => buildOutlookGeometry(props.chart, LAYOUT))
const baseY = LAYOUT.height - LAYOUT.bottom
const todayLabelX = computed(() => (g.value.todayX > LAYOUT.width - 120 ? g.value.todayX - 8 : g.value.todayX + 8))
const todayAnchor = computed(() => (g.value.todayX > LAYOUT.width - 120 ? 'end' : 'start'))
</script>

<template>
  <figure class="m-0" data-testid="outlook-chart">
    <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mb-2 list-none p-0" aria-label="Chart key">
      <li class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" /></svg>
        Spent so far
      </li>
      <li v-if="chart.pace_end_usd !== null" class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="currentColor" stroke-opacity="0.55" stroke-width="2" /></svg>
        Even pace
      </li>
      <li v-if="chart.forecast" class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" stroke-dasharray="3 4" /></svg>
        Forecast
      </li>
      <li v-if="chart.budget_usd !== null" class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 4" /></svg>
        Budget
      </li>
    </ul>
    <svg :viewBox="`0 0 ${LAYOUT.width} ${LAYOUT.height}`" class="w-full h-auto text-carbon" role="img" :aria-label="chart.aria_label">
      <g v-for="tk in g.ticks" :key="tk.value">
        <line :x1="LAYOUT.left" :x2="LAYOUT.width - LAYOUT.right" :y1="tk.y" :y2="tk.y" stroke="currentColor" stroke-opacity="0.12" />
        <text :x="LAYOUT.left - 6" :y="tk.y + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ compactUsd(tk.value) }}</text>
      </g>
      <path v-if="g.pacePath" :d="g.pacePath" fill="none" stroke="currentColor" stroke-opacity="0.55" stroke-width="2" data-testid="outlook-pace" />
      <g v-if="g.budgetY !== null">
        <line :x1="LAYOUT.left" :x2="LAYOUT.width - LAYOUT.right" :y1="g.budgetY" :y2="g.budgetY" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 4" data-testid="outlook-budget-line" />
        <text :x="LAYOUT.left + 4" :y="g.budgetY - 6" font-size="12" fill="var(--color-brand-heart, currentColor)">Budget {{ budgetUsd ? `$${Math.round(Number(budgetUsd)).toLocaleString('en-US')}` : '' }}</text>
      </g>
      <path v-if="g.settledPath" :d="g.settledPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" />
      <path v-if="g.partialPath" :d="g.partialPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" stroke-dasharray="2 3" data-testid="outlook-partial" />
      <path v-if="g.forecastPath" :d="g.forecastPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" stroke-dasharray="3 6" data-testid="outlook-forecast" />
      <circle :cx="g.todayDot.x" :cy="g.todayDot.y" r="5" fill="var(--color-brand-harmony, currentColor)" />
      <line :x1="g.todayX" :x2="g.todayX" :y1="LAYOUT.top" :y2="baseY" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="2 3" />
      <text :x="todayLabelX" :y="LAYOUT.top + 10" :text-anchor="todayAnchor" font-size="12" font-weight="700" fill="currentColor">${{ Math.round(Number(usedUsd)).toLocaleString('en-US') }} {{ chart.labels.today === 'today' ? 'today' : chart.labels.today }}</text>
      <text :x="g.startX" :y="LAYOUT.height - 12" font-size="11" fill="currentColor" fill-opacity="0.75">{{ chart.labels.start }}</text>
      <text :x="g.endX" :y="LAYOUT.height - 12" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ chart.labels.end }}</text>
    </svg>
    <details class="mt-2" data-testid="outlook-chart-table">
      <summary class="cursor-pointer text-sm font-semibold text-brand-harmony">Show the chart as a table</summary>
      <div class="overflow-x-auto mt-2">
        <table class="w-full text-[13px] tabular-nums">
          <caption class="sr-only">Cumulative spend at the end of each period, against the even-pace line to the budget.</caption>
          <thead>
            <tr class="text-left text-carbon-2">
              <th scope="col" class="py-1 pr-3">Up to</th>
              <th scope="col" class="py-1 pr-3 text-right">Spent</th>
              <th v-if="chart.budget_usd !== null" scope="col" class="py-1 text-right">Even pace</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in chart.table" :key="r.label" class="border-t border-calm-2">
              <th scope="row" class="py-1 pr-3 text-left font-medium">{{ r.label }}</th>
              <td class="py-1 pr-3 text-right">${{ Number(r.spent_usd).toLocaleString('en-US', { maximumFractionDigits: 0 }) }}</td>
              <td v-if="chart.budget_usd !== null" class="py-1 text-right">${{ Number(r.pace_usd ?? 0).toLocaleString('en-US', { maximumFractionDigits: 0 }) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </figure>
</template>
