<script setup lang="ts">
import { ref } from 'vue'
import type { TagSaveResult } from '#shared/usage/counts-towards'
import type { TagTarget } from '../home/TagSessionDialog.vue'
import TagDialog from './TagDialog.vue'

const emit = defineEmits<{ saved: [] }>()

const target = ref<TagTarget | null>(null)
// why(perf): the dialog's project and activity lists are read the first time it is opened.
const used = ref(false)
const note = ref<string | null>(null)
const sessionId = ref<string | null>(null)
const providerDayId = ref<string | null>(null)
const activityName = ref<string | null>(null)

function tag(t: TagTarget) {
  used.value = true
  target.value = t
}
function openSession(id: string) {
  sessionId.value = id
}
function openProviderDay(id: string) {
  providerDayId.value = id
}
function openActivity(name: string) {
  activityName.value = name
}
function saved(result?: TagSaveResult) {
  target.value = null
  note.value = result?.note ?? null
  emit('saved')
}

defineExpose({ tag, openSession, openProviderDay, openActivity })
</script>

<template>
  <div>
    <TagDialog v-if="used" :target="target" @close="target = null" @saved="saved" />
    <HomeTagSavedNote :note="note" @dismiss="note = null" />
    <ActivityDetailDrawer :activity="activityName" @close="activityName = null" @open-session="openSession" />
    <SessionDetailDrawer :session-id="sessionId" @close="sessionId = null" />
    <ProviderDayDetailDrawer :record-id="providerDayId" @close="providerDayId = null" />
  </div>
</template>
