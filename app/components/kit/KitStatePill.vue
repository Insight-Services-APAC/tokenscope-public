<script setup lang="ts">
import { BUDGET_STATE_LABEL, type BudgetState } from './state'

// why(invariant): 'neutral' is a standing with no budget verdict (no budget, ended, incomplete), worded by the caller.
defineProps<{ state: BudgetState | 'neutral'; label?: string }>()

const TONE: Record<BudgetState | 'neutral', string> = {
  neutral: 'bg-track text-carbon-2',
  over: 'bg-pill-over-bg text-pill-over-ink',
  'over-part': 'bg-pill-over-bg text-pill-over-ink',
  'heading-over': 'bg-pill-heading-bg text-pill-heading-ink',
  'on-budget': 'bg-pill-ok-bg text-pill-ok-ink',
  under: 'bg-pill-ok-bg text-pill-ok-ink',
  'within-part': 'bg-pill-ok-bg text-pill-ok-ink',
  rising: 'bg-white text-pill-rising-ink ring-1 ring-inset ring-pill-rising-edge',
}
</script>

<template>
  <span class="inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px] font-semibold" :class="TONE[state]">{{ label ?? (state === 'neutral' ? '' : BUDGET_STATE_LABEL[state]) }}</span>
</template>
