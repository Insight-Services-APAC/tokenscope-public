<script setup lang="ts">
import { computed } from 'vue'
import MeAssignmentNotice from '../me/AssignmentNotice.vue'
import MeLensDisclosure, { type LensDisclosureData } from '../me/LensDisclosure.vue'
import { useMyAssignmentsRead } from '../../composables/useMyAssignments'
import { defaultToolWords, type MyAssignmentsResponse, type MyDefaultsResponse } from '../me/assignment-notice-copy'
import { countsTowards } from '../assignments/assignment-copy'

// why(perf): mounted when the drawer opens, so neither read is made with the page.
defineProps<{ disclosure?: LensDisclosureData | null }>()
const emit = defineEmits<{ changed: [] }>()

const coverage = useMyAssignmentsRead<MyAssignmentsResponse>('/api/v1/me/assignments')
const defaults = useMyAssignmentsRead<MyDefaultsResponse>('/api/v1/me/default-project')
const defaultWords = computed(() => {
  if (!defaults.ready.value) return null
  const list = defaults.data.value?.defaults ?? []
  if (!list.length) return 'none'
  return list.map((d) => (d.tool === '*' ? countsTowards(d.shares) : `${defaultToolWords(d.tool)}: ${countsTowards(d.shares)}`)).join('; ')
})
const assigned = computed(() => coverage.data.value?.assignments?.length ?? 0)
</script>

<template>
  <div class="space-y-3" data-testid="usage-counts">
    <p class="flex flex-wrap items-baseline gap-x-2 text-sm text-carbon-2">
      <span v-if="defaultWords" data-testid="counts-default">Default project: {{ defaultWords }}.</span>
      <span v-if="assigned" data-testid="counts-assigned">{{ assigned }} {{ assigned === 1 ? 'assignment' : 'assignments' }}.</span>
    </p>
    <MeAssignmentNotice with-default @changed="emit('changed')" />
    <MeLensDisclosure v-if="disclosure" variant="line" :disclosure="disclosure" />
  </div>
</template>
