<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartTrend, { type TrendSeries } from './charts/ChartTrend.client.vue'
import { TRAILING_MEAN_DAYS, trailingRatioMean } from './charts/chart-utils'
import { fmtUsd, signedPct } from '../../composables/useFormat'
import type { PerDeveloperDelta, PerDeveloperSeries } from '#shared/reports/per-developer'

const props = defineProps<{
  series: PerDeveloperSeries | null
  windowLabel?: string
}>()

const trendSeries = computed<TrendSeries[]>(() => {
  const pts = props.series?.points ?? []
  const mean = trailingRatioMean(
    pts.map((p) => p.spendUsd),
    pts.map((p) => p.activeDevelopers),
    TRAILING_MEAN_DAYS,
  )
  return [
    {
      name: 'Per active developer',
      key: 'per-developer',
      data: pts
        .filter((p) => p.perDeveloperUsd !== null)
        .map((p) => ({ x: p.day, y: p.perDeveloperUsd as number })),
      mean: pts
        .map((p, i) => ({ x: p.day, y: mean[i] }))
        .filter((p): p is { x: string; y: number } => p.y != null),
    },
  ]
})

const deltas = computed(() => {
  const d = props.series?.deltas
  if (!d) return null
  return [
    { label: 'per head', delta: d.perDeveloperUsd, format: (v: number) => fmtUsd(v) },
    {
      label: 'active developers',
      delta: d.activeDevelopers,
      format: (v: number) => v.toFixed(1),
    },
    { label: 'total spend', delta: d.totalSpendUsd, format: (v: number) => fmtUsd(v) },
  ]
})

const MOVED = 0.1

function toneOf(d: PerDeveloperDelta): string {
  if (d.deltaPct === null || Math.abs(d.deltaPct) < MOVED) return 'text-carbon-2'
  return d.deltaPct > 0 ? 'text-rag-amber' : 'text-rag-green'
}
</script>

<template>
  <UiCard data-testid="spend-per-developer-card">
    <div class="text-sm font-semibold text-carbon-1">Spend per active developer</div>
    <div class="text-[11px] text-carbon-3 mb-3">
      Daily attributed usage divided by developers active that day<template v-if="windowLabel">
        · {{ windowLabel }}</template
      >
    </div>

    <p v-if="!series" class="text-xs text-carbon-3 italic py-8 text-center">
      Loading per-developer spend…
    </p>

    <template v-else>
      <ClientOnly>
        <ChartTrend
          :series="trendSeries"
          :value-format="(v) => fmtUsd(v)"
          :height="200"
          :trailing-mean-days="TRAILING_MEAN_DAYS"
        />
      </ClientOnly>

      <div v-if="deltas" class="flex flex-wrap gap-x-6 gap-y-1 mt-3" data-testid="per-developer-deltas">
        <div v-for="d in deltas" :key="d.label" class="text-[11px] text-carbon-3">
          <span class="font-semibold tabular-nums mr-1.5" :class="toneOf(d.delta)">
            {{ d.delta.deltaPct === null ? 'n/a' : signedPct(d.delta.deltaPct) }}
          </span>
          <span>{{ d.label }}</span>
        </div>
      </div>
      <p v-else class="mt-3 text-[11px] text-carbon-3" data-testid="per-developer-no-deltas">
        Needs two full {{ series.deltaDays }}-day halves to compare.
      </p>

    </template>
  </UiCard>
</template>
