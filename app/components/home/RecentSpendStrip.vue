<script setup lang="ts">
import { ref, computed } from 'vue'
import { fmtUsd, fmtTokens } from '../../composables/useFormat'
import { modelDisplay } from '../../composables/useModelDisplay'
import type { PeriodOption } from '../ui/PeriodSwitch.vue'
import type { RecentUsage } from '#shared/schemas/usage'

const WINDOW_OPTIONS: PeriodOption[] = [
  { key: '7', label: 'Last 7 days' },
  { key: '30', label: 'Last 30 days' },
  { key: '90', label: 'Last 90 days' },
]
const windowKey = ref('30')

const { data, pending, error, refresh } = await useFetch<RecentUsage>('/api/v1/me/home/recent', {
  query: computed(() => ({ window: windowKey.value })),
  default: () => ({
    window_days: 30,
    total_cost_usd: '0.00',
    total_tokens: 0,
    active_days: 0,
    cost_per_active_day: null,
    series: [],
    by_model: [],
  }),
  lazy: true,
})

const windowDays = computed(() => Number(windowKey.value))
const { settledThrough, today } = useServerClock()
const topModels = computed(() => (data.value?.by_model ?? []).slice(0, 3))
const hasSpend = computed(() => Number(data.value?.total_cost_usd ?? 0) > 0)
</script>

<template>
  <UiCard data-testid="recent-spend-strip" class="mb-6">
    <div class="flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-4 gap-y-2 mb-3">
      <div>
        <UiEyebrow>Recent spend</UiEyebrow>
        <p class="text-xs text-carbon-3 mt-0.5">Your rolling-window spend velocity, separate from this month's budget.</p>
      </div>
      <UiPeriodSwitch v-model="windowKey" :options="WINDOW_OPTIONS" />
    </div>

    <UiFetchErrorBanner :error="error" label="your recent spend" @retry="refresh" />

    <div class="grid grid-cols-1 lg:grid-cols-[1fr_1.4fr] gap-6 items-center">
      <div class="grid grid-cols-2 gap-3" data-testid="recent-spend-stats">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Spend · {{ windowDays }}d</div>
          <div class="text-[32px] font-bold tracking-[-1px] text-carbon leading-none mt-1" style="font-variant-numeric: tabular-nums">
            {{ fmtUsd(data?.total_cost_usd ?? '0.00') }}
          </div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Tokens</div>
          <div class="text-[32px] font-bold tracking-[-1px] text-carbon leading-none mt-1" style="font-variant-numeric: tabular-nums">
            {{ fmtTokens(data?.total_tokens ?? 0) }}
          </div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Active days</div>
          <div class="text-lg font-bold text-carbon mt-1" style="font-variant-numeric: tabular-nums">{{ data?.active_days ?? 0 }}</div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Per active day</div>
          <div class="text-lg font-bold text-carbon mt-1" style="font-variant-numeric: tabular-nums">
            {{ data?.cost_per_active_day != null ? fmtUsd(data.cost_per_active_day) : '—' }}
          </div>
        </div>
      </div>

      <div>
        <ChartsTrendArea
          v-if="settledThrough"
          :series="data?.series ?? []"
          :window-days="windowDays"
          :end-day="settledThrough"
          :partial-day="today"
          :height="120"
          offer-table
          empty-label="No telemetry-observed spend in this window: provider-recorded days are not charted here."
        />
        <div v-if="topModels.length" class="flex flex-wrap items-center gap-1.5 mt-2" data-testid="recent-spend-models">
          <span class="text-[11px] text-carbon-3">Top models:</span>
          <span
            v-for="m in topModels"
            :key="m.model"
            class="text-[11px] px-1.5 py-0.5 rounded bg-brand-harmony-sheer text-brand-harmony font-medium"
          >{{ modelDisplay(m.model).label }} · {{ fmtUsd(m.cost_usd) }}</span>
        </div>
      </div>
    </div>

    <p v-if="!pending && !hasSpend" class="text-xs text-carbon-3 italic mt-3" data-testid="recent-spend-empty">
      No telemetry-observed spend in the last {{ windowDays }} days: provider-recorded days
      are counted in your totals above, but are not charted here.
    </p>
  </UiCard>
</template>
