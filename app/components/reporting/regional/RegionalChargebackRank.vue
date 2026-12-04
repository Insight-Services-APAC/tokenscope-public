<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import ChartRankedBar from '../charts/ChartRankedBar.client.vue'
import UnallocatedRemediationLink from '../UnallocatedRemediationLink.vue'
import { fmtUsd } from '../../../composables/useFormat'
import { UNALLOCATED_KEY } from '#shared/reports/unallocated'

const props = withDefaults(
  defineProps<{
    rows: { key: string; label: string; value: number }[]
    canFixHoming?: boolean
    canSeeFinance?: boolean
  }>(),
  { canFixHoming: false, canSeeFinance: false },
)

const barRows = computed(() =>
  props.rows.map((r) => ({ label: r.label, value: r.value, meta: r.key })),
)
const hasUnallocated = computed(() => props.rows.some((r) => r.key === UNALLOCATED_KEY && r.value !== 0))
</script>

<template>
  <UiCard data-testid="regional-chargeback-rank">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Chargeback by Business Unit</div>
      <div class="text-[11px] text-carbon-3">Ranked by chargeback · sums to chargeable</div>
    </div>
    <div class="text-[11px] text-carbon-3 mb-3 flex items-center gap-2 flex-wrap">
      <span>
        The real cross-charge homed to each Business Unit (bill lane).<template v-if="props.canSeeFinance">
          <span data-testid="regional-chargeback-finance-hint"> Per-teammate detail lives in Finance.</span></template>
      </span>
      <UnallocatedRemediationLink v-if="hasUnallocated" :can-fix="props.canFixHoming" />
    </div>

    <ClientOnly v-if="barRows.length">
      <ChartRankedBar
        :rows="barRows"
        :value-format="(v) => fmtUsd(v)"
      />
    </ClientOnly>
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center" data-testid="regional-chargeback-empty">
      No chargeback recorded for this region and period yet.
    </p>
  </UiCard>
</template>
