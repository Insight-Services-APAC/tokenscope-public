<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartTrend from './charts/ChartTrend.client.vue'
import ChartWeeklyLanes from './charts/ChartWeeklyLanes.client.vue'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { computePeakDay } from './charts/weekly-lanes'
import { shortDay } from './charts/chart-utils'
import type { ChargeDailyPoint } from '#shared/reports/types'
import type { BuiltChargebackTrend } from './build-chargeback-trend'
import type { BuiltWeeklyLanes } from './charts/weekly-lanes'

const props = defineProps<{
  series: ChargeDailyPoint[]
  built?: BuiltChargebackTrend | null
  builtWeekly?: BuiltWeeklyLanes | null
  laneMode?: boolean
  windowLabel?: string
}>()

const laneMode = computed(() => props.laneMode ?? (props.built?.series.length ?? 0) > 0)
const laneSeries = computed(() => props.built?.series ?? [])

const grain = ref<'weekly' | 'daily'>('weekly')
const unit = ref<'usd' | 'share'>('usd')

const weekly = computed(() => props.builtWeekly ?? null)
const hasWeekly = computed(() =>
  Boolean(weekly.value && weekly.value.series.some((s) => s.data.some((p) => p.y !== 0))),
)
const showWeekly = computed(() => laneMode.value && grain.value === 'weekly' && hasWeekly.value)
const showDaily = computed(
  () => laneMode.value && (grain.value === 'daily' || !hasWeekly.value) && laneSeries.value.length > 0,
)

const peakDay = computed(() =>
  computePeakDay(laneSeries.value, { excludeFrom: props.built?.forecastFrom }),
)

const deltaText = computed(() => {
  const d = weekly.value?.delta
  if (!d) return null
  const dir = (v: number) => (v >= 0 ? 'up' : 'down')
  const mom =
    d.nonCodeMomPct == null
      ? ''
      : `, ${dir(d.nonCodeMomPct)} ${fmtPct(Math.abs(d.nonCodeMomPct))} MoM`
  const pts =
    d.nonCodeShareDeltaPts == null
      ? ''
      : `, ${dir(d.nonCodeShareDeltaPts)} ${(Math.abs(d.nonCodeShareDeltaPts) * 100).toFixed(1)} pts`
  return (
    `Non-Code surfaces ${fmtUsd(d.nonCodeAvgWeekUsd)}/wk${mom}` +
    ` · share ${fmtPct(d.nonCodeSharePct)}${pts}`
  )
})

const totalSeries = computed(() => [
  {
    name: 'Anthropic',
    key: 'claude-code',
    data: props.series.map((d) => ({ x: d.day, y: d.chargeUsd })),
  },
])

function compactUsd(v: number): string {
  const a = Math.abs(v)
  if (a >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`
  if (a >= 1_000) return `$${(v / 1_000).toFixed(1)}K`
  return `$${v.toFixed(0)}`
}
</script>

<template>
  <UiCard data-testid="chargeback-trend-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-3">
      <div class="min-w-0">
        <div class="text-sm font-semibold text-carbon-1">Chargeback trend</div>
        <div class="text-[11px] text-carbon-3 truncate">
          <template v-if="showWeekly">Weekly Anthropic chargeback by surface · billed</template>
          <template v-else-if="laneMode">Daily Anthropic chargeback by surface · billed</template>
          <template v-else>Daily Anthropic chargeback</template>
          <template v-if="windowLabel"> · {{ windowLabel }}</template><span
            v-if="showWeekly && unit === 'share'"
            class="hidden print:inline"
            data-testid="chargeback-trend-unit-print"
          > · share % of each week</span>
        </div>
        <p
          v-if="laneMode && deltaText"
          class="mt-1 text-[12px] text-carbon-2"
          data-testid="chargeback-trend-delta"
        >
          {{ deltaText }} <span class="text-carbon-3">(last complete 4 weeks vs prior 4)</span>
        </p>
      </div>

      <div v-if="laneMode && hasWeekly" class="flex items-center gap-2 shrink-0 print:hidden">
        <div class="inline-flex p-0.5 bg-calm-2 rounded-lg gap-0.5" role="group" aria-label="Trend grain">
          <button
            type="button"
            class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
            :class="grain === 'weekly' ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
            :aria-pressed="grain === 'weekly'"
            data-testid="chargeback-trend-grain-weekly"
            @click="grain = 'weekly'"
          >Weekly</button>
          <button
            type="button"
            class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
            :class="grain === 'daily' ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
            :aria-pressed="grain === 'daily'"
            data-testid="chargeback-trend-grain-daily"
            @click="grain = 'daily'"
          >Daily</button>
        </div>
        <div
          v-if="grain === 'weekly'"
          class="inline-flex p-0.5 bg-calm-2 rounded-lg gap-0.5"
          role="group"
          aria-label="Weekly value mode"
        >
          <button
            type="button"
            class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
            :class="unit === 'usd' ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
            :aria-pressed="unit === 'usd'"
            data-testid="chargeback-trend-unit-usd"
            @click="unit = 'usd'"
          >$</button>
          <button
            type="button"
            class="px-3 py-1 text-[11px] font-semibold rounded-md transition-colors"
            :class="unit === 'share' ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
            :aria-pressed="unit === 'share'"
            data-testid="chargeback-trend-unit-share"
            @click="unit = 'share'"
          >share %</button>
        </div>
      </div>
    </div>

    <p
      v-if="showDaily && peakDay"
      class="mb-2 text-[11px] text-carbon-2"
      data-testid="chargeback-trend-peak-day"
    >
      Peak day: <b>{{ shortDay(peakDay.day) }}</b> · {{ fmtUsd(peakDay.totalUsd) }}
    </p>

    <ClientOnly v-if="showWeekly">
      <ChartWeeklyLanes
        :weeks="weekly!.weeks"
        :series="weekly!.series"
        :share-series="weekly!.shareSeries"
        :mode="unit"
        :in-progress-week="weekly!.inProgressWeek"
        :remainder-items="weekly!.remainderByWeek"
        :value-format="compactUsd"
        data-testid="chargeback-trend-weekly"
      />
    </ClientOnly>
    <ClientOnly v-else-if="showDaily">
      <ChartTrend
        :series="laneSeries"
        :forecast-from="built?.forecastFrom"
        :total-tail="built?.totalTail"
        stacked
        :legend="false"
        :value-format="compactUsd"
        :height="300"
        data-testid="chargeback-trend-lanes"
      />
    </ClientOnly>
    <p
      v-else-if="laneMode"
      class="text-xs text-carbon-3 italic py-8 text-center"
      data-testid="chargeback-trend-lane-empty"
    >
      No Anthropic per-teammate chargeback this period — the period's chargeback is Copilot's
      pooled lane.
    </p>
    <ClientOnly v-else>
      <ChartTrend :series="totalSeries" :value-format="compactUsd" :height="300" />
    </ClientOnly>

    <p
      v-if="showDaily && built?.forecastFrom"
      class="mt-2 text-[11px] text-carbon-3 italic"
      data-testid="chargeback-trend-projected-note"
    >
      dashed = run-rate projection to month-end
    </p>
    <p class="mt-2 text-[11px] text-carbon-3 leading-snug" data-testid="chargeback-trend-caveat">
      Anthropic per-teammate chargeback · Copilot is pooled per Business Unit.
    </p>
  </UiCard>
</template>
