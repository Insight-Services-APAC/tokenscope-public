<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../../ui/Card.vue'
import ChartTrend from '../charts/ChartTrend.client.vue'
import LaneSwitchLink from '../LaneSwitchLink.vue'
import { computePeakDay } from '../charts/weekly-lanes'
import { shortDay, TRAILING_MEAN_DAYS } from '../charts/chart-utils'
import { fmtUsd } from '../../../composables/useFormat'
import type { TrendSeries } from './build-regional-trend'

const props = defineProps<{
  series: TrendSeries[]
  forecastFrom?: string
  windowLabel?: string
}>()

const stacked = ref(false)

const peakDay = computed(() =>
  computePeakDay(props.series, { excludeFrom: props.forecastFrom }),
)

function compactUsd(v: number): string {
  const a = Math.abs(v)
  if (a >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`
  if (a >= 1_000) return `$${(v / 1_000).toFixed(1)}K`
  return `$${v.toFixed(0)}`
}
</script>

<template>
  <UiCard data-testid="regional-trend-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-3">
      <div class="min-w-0">
        <div class="text-sm font-semibold text-carbon-1">Spend trend</div>
        <div class="text-[11px] text-carbon-3 truncate">
          Daily attributed usage by provider<template v-if="windowLabel"> · {{ windowLabel }}</template><span
            class="hidden print:inline"
            data-testid="regional-trend-mode-print"
          > · {{ stacked ? 'stacked total' : 'lines by provider' }}</span>
        </div>
      </div>

      <div
        class="inline-flex p-0.5 bg-calm-2 rounded-lg gap-0.5 shrink-0 print:hidden"
        role="group"
        aria-label="Trend display mode"
      >
        <button
          type="button"
          class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
          :class="!stacked ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
          :aria-pressed="!stacked"
          data-testid="regional-trend-lines"
          @click="stacked = false"
        >Lines</button>
        <button
          type="button"
          class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
          :class="stacked ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
          :aria-pressed="stacked"
          data-testid="regional-trend-stacked"
          @click="stacked = true"
        >Stacked total</button>
      </div>
    </div>

    <p
      v-if="peakDay"
      class="mb-2 text-[11px] text-carbon-2"
      data-testid="regional-trend-peak-day"
    >
      Peak day: <b>{{ shortDay(peakDay.day) }}</b> · {{ fmtUsd(peakDay.totalUsd) }}
    </p>

    <ClientOnly>
      <ChartTrend
        :series="series"
        :forecast-from="forecastFrom"
        :stacked="stacked"
        :value-format="compactUsd"
        :height="300"
        :trailing-mean-days="TRAILING_MEAN_DAYS"
      />
    </ClientOnly>

    <p
      v-if="forecastFrom"
      class="mt-2 text-[11px] text-carbon-3 italic"
      data-testid="regional-trend-projected-note"
    >
      dashed = run-rate projection to month-end
    </p>
    <LaneSwitchLink label="See the chargeback trend" />
  </UiCard>
</template>
