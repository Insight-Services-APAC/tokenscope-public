<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../../ui/Badge.vue'
import { fmtUsd } from '../../../composables/useFormat'
import { chargeText, OPENAI_CAN_CHANGE, OPENAI_CREDITS_NOTE, OPENAI_PARTLY_PRICED, openaiProvisional } from '../charge-text'
import type { CostCentreDrill } from './cost-centre-view-types'

// why(provider): which provider each part of the charge comes from, shown once OpenAI has something to say here; without it the card is the figure alone, as before.
const props = defineProps<{ drill: CostCentreDrill }>()

const kpis = computed(() => props.drill.kpis)
const openaiCharged = computed(() => kpis.value.openaiChargeableUsd !== undefined)
const provisional = computed(() => openaiCharged.value && openaiProvisional(props.drill.meta))
const credits = computed(() => !openaiCharged.value && props.drill.openaiPlan === 'credits')

const copilot = computed(() => props.drill.copilot)
const copilotText = computed(() => {
  if (copilot.value.pending) return 'Pending validation'
  if (copilot.value.partialMonthUnavailable) return 'Monthly, not shown for part of a month'
  return fmtUsd(copilot.value.chargeableUsd ?? 0)
})

// why(invariant): without OpenAI in the charge, what is not Copilot's is Anthropic's.
const anthropicText = computed(() =>
  fmtUsd(kpis.value.anthropicChargeableUsd ?? (kpis.value.chargeableUsd ?? 0) - (copilot.value.chargeableUsd ?? 0)),
)

const notes = computed(() => [
  ...(credits.value ? [OPENAI_CREDITS_NOTE] : []),
  ...(openaiCharged.value && kpis.value.chargeIncomplete ? [OPENAI_PARTLY_PRICED] : []),
  ...(provisional.value ? [OPENAI_CAN_CHANGE] : []),
])
</script>

<template>
  <div v-if="openaiCharged || credits" class="mt-1" data-testid="cc-charge-parts">
    <dl class="max-w-md divide-y divide-calm-1 border-y border-calm-1 text-[13px]">
      <div class="flex items-baseline justify-between gap-3 py-1.5" data-testid="cc-charge-anthropic">
        <dt class="text-carbon-2">Anthropic</dt>
        <dd class="tabular-nums text-carbon-1">{{ anthropicText }}</dd>
      </div>
      <div class="flex items-baseline justify-between gap-3 py-1.5" data-testid="cc-charge-openai">
        <dt class="text-carbon-2">
          OpenAI
          <UiBadge v-if="provisional" kind="rag-amber" class="ml-1.5">provisional</UiBadge>
        </dt>
        <dd v-if="openaiCharged" class="tabular-nums text-carbon-1">{{ chargeText(kpis.openaiChargeableUsd, kpis.chargeIncomplete) }}</dd>
        <dd v-else class="text-carbon-2">credits plan, not charged</dd>
      </div>
      <div class="flex items-baseline justify-between gap-3 py-1.5" data-testid="cc-charge-copilot">
        <dt class="text-carbon-2">GitHub Copilot</dt>
        <dd class="tabular-nums text-carbon-1">{{ copilotText }}</dd>
      </div>
    </dl>
    <p v-for="n in notes" :key="n" class="mt-1.5 text-[12px] text-carbon-2" data-testid="cc-charge-note">{{ n }}</p>
  </div>
</template>
