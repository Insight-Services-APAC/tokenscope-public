<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { formatCredits } from '../m365/types'
import { toolAmountText } from '../ai-budget/view-state'
import { AI_TOOL_LABEL, leftFigure, type AiToolClass, type MyAiBudgetBody } from '#shared/usage/me-ai-budget'
import { TOOL_ROW_RULES } from '#shared/usage/provider-family'
import { shiftUtcDay, utcMonthEnd } from '#shared/reports/clock'

interface BalanceService { serviceId: string; limit: number | null; remaining: number | null; allowed: boolean | null }

// why(invariant): a tool's own limit is what its provider sets (GitHub's included allowance, Microsoft's service limits); the quota is one figure for every tool and is never shown as one tool's. Both are calendar-month measures, so this block says this month whatever window the table shows.
const props = defineProps<{ tool: AiToolClass; ai: MyAiBudgetBody }>()

const entry = computed(() => props.ai.tools.find((t) => t.tool === props.tool) ?? null)
const left = computed(() => {
  const spend = Number(entry.value?.spend_usd ?? 0)
  return leftFigure(entry.value?.included_usd != null ? Number(entry.value.included_usd) : null, spend)
})
const resetsOn = computed(() => shiftUtcDay(utcMonthEnd(`${props.ai.month}-01`), 1))

const { data: balance } = useNuxtData<{ state: string; services?: BalanceService[] }>('m365:/api/v1/me/m365/balance')
const services = computed(() =>
  TOOL_ROW_RULES[props.tool].serviceLimits && balance.value?.state === 'ok'
    ? (balance.value.services ?? []).filter((s) => s.limit != null && s.limit > 0)
    : [],
)
</script>

<template>
  <div class="text-[13px] text-carbon" data-testid="tool-budget">
    <p v-if="entry" data-testid="tool-this-month">
      This month: <span class="font-semibold" :data-testid="`my-ai-spend-${tool}`">{{ toolAmountText({ usd: entry.spend_usd, unpriced: entry.unpriced }) }}</span>
    </p>
    <template v-if="left">
      <p class="mt-1" :data-testid="`my-ai-left-${tool}`">
        <template v-if="left.overUsd > 0">
          <span class="font-semibold text-rag-red">{{ fmtUsd(left.overUsd) }} over</span> your {{ fmtUsd(left.limitUsd) }}
        </template>
        <template v-else>
          <span class="font-semibold">{{ fmtUsd(left.leftUsd) }} left</span> of your {{ fmtUsd(left.limitUsd) }}
        </template>
        included allowance
      </p>
      <div class="h-1.5 rounded bg-calm-2 mt-1.5" role="progressbar" :aria-valuenow="left.pct" aria-valuemin="0" aria-valuemax="100" :aria-label="`Share of your ${AI_TOOL_LABEL[tool]} limit used`">
        <div class="h-1.5 rounded bg-brand-harmony" :style="{ width: `${left.pct}%` }" />
      </div>
      <p class="text-[11.5px] text-carbon-3 mt-1">Resets {{ fmtUtcDay(resetsOn) }} (UTC)</p>
    </template>
    <ul v-if="services.length" class="mt-2 space-y-1" data-testid="my-ai-m365-limits">
      <li v-for="s in services" :key="s.serviceId">
        <span class="font-semibold">{{ s.serviceId }}:</span>
        <template v-if="s.remaining != null"> {{ formatCredits(s.remaining) }} left of {{ formatCredits(s.limit ?? 0) }}</template>
        <template v-else> limit {{ formatCredits(s.limit ?? 0) }}</template>
        <span v-if="s.allowed === false" class="font-semibold text-rag-red"> Stopped until it resets.</span>
      </li>
    </ul>
  </div>
</template>
