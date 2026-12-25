<script setup lang="ts">
import { computed, ref } from 'vue'
import type { OutlookBudgetChange, OutlookChart } from '#shared/schemas/project-outlook'
import { monthShort } from '#shared/format/month-words'
import { useChartWidth } from '../../composables/useChartWidth'
import { compactUsd } from '../ai-budget/chart-geometry'
import { codexUsdText } from '../ai-budget/view-state'
import { buildOutlookGeometry } from './outlook-geometry'

const props = defineProps<{ chart: OutlookChart; usedUsd: string; budgetUsd: string | null; lowerBound?: boolean; wide?: boolean }>()

const CHAR_PX = 6.6
const LABEL_ABOVE = 12
const LABEL_BELOW = 3
const box = ref<HTMLElement | null>(null)
const boxWidth = useChartWidth(box, props.wide ? 1400 : 560)
const LAYOUT = computed(() => ({ width: boxWidth.value, height: 280, left: 52, right: 16, top: 18, bottom: 34 }))
const g = computed(() => buildOutlookGeometry(props.chart, LAYOUT.value))
const baseY = computed(() => LAYOUT.value.height - LAYOUT.value.bottom)
const wholeUsd = (v: string | number) => `$${Math.round(Number(v)).toLocaleString('en-US')}`
// why(invariant): a lower bound is rounded down, never up past what is known, and under a dollar it keeps its cents or reads Unknown, so the label never says "at least $0".
const spentLabel = (usd: number) => {
  if (!props.lowerBound) return wholeUsd(usd)
  return usd < 1 ? codexUsdText(usd, true) : `at least ${wholeUsd(Math.floor(usd))}`
}
const usedLabel = computed(() => spentLabel(Number(props.usedUsd)))
const todayText = computed(() => `${usedLabel.value} ${props.chart.labels.today}`)
// why(invariant): the label stands right of today's line, else left of it, else over it, wherever it is whole: a long amount on a narrow chart fits on neither side in the middle of a month.
const todayLabel = computed(() => {
  const x = g.value.todayX
  const wide = todayText.value.length * CHAR_PX * 1.15
  const edge = LAYOUT.value.width
  if (x + 8 + wide <= edge) return { x: x + 8, anchor: 'start', left: x + 8 }
  if (x - 8 - wide >= 0) return { x: x - 8, anchor: 'end', left: x - 8 - wide }
  return { x: edge, anchor: 'end', left: edge - wide }
})
const flatBudgetText = computed(() => (props.budgetUsd ? `Budget ${wholeUsd(props.budgetUsd)}` : 'Budget'))
// why(invariant): the budget's label goes under its line where it would run into today's label at the top of the chart.
const flatBudgetY = computed(() => {
  const over = (g.value.budgetY ?? 0) - 6
  const right = LAYOUT.value.left + 4 + flatBudgetText.value.length * CHAR_PX * 1.1
  return Math.abs(over - (LAYOUT.value.top + 10)) < LABEL_ABOVE + LABEL_BELOW && right > todayLabel.value.left ? over + 6 + LABEL_ABOVE + 2 : over
})
// why(invariant): a budget whose period ended or began was asked for and approved by nobody, so those cells stay empty and the change says what happened instead
const periodEdge = (c: OutlookBudgetChange) => c.kind === 'ended' || c.kind === 'started'
const askedWords = (c: OutlookBudgetChange) => (periodEdge(c) ? '' : c.via === 'request' ? (c.asked_by ?? 'not recorded') : 'no request, set directly')
const approvedWords = (c: OutlookBudgetChange) => (periodEdge(c) ? '' : (c.approved_by ?? 'not recorded'))
const signedUsd = (v: string) => `${Number(v) < 0 ? '-' : '+'}${wholeUsd(Math.abs(Number(v)))}`
// why(invariant): on a frame of several months the line is a running total, so a change names its amount a month to keep it apart from the line's level
const aMonth = () => (props.chart.budget_running ? ' a month' : '')
// why(invariant): a month is a UTC bucket named from its own YYYY-MM, never through a clock or a time zone.
const monthWords = (m: string) => `${monthShort(Number(m.slice(5, 7))) ?? m} ${m.slice(0, 4)}`
// why(invariant): on a frame of several months a change takes effect from a month (an end mid-month from the month after) and states that month's budget, so two changes in one month each name the month's total rather than a level for one day.
const moved = (c: OutlookBudgetChange) => {
  const dir = `budget ${Number(c.amount_usd) < 0 ? 'down' : 'up'} ${wholeUsd(Math.abs(Number(c.amount_usd)))}${aMonth()}`
  return c.month ? `${dir} from ${monthWords(c.month)} (${monthWords(c.month)}: ${wholeUsd(c.budget_after_usd)} a month)` : `${dir} to ${wholeUsd(c.budget_after_usd)}${aMonth()}`
}
const afterHeading = computed(() => (props.chart.budget_running ? "Month's budget" : 'Budget after'))
const changeWords = (c: OutlookBudgetChange) =>
  periodEdge(c)
    ? `${c.label}: ${c.kind === 'ended' ? 'Budget period ended' : 'Budget period began'}, ${moved(c)}.`
    : `${c.label}: ${moved(c)}. Asked by: ${askedWords(c)}. Approved by: ${approvedWords(c)}.`
const kindWords = (c: OutlookBudgetChange) => (c.kind === 'ended' ? 'Budget period ended' : c.kind === 'started' ? 'Budget period began' : '')
const markAnchor = (x: number) => (x > LAYOUT.value.width - 150 ? 'end' : 'start')
// why(invariant): a change on the chart's last day gets no label of its own: the axis already names that day and the list under the chart gives the amount, and a label there lands on the axis label
const labelled = (c: OutlookBudgetChange) => c.x < props.chart.days_total - 1
const markText = (c: OutlookBudgetChange) => `${signedUsd(c.amount_usd)}, ${c.label}`
// why(invariant): a mark paints to 7.25 px (r 6 plus half its 2.5 stroke); labels keep a further 1.25 px clear of it
const MARK_R = 6 + 2.5
const plotY = (y: number) => Math.min(baseY.value - LABEL_BELOW, Math.max(LAYOUT.value.top + LABEL_ABOVE, y))
// why(invariant): the line's "Budget" label takes the first place that touches no change mark and stays inside the plot: over its line at the right edge, then left of the marks there, then higher or lower at either, nearest first; with no such place it stays at the right edge inside the plot
const budgetLabel = computed(() => {
  const end = g.value.budgetEnd
  if (!end) return null
  const text = `Budget ${wholeUsd(end.usd)}`
  const width = text.length * CHAR_PX * 1.1
  const marks = g.value.budgetMarks
  const edge = LAYOUT.value.width - LAYOUT.value.right - 2
  const fits = (right: number, y: number) =>
    right - width >= LAYOUT.value.left + 2 &&
    y - LABEL_ABOVE >= LAYOUT.value.top &&
    y + LABEL_BELOW <= baseY.value &&
    marks.every((m) => m.x + MARK_R < right - width || m.x - MARK_R > right || m.y + MARK_R < y - LABEL_ABOVE || m.y - MARK_R > y + LABEL_BELOW)
  const home = end.y - 6
  let shifted = edge
  for (const m of [...marks].sort((a, b) => b.x - a.x)) {
    if (m.x + MARK_R >= shifted - width && m.x - MARK_R <= shifted && m.y + MARK_R >= home - LABEL_ABOVE && m.y - MARK_R <= home + LABEL_BELOW) shifted = m.x - MARK_R - 2
  }
  const candidates: [number, number][] = [[edge, home], [shifted, home]]
  for (let step = 1; step * 4 <= LAYOUT.value.height; step++) {
    candidates.push([edge, home - step * 4], [edge, home + step * 4], [shifted, home - step * 4], [shifted, home + step * 4])
  }
  const [x, y] = candidates.find(([r, yy]) => fits(r, yy)) ?? [edge, plotY(home)]
  return { text, x, y, left: x - width }
})
// why(invariant): a mark label that would share space with the "Budget" label goes below its mark, else above the "Budget" label, else stays above its mark; each place is checked against the label and the plot
const markLabelY = (m: { x: number; y: number; change: OutlookBudgetChange }, i: number) => {
  const above = m.y - 9 - (i % 2) * 13
  const label = budgetLabel.value
  if (!label) return above
  const width = markText(m.change).length * CHAR_PX
  const left = markAnchor(m.x) === 'end' ? m.x - 9 - width : m.x + 9
  const clear = (y: number) =>
    left + width <= label.left || left >= label.x || y + LABEL_BELOW <= label.y - LABEL_ABOVE || y - LABEL_ABOVE >= label.y + LABEL_BELOW
  const inPlot = (y: number) => y - LABEL_ABOVE >= LAYOUT.value.top && y + LABEL_BELOW <= baseY.value
  return [above, m.y + 20, label.y - LABEL_ABOVE - LABEL_BELOW - 2].find((y) => clear(y) && inPlot(y)) ?? above
}
</script>

<template>
  <figure ref="box" class="m-0" data-testid="outlook-chart">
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
        <text v-if="budgetLabel" :x="budgetLabel.x" :y="budgetLabel.y" text-anchor="end" font-size="12" fill="var(--color-brand-heart, currentColor)" data-testid="outlook-budget-label">{{ budgetLabel.text }}</text>
        <g v-for="(m, i) in g.budgetMarks" :key="m.change.day + i" :data-testid="`outlook-budget-mark-${i}`">
          <title>{{ changeWords(m.change) }}</title>
          <line :x1="m.x" :x2="m.x" :y1="m.y + 6" :y2="baseY" stroke="var(--color-brand-heart, currentColor)" stroke-dasharray="2 3" stroke-opacity="0.7" />
          <circle :cx="m.x" :cy="m.y" r="6" fill="white" stroke="var(--color-brand-heart, currentColor)" stroke-width="2.5" />
          <text v-if="labelled(m.change)" :x="m.x + (markAnchor(m.x) === 'end' ? -9 : 9)" :y="markLabelY(m, i)" :text-anchor="markAnchor(m.x)" font-size="11" fill="currentColor">{{ markText(m.change) }}</text>
        </g>
      </g>
      <g v-else-if="g.budgetY !== null">
        <line :x1="LAYOUT.left" :x2="LAYOUT.width - LAYOUT.right" :y1="g.budgetY" :y2="g.budgetY" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 4" data-testid="outlook-budget-line" />
        <text :x="LAYOUT.left + 4" :y="flatBudgetY" font-size="12" fill="var(--color-brand-heart, currentColor)" data-testid="outlook-flat-budget">{{ flatBudgetText }}</text>
      </g>
      <path v-if="g.settledPath" :d="g.settledPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" />
      <path v-if="g.partialPath" :d="g.partialPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" stroke-dasharray="2 3" data-testid="outlook-partial" />
      <path v-if="g.forecastPath" :d="g.forecastPath" fill="none" stroke="var(--color-brand-harmony, currentColor)" stroke-width="3" stroke-dasharray="3 6" data-testid="outlook-forecast" />
      <circle :cx="g.todayDot.x" :cy="g.todayDot.y" r="5" fill="var(--color-brand-harmony, currentColor)" />
      <line :x1="g.todayX" :x2="g.todayX" :y1="LAYOUT.top" :y2="baseY" stroke="currentColor" stroke-opacity="0.35" stroke-dasharray="2 3" />
      <text :x="todayLabel.x" :y="LAYOUT.top + 10" :text-anchor="todayLabel.anchor" font-size="12" font-weight="700" fill="currentColor" data-testid="outlook-today">{{ todayText }}</text>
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
              <td class="py-1 pr-3 text-right">{{ spentLabel(Number(r.spent_usd)) }}</td>
              <td v-if="chart.budget_usd !== null" class="py-1 text-right">${{ Number(r.pace_usd ?? 0).toLocaleString('en-US', { maximumFractionDigits: 0 }) }}</td>
            </tr>
          </tbody>
        </table>
        <table v-if="chart.budget_changes && chart.budget_changes.length > 0" class="w-full text-[13px] tabular-nums mt-3" data-testid="outlook-budget-changes-table">
          <caption class="sr-only">Each approved change to the budget inside this period: the day, the amount a month added, the budget a month after it, who asked and who approved.</caption>
          <thead>
            <tr class="text-left text-carbon-2">
              <th scope="col" class="py-1 pr-3">Budget changed</th>
              <th scope="col" class="py-1 pr-3 text-right">Change</th>
              <th scope="col" class="py-1 pr-3 text-right">{{ afterHeading }}</th>
              <th scope="col" class="py-1 pr-3">Asked by</th>
              <th scope="col" class="py-1">Approved by</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(c, i) in chart.budget_changes" :key="c.day + i" class="border-t border-calm-2">
              <th scope="row" class="py-1 pr-3 text-left font-medium">{{ c.label }}<span v-if="kindWords(c)" class="block font-normal text-carbon-3">{{ kindWords(c) }}</span></th>
              <td class="py-1 pr-3 text-right">{{ signedUsd(c.amount_usd) }}</td>
              <td class="py-1 pr-3 text-right">{{ wholeUsd(c.budget_after_usd) }}<span v-if="c.month" class="block font-normal text-carbon-3">{{ monthWords(c.month) }}</span></td>
              <td class="py-1 pr-3">{{ askedWords(c) }}</td>
              <td class="py-1">{{ approvedWords(c) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </figure>
</template>
