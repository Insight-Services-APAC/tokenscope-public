<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectAgentsMonth } from '#shared/agent-cost/project-section'
import { COST_PART_KEYS, COST_PART_LABEL, type CostPartKey } from '#shared/agent-cost/parts'
import { UNPRICED_USAGE_NOTE } from '#shared/usage/openai-surface'
import { fmtUsd } from '../../composables/useFormat'
import { niceMax, seriesColor } from '../../composables/useChartScale'

const props = defineProps<{ months: ProjectAgentsMonth[] }>()

const W = 720
const H = 200
const PAD = { top: 12, right: 8, bottom: 22, left: 52 }

const valueOf = (m: ProjectAgentsMonth, k: CostPartKey): number =>
  Number(k === 'build' ? m.build_usd : k === 'support' ? m.support_usd : k === 'run' ? m.run_usd : m.not_given_usd)

const max = computed(() => niceMax(Math.max(0, ...props.months.map((m) => Math.max(Number(m.total_usd), Number(m.budget_usd ?? 0))))))
const innerW = W - PAD.left - PAD.right
const innerH = H - PAD.top - PAD.bottom
const slot = computed(() => innerW / Math.max(1, props.months.length))
const barW = computed(() => Math.min(56, slot.value * 0.65))
const yOf = (v: number) => PAD.top + innerH - (v / max.value) * innerH

const bars = computed(() =>
  props.months.map((m, i) => {
    const x = PAD.left + i * slot.value + (slot.value - barW.value) / 2
    let acc = 0
    const segs = COST_PART_KEYS.map((k, ki) => {
      const v = valueOf(m, k)
      const y0 = yOf(acc)
      acc += v
      return { key: k, v, color: seriesColor(ki), y: yOf(acc), h: y0 - yOf(acc) }
    }).filter((s) => s.v > 0)
    return { m, x, segs, budgetY: m.budget_usd === null ? null : yOf(Number(m.budget_usd)) }
  }),
)
const reasonWord = (m: ProjectAgentsMonth) => (m.partial_reason === 'filling' ? 'still filling' : 'agent run cost not delivered yet')
const noteOf = (m: ProjectAgentsMonth): string => {
  const notes = [...(m.partial ? [reasonWord(m)] : []), ...(m.lower_bound ? [`at least: ${UNPRICED_USAGE_NOTE}`] : [])]
  return notes.length > 0 ? ` (${notes.join('; ')})` : ''
}
// why(invariant): in a month with unpriced usage a part of people's usage that reads zero is not known, never free; the agents' own run cost has its price.
const cellText = (m: ProjectAgentsMonth, k: CostPartKey): string => (m.lower_bound && k !== 'run' && valueOf(m, k) === 0 ? 'Unknown' : fmtUsd(valueOf(m, k)))
const tick = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`
</script>

<template>
  <figure class="m-0" data-testid="agent-parts-bars">
    <svg :viewBox="`0 0 ${W} ${H}`" class="w-full h-auto text-carbon" role="img" aria-label="Monthly cost in parts against the monthly budget">
      <g v-for="t in [0, 0.5, 1]" :key="t">
        <line :x1="PAD.left" :x2="W - PAD.right" :y1="yOf(max * t)" :y2="yOf(max * t)" stroke="currentColor" stroke-opacity="0.12" />
        <text :x="PAD.left - 6" :y="yOf(max * t) + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ tick(max * t) }}</text>
      </g>
      <g v-for="b in bars" :key="b.m.month" :data-testid="`agent-bar-${b.m.month}`" :data-partial="b.m.partial ? 'true' : undefined">
        <rect
          v-for="s in b.segs"
          :key="s.key"
          :x="b.x" :y="s.y" :width="barW" :height="s.h"
          :fill="s.color"
          :fill-opacity="b.m.partial ? 0.45 : undefined"
          :stroke="b.m.partial ? s.color : undefined"
          :stroke-dasharray="b.m.partial ? '3 2' : undefined"
        >
          <title>{{ b.m.label }} · {{ COST_PART_LABEL[s.key] }}: {{ fmtUsd(s.v) }}{{ noteOf(b.m) }}</title>
        </rect>
        <line v-if="b.budgetY !== null" :x1="b.x - 4" :x2="b.x + barW + 4" :y1="b.budgetY" :y2="b.budgetY" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 3" data-testid="agent-budget-line" />
        <text :x="b.x + barW / 2" :y="H - 6" text-anchor="middle" font-size="11" fill="currentColor" fill-opacity="0.75">{{ b.m.label.slice(0, 3) }}</text>
      </g>
    </svg>
    <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mt-1 list-none p-0" aria-label="Chart key">
      <li v-for="(k, ki) in COST_PART_KEYS" :key="k" class="inline-flex items-center gap-1.5">
        <span class="inline-block w-2.5 h-2.5 rounded-sm" :style="{ background: seriesColor(ki) }" aria-hidden="true" />{{ COST_PART_LABEL[k] }}
      </li>
      <li class="inline-flex items-center gap-1.5">
        <svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--color-brand-heart, currentColor)" stroke-width="2" stroke-dasharray="6 3" /></svg>Monthly budget
      </li>
      <li v-if="months.some((m) => m.lower_bound)" class="text-carbon-3 italic" data-testid="agent-lower-bound-note">Some months hold usage with no price yet, so their bars show the least they cost. The table names them.</li>
      <li v-if="months.some((m) => m.partial)" class="text-carbon-3 italic" data-testid="agent-partial-note">Faded, dashed bars are still filling or waiting for agent run cost. They are not a dip.</li>
    </ul>
    <details class="mt-2" data-testid="agent-parts-table">
      <summary class="cursor-pointer text-sm font-semibold text-brand-harmony">Show the chart as a table</summary>
      <div class="overflow-x-auto mt-2">
        <table class="w-full text-[13px] tabular-nums">
          <caption class="sr-only">Cost by month in parts, against the monthly budget.</caption>
          <thead>
            <tr class="text-left text-carbon-2">
              <th scope="col" class="pr-3 font-semibold">Month</th>
              <th v-for="k in COST_PART_KEYS" :key="k" scope="col" class="pr-3 font-semibold">{{ COST_PART_LABEL[k] }}</th>
              <th scope="col" class="font-semibold">Budget</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="m in months" :key="m.month">
              <th scope="row" class="pr-3 text-left font-normal">{{ m.label }}<span v-if="noteOf(m)" class="text-carbon-3">{{ noteOf(m) }}</span></th>
              <td v-for="k in COST_PART_KEYS" :key="k" class="pr-3">{{ cellText(m, k) }}</td>
              <td>{{ m.budget_usd === null ? 'none set' : fmtUsd(m.budget_usd) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>
  </figure>
</template>
