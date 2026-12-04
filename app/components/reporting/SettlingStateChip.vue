<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../ui/Badge.vue'
import { vendorLabel, type SettlingState } from '#shared/reports/types'
import { settlingDay, settlingPill } from '#shared/reports/settling-words'

const props = withDefaults(
  defineProps<{
    state: SettlingState
    horizonDate?: string
    vendor?: string
  }>(),
  { horizonDate: undefined, vendor: undefined },
)

const pill = computed(() => settlingPill(props.state))

const descriptor = computed(() => {
  switch (props.state) {
    case 'estimated':
      return 'month in progress'
    case 'settling': {
      const until = props.horizonDate ? settlingDay(props.horizonDate) : ''
      return until ? `provisional until ${until}` : 'provisional'
    }
    case 'settled':
      return 'past settling horizon — provisional (no close run)'
  }
  return ''
})

const vendorText = computed(() => (props.vendor ? vendorLabel(props.vendor) : ''))
</script>

<template>
  <span
    class="inline-flex items-center gap-2 flex-wrap"
    data-testid="settling-state-chip"
    :data-state="state"
  >
    <span v-if="vendorText" class="text-[11px] font-semibold text-carbon-2">{{ vendorText }}</span>
    <UiBadge kind="rag-amber" dot="amber">{{ pill }}</UiBadge>
    <span class="text-[11px] text-carbon-3">{{ descriptor }}</span>
  </span>
</template>
