<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { costCentreBudgetState, type CostCentreBudgetState } from '#shared/reports/types'

const props = defineProps<{
  usd: number
  budgetUsd?: number | null
  projectedUsd?: number | null
  monthEnd?: string | null
}>()

const hasBudgetConcept = computed(() => props.budgetUsd !== undefined)
const consumed = computed(() =>
  props.budgetUsd != null && props.budgetUsd > 0 ? props.usd / props.budgetUsd : null,
)
const state = computed(() => costCentreBudgetState(consumed.value))

const TEXT_CLASS: Record<CostCentreBudgetState, string> = {
  over: 'text-rag-red',
  warn: 'text-rag-amber',
  ok: 'text-rag-green',
  'not-started': 'text-carbon-3',
  none: 'text-carbon-3',
}
const projectedOverPct = computed(() => {
  const b = props.budgetUsd
  const proj = props.projectedUsd
  if (b == null || proj == null || Number(b) <= 0) return null
  const ratio = Number(proj) / Number(b)
  return ratio > 1 ? Math.round(ratio * 100) : null
})
</script>

<template>
  <span class="inline-block text-right tabular-nums text-[12px]" data-testid="budget-state-cell">
    <template v-if="consumed != null">
      <span class="font-semibold" :class="TEXT_CLASS[state]" data-testid="budget-state-consumed">
        {{ fmtPct(consumed) }}
      </span>
      <span class="text-carbon-3"> of {{ fmtUsd(budgetUsd!) }}</span>
    </template>
    <span v-else-if="hasBudgetConcept" class="text-carbon-3 italic">no budget set</span>
    <span v-else class="text-carbon-3" aria-label="not applicable">—</span>

    <span
      v-if="projectedUsd != null && projectedOverPct != null"
      class="block text-[13px] font-semibold text-rag-red"
      style="font-variant-numeric: tabular-nums"
      data-testid="budget-state-pace-over"
    >{{ projectedOverPct }}% projected
      <span class="block text-[11px] font-normal text-carbon-3"
      >~{{ fmtUsd(projectedUsd) }} by {{ monthEnd || 'month end' }}</span>
    </span>
    <span
      v-else-if="projectedUsd != null"
      class="block text-[11px] font-normal text-carbon-3"
      style="font-variant-numeric: tabular-nums"
      data-testid="budget-state-pace"
    >on pace for ~{{ fmtUsd(projectedUsd) }} by {{ monthEnd || 'month end' }}</span>
  </span>
</template>
