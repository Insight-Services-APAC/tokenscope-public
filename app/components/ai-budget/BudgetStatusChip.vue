<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../ui/Badge.vue'
import type { BudgetStatus } from '#shared/ai-budget/types'
import { fmtUsd } from '../../composables/useFormat'
import { STATUS_MARK, STATUS_WORD } from './view-state'

const props = defineProps<{ status: BudgetStatus; overByUsd?: number | null }>()

const text = computed(() =>
  props.status === 'over' && props.overByUsd != null ? `Over by ${fmtUsd(props.overByUsd, { whole: true })}` : STATUS_WORD[props.status],
)
const kind = computed(() =>
  props.status === 'over' ? 'rag-red' : props.status === 'on-track' ? 'rag-green' : props.status === 'incomplete' ? 'rag-amber' : 'neutral',
)
</script>

<template>
  <UiBadge :kind="kind" :data-status="status" data-testid="ai-budget-status">
    <span aria-hidden="true">{{ STATUS_MARK[status] }}</span>
    {{ text }}
  </UiBadge>
</template>
