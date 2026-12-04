<script setup lang="ts">
import { computed, watch } from 'vue'
import UiFetchErrorBanner from '../../ui/FetchErrorBanner.vue'
import PreviewBadge from '../../m365/PreviewBadge.vue'
import type { FinanceTrust } from '#shared/reports/finance-trust'

const props = defineProps<{
  query: Record<string, string>
  enabled: boolean
}>()

const { data, pending, error, execute } = useFetch<FinanceTrust>('/api/v1/reports/finance/trust', {
  query: computed(() => props.query),
  key: 'reports-finance-trust',
  lazy: true,
  server: false,
  immediate: false,
  retry: false,
})
watch(
  () => props.enabled,
  (on) => {
    if (on) void execute()
  },
  { immediate: true },
)
</script>

<template>
  <section class="mb-6" aria-labelledby="finance-trust-title" data-testid="finance-trust">
    <h3 id="finance-trust-title" class="text-base font-bold text-carbon mb-2">Can I trust the picture?</h3>

    <UiFetchErrorBanner :error="error" label="the trust check" @retry="execute()" />

    <p v-if="pending && !data" class="text-sm text-carbon-3" role="status" data-testid="finance-trust-loading">
      Checking the figures against the bills.
    </p>

    <div
      v-else-if="data"
      class="bg-white rounded-xl border border-brand-harmony/[0.04] shadow-[var(--shadow-card)] p-6"
      :aria-busy="pending"
    >
      <p class="text-[17px] font-semibold text-carbon leading-snug" data-testid="finance-trust-headline">
        {{ data.headline }}
      </p>
      <p class="text-[12px] text-carbon-3 mt-1">Whole company: the bill check does not follow the region filter.</p>

      <div class="overflow-x-auto mt-4">
        <table class="w-full text-sm" data-testid="finance-trust-table">
          <caption class="sr-only">Each source against its bill</caption>
          <thead>
            <tr class="text-left text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 border-b border-calm-2">
              <th scope="col" class="py-2 pr-4">Source</th>
              <th scope="col" class="py-2 pr-4">Counted up to</th>
              <th scope="col" class="py-2 pr-4">Of the bill explained</th>
              <th scope="col" class="py-2">What is missing</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="r in data.rows"
              :key="r.source"
              class="border-b border-calm-2/70 align-top"
              :data-testid="`finance-trust-row-${r.source}`"
            >
              <th scope="row" class="py-3 pr-4 text-left font-semibold text-carbon">
                {{ r.label }}
                <PreviewBadge v-if="r.preview" class="ml-1" />
              </th>
              <td class="py-3 pr-4 text-carbon-2">
                {{ r.countedUpTo }}
                <span v-if="r.delayNote" class="block text-[12px] text-carbon-3">({{ r.delayNote }})</span>
              </td>
              <td class="py-3 pr-4 tabular-nums text-carbon-2">{{ r.explained }}</td>
              <td class="py-3 text-carbon-2">
                <template v-if="r.missing">
                  {{ r.missing }}
                  <NuxtLink
                    v-if="r.action"
                    :to="r.action.href"
                    class="ml-1 font-semibold text-brand-harmony hover:underline"
                    :data-testid="`finance-trust-action-${r.source}`"
                  >{{ r.action.label }}</NuxtLink>
                </template>
                <span v-else class="text-carbon-3">Nothing to do</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p class="mt-4 pt-3 border-t border-calm-2/70 text-[13px] text-carbon-2" data-testid="finance-trust-giving-back">
        <span class="font-semibold text-carbon">Giving it back.</span>
        {{ data.givingBack.text }}
        <NuxtLink
          v-if="data.givingBack.systemAccess"
          :to="data.givingBack.systemAccess.href"
          class="font-semibold text-brand-harmony hover:underline"
          data-testid="finance-trust-system-access"
        >{{ data.givingBack.systemAccess.label }}</NuxtLink>
        <span v-else-if="data.givingBack.adminNote" data-testid="finance-trust-admin-note">{{ data.givingBack.adminNote }}</span>
      </p>
    </div>
  </section>
</template>
