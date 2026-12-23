<script setup lang="ts">
import { computed, ref } from 'vue'
import Advice from './Advice.vue'
import { fmtUsd } from '../../composables/useFormat'
import type { ConsumptionResp } from './types'

const props = defineProps<{ usage: ConsumptionResp; firstName: string }>()
const emit = defineEmits<{ changed: [] }>()
const open = ref(false)

const largest = computed(() =>
  (props.usage.insights ?? []).reduce<string | null>((best, f) => {
    const s = f.estimated_monthly_savings_usd
    return s !== null && Number(s) > Number(best ?? 0) ? s : best
  }, null),
)
const line = computed(() => {
  const n = props.usage.insights?.length ?? 0
  if (largest.value) return `You could save about ${fmtUsd(largest.value)} a month.`
  if (n) return `${n} ${n === 1 ? 'pattern' : 'patterns'} observed in your usage.`
  return 'Advice, trials and campaigns.'
})
</script>

<template>
  <div data-testid="advice">
    <p class="text-sm text-carbon">
      {{ line }}
      <button type="button" class="ml-1 text-brand-harmony font-semibold hover:underline" :aria-expanded="open" data-testid="advice-toggle" @click="open = !open">
        {{ open ? 'Close' : 'Show me how' }}
      </button>
    </p>
    <p class="text-[12px] text-carbon-3 mt-0.5" data-testid="finops-sees-insights">Your organisation's Admins and FinOps team can see your practice insights.</p>
    <Advice v-if="open" class="mt-3" :usage="usage" :first-name="firstName" @changed="emit('changed')" />
  </div>
</template>
