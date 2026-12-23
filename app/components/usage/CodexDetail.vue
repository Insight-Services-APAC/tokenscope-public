<script setup lang="ts">
import { CODEX_PRICING_LABEL } from '#shared/usage/openai-surface'
import { fmtProviderDayAmount, fmtTokens } from '../../composables/useFormat'
import { floorAmount } from './tool-amount'
import type { ConsumptionResp } from './types'

defineProps<{ usage: ConsumptionResp; usageLens: boolean }>()
</script>

<template>
  <div class="space-y-1.5">
    <p v-if="usage.codex && usageLens" class="text-xs text-carbon-3" data-testid="my-codex-usage">
      {{ fmtTokens(usage.codex.tokens) }} tokens ·
      <template v-if="(usage.codex.attributed_usd ?? usage.codex.estimated_usd) !== null">
        {{ floorAmount(usage.codex.attributed_usd ?? usage.codex.estimated_usd ?? '0', usage.codex.pricing === 'partial-estimate' || usage.codex.pricing === 'partial-reported') }} ·
      </template>
      {{ CODEX_PRICING_LABEL[usage.codex.pricing ?? 'rate-unavailable'] }}.
      <template v-if="usage.codex.openai_credit_estimate != null">
        Estimated {{ fmtProviderDayAmount(0, usage.codex.openai_credit_estimate) }}.
      </template>
      Provider reconciliation pending.
    </p>
    <p v-if="usage.codex_provider && usageLens" class="text-xs text-carbon-3" data-testid="my-codex-provider">
      Provider-recorded remainder
      <template v-if="usage.codex_provider.cost_usd !== null || usage.codex_provider.credits !== null">
        · {{ fmtProviderDayAmount(usage.codex_provider.cost_usd ?? 0, usage.codex_provider.credits ?? undefined) }}
      </template>
      <template v-if="usage.codex_provider.tokens !== null"> · {{ fmtTokens(usage.codex_provider.tokens) }} tokens</template>
    </p>
  </div>
</template>
