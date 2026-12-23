<script setup lang="ts">
import { computed, ref } from 'vue'
import DailySpend from '../usage/DailySpend.vue'
import { RECENT_SPEND_DEFAULT_WINDOW, useRecentSpend } from '../../composables/useRecentSpend'
import { useRefreshOnVisible } from '../../composables/useRefreshOnVisible'
import { fmtUsd } from '../../composables/useFormat'
import { noPriceYet } from '#shared/usage/usage-sentence'

const windowKey = ref(RECENT_SPEND_DEFAULT_WINDOW)
const { data, error, refresh } = await useRecentSpend(windowKey)
useRefreshOnVisible(refresh)
const { today, settledThrough } = useServerClock()
// why(invariant): with some of it unpriced the total is a floor, and an average of a floor is not an average.
const floorSummary = computed(() =>
  Number(data.value.total_cost_usd) > 0
    ? `At least ${fmtUsd(data.value.total_cost_usd)} in ${data.value.window_days} days.`
    : noPriceYet(`in the last ${data.value.window_days} days`),
)
const days = computed({
  get: () => Number(windowKey.value),
  set: (n: number) => (windowKey.value = String(n)),
})
</script>

<template>
  <div data-testid="recent-spend">
    <UiFetchErrorBanner :error="error" label="your recent spend" @retry="refresh" />
    <DailySpend
      v-if="data && !error"
      v-model:window-days="days"
      :series="data.series"
      :windows="[7, 30, 90]"
      :end-day="settledThrough"
      :partial-day="today"
      :incomplete="data.incomplete"
      :empty-label="data.placeholder ? 'Loading…' : 'No spend to show for these days.'"
    >
      <template #title><h2 class="text-[15px] font-bold text-carbon">Recent days</h2></template>
      <template #summary>
        <p class="text-sm text-carbon-2 mb-2" data-testid="recent-summary">
          <template v-if="data.placeholder">Loading…</template>
          <template v-else-if="data.incomplete">{{ floorSummary }}</template>
          <template v-else>{{ fmtUsd(data.total_cost_usd) }} in {{ data.window_days }} days<template v-if="Number(data.cost_per_active_day) >= 0.005">,
          about {{ fmtUsd(data.cost_per_active_day) }} on each of {{ data.active_days }} active {{ data.active_days === 1 ? 'day' : 'days' }} before today</template>.</template>
        </p>
      </template>
      <template #foot>Models and tokens are on <NuxtLink to="/usage" class="text-brand-harmony hover:underline">My usage</NuxtLink>.</template>
    </DailySpend>
  </div>
</template>
