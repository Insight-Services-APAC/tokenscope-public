<script setup lang="ts">
import { computed } from 'vue'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import {
  assignedFreshnessChip,
  assignedFreshnessText,
  type AssignedFreshness,
  type AssignedFreshnessSubject,
} from '#shared/usage/assigned-freshness'

const props = defineProps<{
  freshness: AssignedFreshness | null
  what: AssignedFreshnessSubject
}>()

const { timeZone, isLocal } = useViewerZone()
const at = computed(() => {
  const f = props.freshness
  if (!f?.as_of) return null
  return `${fmtInstant(f.as_of, timeZone.value)}${isLocal.value ? '' : ' UTC'}`
})
const chip = computed(() => (props.freshness ? assignedFreshnessChip(props.freshness.state) : null))
const text = computed(() =>
  props.freshness ? assignedFreshnessText(props.freshness.state, at.value, props.what) : '',
)
</script>

<template>
  <span
    v-if="freshness && (chip || text)"
    class="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-carbon-3"
    data-testid="assigned-freshness"
    :data-state="freshness.state"
  >
    <UiBadge v-if="chip" kind="rag-amber">{{ chip }}</UiBadge>
    <span>{{ text }}</span>
  </span>
</template>
