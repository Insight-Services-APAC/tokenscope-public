<script setup lang="ts">
import type { TagTarget } from '../home/TagSessionDialog.vue'
import NeedsTaggingPanel, { type WorklistSummary } from '../home/NeedsTaggingPanel.vue'
import { useWorklist } from '../../composables/useWorklist'
import { useProjectSuggestions } from '../../composables/useProjectSuggestions'
import { bulkTarget, dayTarget, m365Target, sessionTarget } from './tag-targets'

defineProps<{ summary: WorklistSummary }>()
const emit = defineEmits<{ tag: [target: TagTarget]; 'provider-day': [id: string]; changed: [] }>()

const { worklist, sessions, unaccounted, dismissed, error, loading, refresh: refreshWorklist } = useWorklist()
const { suggestions, refreshSuggestions } = useProjectSuggestions()
const refresh = () => Promise.all([refreshWorklist(), refreshSuggestions()])
async function changed() {
  await refresh()
  emit('changed')
}
defineExpose({ refresh })
</script>

<template>
  <div>
    <UiFetchErrorBanner :error="error" label="your untagged sessions" @retry="refreshWorklist" />
    <NeedsTaggingPanel
      :sessions="sessions"
      :unaccounted="unaccounted"
      :dismissed="dismissed"
      :m365-sessions="worklist?.m365_sessions ?? []"
      :summary="summary"
      :load-failed="!!error"
      :loading="loading"
      :suggestions="suggestions"
      @tag-session="emit('tag', sessionTarget($event))"
      @tag-day="emit('tag', dayTarget($event))"
      @tag-m365="emit('tag', m365Target($event))"
      @day-detail="emit('provider-day', $event.id)"
      @tag-bulk="emit('tag', bulkTarget($event))"
      @changed="changed"
    />
  </div>
</template>
