<script setup lang="ts">
import { computed, onMounted } from 'vue'
import UiFetchErrorBanner from '../../ui/FetchErrorBanner.vue'
import ExportCsvButton from '../ExportCsvButton.vue'
import { usd0 } from '#shared/ai-budget/unit-opening'
import type { CostOfPursuit } from '#shared/schemas/pursuit-outcome'

const props = defineProps<{ region?: string | null }>()

const query = computed<Record<string, string>>(() => {
  const out: Record<string, string> = {}
  if (props.region) out.region = props.region
  return out
})

const { data, pending, error, execute } = useFetch<CostOfPursuit>('/api/v1/reports/finance/cost-of-pursuit', {
  query,
  key: 'reports-finance-cost-of-pursuit',
  lazy: true,
  server: false,
  immediate: false,
  retry: false,
})
onMounted(() => void execute())

const exportParams = computed<Record<string, string>>(() => ({ scope: 'finance', report: 'cost-of-pursuit', ...query.value }))
const empty = computed(() => (data.value?.rows ?? []).every((r) => r.pursuits === 0))
const caption = computed(() =>
  data.value
    ? `Cost of pursuit, ${data.value.yearLabel} to date: pursuits, AI usage and mean per pursuit, by outcome`
    : 'Cost of pursuit by outcome',
)
</script>

<template>
  <section class="mb-6" aria-labelledby="finance-pursuit-title" data-testid="finance-cost-of-pursuit">
    <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">
      Finance · Cost of pursuit<template v-if="data"> · {{ data.yearLabel }} to date</template>
    </div>
    <h3 id="finance-pursuit-title" class="text-base font-bold text-carbon mb-2">What winning and losing work costs</h3>

    <UiFetchErrorBanner :error="error" label="the cost of pursuit" @retry="execute()" />

    <p v-if="pending && !data" class="text-sm text-carbon-3" role="status" data-testid="finance-pursuit-loading">
      Loading the cost of pursuit.
    </p>

    <div
      v-else-if="data"
      class="bg-white rounded-xl border border-brand-harmony/[0.04] shadow-[var(--shadow-card)] p-6"
      :aria-busy="pending"
    >
      <p v-if="data.noCompletedDay" class="text-sm text-carbon-3" data-testid="finance-pursuit-no-day">
        No completed day yet in {{ data.yearLabel }}. The table fills in once the first day of the year has settled.
      </p>
      <p v-else-if="empty" class="text-sm text-carbon-3" data-testid="finance-pursuit-empty">
        No pursuit project had usage in {{ data.yearLabel }} to date. A project of type pursuit appears here, with how it ended.
      </p>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm" data-testid="finance-pursuit-table">
          <caption class="sr-only">{{ caption }}</caption>
          <thead>
            <tr class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 border-b border-calm-2">
              <th scope="col" class="py-2 pr-4">Outcome</th>
              <th scope="col" class="py-2 pr-4 text-right">Pursuits</th>
              <th scope="col" class="py-2 pr-4 text-right">AI usage</th>
              <th scope="col" class="py-2 text-right">Per pursuit</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in data.rows" :key="r.outcome" class="border-b border-calm-2/70" :data-testid="`finance-pursuit-row-${r.outcome}`">
              <th scope="row" class="py-2 pr-4 text-left font-semibold text-carbon">{{ r.label }}</th>
              <td class="py-2 pr-4 text-right tabular-nums text-carbon-2">{{ r.pursuits }}</td>
              <td class="py-2 pr-4 text-right tabular-nums text-carbon-2">{{ usd0(r.usageUsd) }}</td>
              <td class="py-2 text-right tabular-nums text-carbon-2">{{ r.perPursuitUsd === null ? 'none' : usd0(r.perPursuitUsd) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="mt-3 flex items-center justify-between gap-3 flex-wrap print:hidden">
        <p class="text-[12px] text-carbon-3" data-testid="finance-pursuit-note">
          By project, never by person. Usage up to {{ data.settledThrough }} (UTC), the last settled day.
          A project that became billable work counts only the days before it changed.
          <span v-if="data.dollarsIncomplete" data-testid="finance-pursuit-incomplete">Microsoft usage, {{ data.dollarsIncomplete }}.</span>
        </p>
        <ExportCsvButton
          v-if="!empty && !data.noCompletedDay"
          endpoint="/api/v1/reports/export"
          :params="exportParams"
          :filename="`tokenscope-finance-cost-of-pursuit-${data.yearLabel}.csv`"
        />
      </div>
    </div>
  </section>
</template>
