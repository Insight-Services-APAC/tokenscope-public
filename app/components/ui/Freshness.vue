<script setup lang="ts">
import { computed } from 'vue'
import { freshnessTier, minutesAgoWords, type FreshnessTier } from '#shared/observability/freshness'

const props = defineProps<{
  minutes?: number | null
}>()

const tier = computed<FreshnessTier>(() => freshnessTier(props.minutes))

const DOT_CLASS: Record<FreshnessTier, string> = {
  fresh: 'bg-rag-green',
  aging: 'bg-rag-amber',
  stale: 'bg-rag-red',
  unknown: 'bg-cloud',
}
</script>

<template>
  <div
    class="text-[11px] text-carbon-3 inline-flex items-center gap-1.5"
    data-testid="freshness"
    :data-tier="tier"
  >
    <span
      class="inline-block w-2 h-2 rounded-full"
      :class="DOT_CLASS[tier]"
      data-testid="freshness-dot"
      aria-hidden="true"
    />
    <template v-if="tier === 'unknown'">freshness unknown</template>
    <template v-else>Updated {{ minutesAgoWords(minutes!) }}</template>
  </div>
</template>
