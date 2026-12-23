<script setup lang="ts">
import type { ChargeGap } from '#shared/usage/charge-gap'
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import ChartRankedBar from '../charts/ChartRankedBar.client.vue'
import UnallocatedRemediationLink from '../UnallocatedRemediationLink.vue'
import { fmtUsd } from '../../../composables/useFormat'
import { partialText } from '../charge-text'
import { UNALLOCATED_KEY } from '#shared/reports/unallocated'

const props = withDefaults(
  defineProps<{
    rows: { key: string; label: string; value: number | null; chargeIncomplete?: ChargeGap }[]
    canFixHoming?: boolean
    canSeeFinance?: boolean
  }>(),
  { canFixHoming: false, canSeeFinance: false },
)

const barRows = computed(() =>
  props.rows.flatMap((r) => {
    if (r.value === null) return []
    const { text } = partialText(r.value, r.chargeIncomplete)
    return [{ label: r.label, value: r.value, meta: r.key, ...(text ? { valueText: text } : {}) }]
  }),
)
const notRanked = computed(() => props.rows.filter((r) => r.value === null).map((r) => r.label))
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
    <p v-else-if="!notRanked.length" class="text-xs text-carbon-3 italic py-8 text-center" data-testid="regional-chargeback-empty">
      No chargeback recorded for this region and period yet.
    </p>
    <p v-if="notRanked.length" class="mt-2 text-[12px] text-carbon-2" data-testid="regional-chargeback-not-ranked">
      Not in the chart, because the amount is unknown: {{ notRanked.join(', ') }}.
    </p>
  </UiCard>
</template>
