<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import ChartTrend from '../charts/ChartTrend.client.vue'
import { TRAILING_MEAN_DAYS } from '../charts/chart-utils'
import type { TrendSeries } from './build-trend'
import type { ActiveTrend } from '#shared/reports/types'

const props = defineProps<{
  active: ActiveTrend | null
  windowLabel?: string
}>()

const series = computed<TrendSeries[]>(() => {
  const pts = props.active?.series ?? []
  return [
    { name: 'Claude Code', key: 'claude-code', data: pts.map((p) => ({ x: p.day, y: p.claudeCode })) },
    { name: 'GitHub Copilot', key: 'copilot-cli', data: pts.map((p) => ({ x: p.day, y: p.copilot })) },
  ]
})

function devCount(v: number): string {
  return String(Math.round(v))
}
</script>

<template>
  <UiCard data-testid="across-active-trend-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-3">
      <div class="min-w-0">
        <div class="text-sm font-semibold text-carbon-1">Active developers over time</div>
        <div class="text-[11px] text-carbon-3 truncate">
          Distinct developers per tool, per day<template v-if="windowLabel"> · {{ windowLabel }}</template>
        </div>
      </div>
    </div>

    <p v-if="!active" class="text-xs text-carbon-3 italic py-8 text-center">Loading developer activity…</p>
    <ClientOnly v-else>
      <ChartTrend
        empty-label="No Claude Code or Copilot CLI sessions in this window — this chart counts developers in those two lanes, so other surfaces' spend does not appear here."
        :series="series"
        :value-format="devCount"
        :height="240"
        integer-axis
        :trailing-mean-days="TRAILING_MEAN_DAYS"
      />
    </ClientOnly>

    <p class="mt-2 text-[11px] text-carbon-3 leading-snug">
      A developer active in both tools is counted in each line — the two are not additive.
    </p>
  </UiCard>
</template>
