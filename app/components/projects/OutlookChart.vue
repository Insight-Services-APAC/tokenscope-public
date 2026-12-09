<script setup lang="ts">
import { computed } from 'vue'
import type { OutlookBudgetChange, OutlookChart } from '#shared/schemas/project-outlook'
import { compactUsd } from '../ai-budget/chart-geometry'
import { buildOutlookGeometry } from './outlook-geometry'

const props = defineProps<{ chart: OutlookChart; usedUsd: string; budgetUsd: string | null }>()

const LAYOUT = { width: 560, height: 280, left: 52, right: 16, top: 18, bottom: 34 }
const g = computed(() => buildOutlookGeometry(props.chart, LAYOUT))
const baseY = LAYOUT.height - LAYOUT.bottom
const todayLabelX = computed(() => (g.value.todayX > LAYOUT.width - 120 ? g.value.todayX - 8 : g.value.todayX + 8))
const todayAnchor = computed(() => (g.value.todayX > LAYOUT.width - 120 ? 'end' : 'start'))
const wholeUsd = (v: string | number) => `$${Math.round(Number(v)).toLocaleString('en-US')}`
// why(invariant): a budget whose period ended or began was asked for and approved by nobody, so those cells stay empty and the change says what happened instead
const periodEdge = (c: OutlookBudgetChange) => c.kind === 'ended' || c.kind === 'started'
const askedWords = (c: OutlookBudgetChange) => (periodEdge(c) ? '' : c.via === 'request' ? (c.asked_by ?? 'not recorded') : 'no request, set directly')
const approvedWords = (c: OutlookBudgetChange) => (periodEdge(c) ? '' : (c.approved_by ?? 'not recorded'))
const signedUsd = (v: string) => `${Number(v) < 0 ? '-' : '+'}${wholeUsd(Math.abs(Number(v)))}`
const moved = (c: OutlookBudgetChange) => `budget ${Number(c.amount_usd) < 0 ? 'down' : 'up'} ${wholeUsd(Math.abs(Number(c.amount_usd)))} to ${wholeUsd(c.budget_after_usd)}`
const changeWords = (c: OutlookBudgetChange) =>
  periodEdge(c)
    ? `${c.label}: ${c.kind === 'ended' ? 'Budget period ended' : 'Budget period began'}, ${moved(c)}.`
    : `${c.label}: ${moved(c)}. Asked by: ${askedWords(c)}. Approved by: ${approvedWords(c)}.`
const kindWords = (c: OutlookBudgetChange) => (c.kind === 'ended' ? 'Budget period ended' : c.kind === 'started' ? 'Budget period began' : '')
const markAnchor = (x: number) => (x > LAYOUT.width - 150 ? 'end' : 'start')
const CHAR_PX = 6.6
// why(invariant): a change on the chart's last day gets no label of its own: the axis already names that day and the list under the chart gives the amount, and a label there lands on the axis label
const labelled = (c: OutlookBudgetChange) => c.x < props.chart.days_total - 1
const markText = (c: OutlookBudgetChange) => `${signedUsd(c.amount_usd)}, ${c.label}`
// why(invariant): a mark label that would share space with the line's own "Budget" label, on either side of its mark, goes below the mark instead
const markLabelY = (m: { x: number; y: number; change: OutlookBudgetChange }, i: number, end: { usd: number; y: number } | null | undefined) => {
  const above = m.y - 9 - (i % 2) * 13
  if (!end) return above
  const width = markText(m.change).length * CHAR_PX
  const left = markAnchor(m.x) === 'end' ? m.x - 9 - width : m.x + 9
  const budgetLeft = LAYOUT.width - LAYOUT.right - 2 - `Budget ${wholeUsd(end.usd)}`.length * CHAR_PX * 1.1
  return left + width > budgetLeft && Math.abs(above - (end.y - 6)) < 16 ? m.y + 20 : above
}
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
      <li v-if="chart.budget_usd !== null || chart.budget_start_usd !== undefined" class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 4" /></svg>
        Budget
      </li>
      <li v-if="g.budgetMarks.length > 0" class="inline-flex items-center gap-1.5" data-testid="outlook-budget-change-key">
        <svg width="14" height="14" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="white" stroke="var(--color-brand-heart, currentColor)" stroke-width="2.5" /></svg>
        Budget change
      </li>
    </ul>
    <svg :viewBox="`0 0 ${LAYOUT.width} ${LAYOUT.height}`" class="w-full h-auto text-carbon" role="img" :aria-label="chart.aria_label">
      <g v-for="tk in g.ticks" :key="tk.value">
        <line :x1="LAYOUT.left" :x2="LAYOUT.width - LAYOUT.right" :y1="tk.y" :y2="tk.y" stroke="currentColor" stroke-opacity="0.12" />
        <text :x="LAYOUT.left - 6" :y="tk.y + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ compactUsd(tk.value) }}</text>
      </g>
      <path v-if="g.pacePath" :d="g.pacePath" fill="none" stroke="currentColor" stroke-opacity="0.55" stroke-width="2" data-testid="outlook-pace" />
      <g v-if="g.budgetPath" data-testid="outlook-budget-steps">
        <path :d="g.budgetPath" fill="none" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 4" data-testid="outlook-budget-line" />
        <text :x="LAYOUT.width - LAYOUT.right - 2" :y="(g.budgetEnd?.y ?? 0) - 6" text-anchor="end" font-size="12" fill="var(--color-brand-heart, currentColor)">Budget {{ wholeUsd(g.budgetEnd?.usd ?? 0) }}</text>
        <g v-for="(m, i) in g.budgetMarks" :key="m.change.day + i" :data-testid="`outlook-budget-mark-${i}`">
          <title>{{ changeWords(m.change) }}</title>
          <line :x1="m.x" :x2="m.x" :y1="m.y + 6" :y2="baseY" stroke="var(--color-brand-heart, currentColor)" stroke-dasharray="2 3" stroke-opacity="0.7" />
          <circle :cx="m.x" :cy="m.y" r="6" fill="white" stroke="var(--color-brand-heart, currentColor)" stroke-width="2.5" />
          <text v-if="labelled(m.change)" :x="m.x + (markAnchor(m.x) === 'end' ? -9 : 9)" :y="markLabelY(m, i, g.budgetEnd)" :text-anchor="markAnchor(m.x)" font-size="11" fill="currentColor">{{ markText(m.change) }}</text>
        </g>
      </g>
      <g v-else-if="g.budgetY !== null">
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
    <ul v-if="chart.budget_changes && chart.budget_changes.length > 0" class="list-none p-0 mt-2 space-y-0.5 text-[12px] text-carbon-2" data-testid="outlook-budget-changes">
      <li v-for="(c, i) in chart.budget_changes" :key="c.day + i">{{ changeWords(c) }}</li>
    </ul>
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
        <table v-if="chart.budget_changes && chart.budget_changes.length > 0" class="w-full text-[13px] tabular-nums mt-3" data-testid="outlook-budget-changes-table">
          <caption class="sr-only">Each approved change to the budget inside this period: the day, the amount added, the budget after it, who asked and who approved.</caption>
          <thead>
            <tr class="text-left text-carbon-2">
              <th scope="col" class="py-1 pr-3">Budget changed</th>
              <th scope="col" class="py-1 pr-3 text-right">Change</th>
              <th scope="col" class="py-1 pr-3 text-right">Budget after</th>
              <th scope="col" class="py-1 pr-3">Asked by</th>
              <th scope="col" class="py-1">Approved by</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(c, i) in chart.budget_changes" :key="c.day + i" class="border-t border-calm-2">
              <th scope="row" class="py-1 pr-3 text-left font-medium">{{ c.label }}<span v-if="kindWords(c)" class="block font-normal text-carbon-3">{{ kindWords(c) }}</span></th>
              <td class="py-1 pr-3 text-right">{{ signedUsd(c.amount_usd) }}</td>
              <td class="py-1 pr-3 text-right">{{ wholeUsd(c.budget_after_usd) }}</td>
              <td class="py-1 pr-3">{{ askedWords(c) }}</td>
              <td class="py-1">{{ approvedWords(c) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </figure>
</template>
