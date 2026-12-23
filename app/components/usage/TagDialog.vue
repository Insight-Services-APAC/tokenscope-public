<script setup lang="ts">
import type { TagSaveResult } from '#shared/usage/counts-towards'
import type { TagTarget } from '../home/TagSessionDialog.vue'
import { useMyProjects } from '../../composables/useMyProjects'

defineProps<{ target: TagTarget | null }>()
defineEmits<{ close: []; saved: [result?: TagSaveResult] }>()

const { data: myProjects, error: projectsError, refresh: refreshProjects } = useMyProjects()
const { data: activityTypes, error: typesError, refresh: refreshTypes } = useFetch<{ activity_types: { label: string; is_standard: boolean; is_mine: boolean }[] }>(
  '/api/v1/me/activity-types',
  { default: () => ({ activity_types: [] }), lazy: true },
)
</script>

<template>
  <div>
    <UiFetchErrorBanner :error="projectsError" label="your assignable projects" @retry="refreshProjects" />
    <UiFetchErrorBanner :error="typesError" label="the activity-tag vocabulary" @retry="refreshTypes" />
    <HomeTagSessionDialog
      :target="target"
      :projects="myProjects?.projects ?? []"
      :activity-types="activityTypes?.activity_types ?? []"
      @close="$emit('close')"
      @saved="$emit('saved', $event)"
    />
  </div>
</template>
