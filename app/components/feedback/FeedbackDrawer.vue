<script setup lang="ts">
import { computed, ref } from 'vue'
import KitDrawer from '../kit/KitDrawer.vue'
import UiTabs from '../ui/Tabs.vue'
import UiFetchErrorBanner from '../ui/FetchErrorBanner.vue'
import FeedbackSend from './FeedbackSend.vue'
import FeedbackMine from './FeedbackMine.vue'
import { useFeedbackDrawer } from '../../composables/useFeedback'
import { refreshAlertCounts } from '../../composables/useAlertCounts'
import type { MyFeedbackList } from '#shared/schemas/feedback'

const { state, close } = useFeedbackDrawer()

const list = ref<MyFeedbackList | null>(null)
const loadError = ref<unknown>(null)
const concealed = ref(false)

async function load() {
  loadError.value = null
  try {
    list.value = await $fetch<MyFeedbackList>('/api/v1/me/feedback')
  } catch (e) {
    loadError.value = e
  }
}
void load()

async function changed() {
  await Promise.all([load(), refreshAlertCounts()])
}

const tab = computed(() => (list.value && !list.value.can_send ? 'mine' : (state.value?.tab ?? 'send')))
const tabs = computed(() => [
  ...(list.value?.can_send ? [{ key: 'send', label: 'Send' }] : []),
  { key: 'mine', label: 'My feedback' },
])
function pick(key: string) {
  if (state.value) state.value = { ...state.value, tab: key as 'send' | 'mine' }
}
</script>

<template>
  <KitDrawer open title="Feedback" :concealed="concealed" @close="close">
    <UiFetchErrorBanner v-if="loadError" :error="loadError" label="your feedback" @retry="load" />
    <div v-if="!list && !loadError" class="space-y-3" aria-busy="true" data-testid="feedback-loading">
      <span class="sr-only" role="status">Loading</span>
      <div class="h-8 w-48 rounded bg-calm-1 animate-pulse" />
      <div class="h-32 rounded bg-calm-1 animate-pulse" />
    </div>
    <template v-else-if="list">
      <UiTabs :tabs="tabs" :model-value="tab" compact @update:model-value="pick" />
      <FeedbackSend
        v-if="tab === 'send'"
        :pictures="list.pictures"
        :issues="list.issues"
        :left-today="list.left_today"
        @sent="changed"
        @refused="changed"
        @conceal="concealed = $event"
        @close="close"
      />
      <FeedbackMine v-else :items="list.items" :can-send="list.can_send" :focus="state?.focus ?? null" @changed="changed" />
    </template>
  </KitDrawer>
</template>
