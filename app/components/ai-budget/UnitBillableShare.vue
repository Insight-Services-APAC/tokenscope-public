<script setup lang="ts">
import { computed } from 'vue'
import type { BillableShare } from '#shared/ai-budget/unit-opening'

const props = defineProps<{ billable: BillableShare }>()
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// why(invariant): a "YYYY-MM" label is read from its text, never through a Date, so no time zone can move it.
const monthName = (m: string): string => MONTH_ABBR[Number(m.slice(5, 7)) - 1] ?? m
const pct = (share: number | null): string => (share === null ? 'no figure' : `${Math.round(share * 100)}%`)
const HEIGHT = 36
const bars = computed(() =>
  props.billable.months.map((m) => ({
    ...m,
    label: monthName(m.month),
    h: m.share === null ? 0 : Math.max(1, Math.round(m.share * HEIGHT)),
    text: `${monthName(m.month)}${m.partial ? ' so far' : ''}: ${pct(m.share)}`,
  })),
)
const trendText = computed(() => `Billable share by month: ${bars.value.map((b) => b.text).join('; ')}.`)
</script>

<template>
  <div class="flex flex-wrap items-end gap-x-6 gap-y-2 mb-3" data-testid="unit-billable">
    <div class="min-w-0 flex-1 basis-72">
      <p class="m-0 text-[13px]" data-testid="unit-billable-sentence">{{ billable.sentence }}</p>
      <p class="m-0 mt-0.5 text-[12px] text-carbon-2" data-testid="unit-billable-basis">{{ billable.basis }}</p>
    </div>
    <figure class="m-0" data-testid="unit-billable-trend">
      <svg :width="bars.length * 30" :height="HEIGHT + 16" role="img" :aria-label="trendText" class="text-carbon">
        <defs>
          <pattern id="unit-billable-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="5" height="5" fill="white" fill-opacity="0.6" />
            <line x1="0" y1="0" x2="0" y2="5" stroke="currentColor" stroke-opacity="0.5" stroke-width="2" />
          </pattern>
        </defs>
        <g v-for="(b, i) in bars" :key="b.month">
          <rect :x="i * 30 + 4" :y="HEIGHT - b.h" width="20" :height="b.h" :fill="b.partial ? 'url(#unit-billable-hatch)' : 'currentColor'" :fill-opacity="b.partial ? 1 : 0.7" stroke="currentColor" :stroke-dasharray="b.partial ? '3 2' : undefined" :data-testid="`unit-billable-bar-${b.month}`" :data-partial="b.partial ? 'true' : 'false'" />
          <text :x="i * 30 + 14" :y="HEIGHT + 12" text-anchor="middle" font-size="10" fill="currentColor">{{ b.label }}</text>
        </g>
      </svg>
      <figcaption class="text-[11.5px] text-carbon-2">Last six months; hatched is this month, still filling.</figcaption>
      <ul class="sr-only" data-testid="unit-billable-trend-text">
        <li v-for="b in bars" :key="b.month">{{ b.text }}</li>
      </ul>
    </figure>
  </div>
</template>
