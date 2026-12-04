<script setup lang="ts">
import { computed } from 'vue'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import {
  assignedFreshnessChip,
  assignedFreshnessText,
  type AssignedFreshness,
} from '#shared/usage/assigned-freshness'

const props = withDefaults(
  defineProps<{ freshness: AssignedFreshness | null | undefined; show?: 'chip' | 'text' | 'both' }>(),
  { show: 'both' },
)

const { timeZone, isLocal } = useViewerZone()
const chip = computed(() => (props.freshness ? assignedFreshnessChip(props.freshness.state) : null))
const text = computed(() => {
  const f = props.freshness
  if (!f || !chip.value) return ''
  const at = f.as_of ? `${fmtInstant(f.as_of, timeZone.value)}${isLocal.value ? '' : ' UTC'}` : null
  return assignedFreshnessText(f.state, at, 'project-total')
})
</script>

<template>
  <span
    v-if="chip"
    class="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-carbon-3"
    data-testid="totals-freshness-chip"
    :data-state="freshness?.state"
  >
    <UiBadge v-if="show !== 'text'" kind="rag-amber" :title="text" :aria-hidden="show === 'both' ? 'true' : undefined">
      {{ chip }}<span v-if="show === 'chip'" class="sr-only">: {{ text }}</span>
    </UiBadge>
    <span v-if="show !== 'chip'">{{ text }}</span>
  </span>
</template>
