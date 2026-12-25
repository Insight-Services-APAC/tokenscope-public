<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import { fmtUsd } from '../../composables/useFormat'
import OutlookRequests from './OutlookRequests.vue'

const props = defineProps<{ outlook: ProjectOutlookResponse }>()
const emit = defineEmits<{ changed: [] }>()

const requests = computed(() => props.outlook.requests!)
const requestLine = computed(() => {
  const r = requests.value
  const first = r.items[0]!
  if (r.items.length > 1) return `${r.items.length} people's requests for more budget are waiting: ${fmtUsd(r.total_usd)} a month in all.`
  return `${first.requester_display_name ?? first.requester_email.split('@')[0]} asks for ${fmtUsd(first.amount_usd)} a month more budget.`
})
const reviewing = ref(false)
const box = ref<HTMLElement | null>(null)
async function review() {
  reviewing.value = !reviewing.value
  if (!reviewing.value) return
  await nextTick()
  box.value?.focus()
}
// why(invariant): a link to #requests lands on the open list.
onMounted(() => {
  if (window.location.hash === '#requests') void review()
})
</script>

<template>
  <div id="requests" class="rounded-lg border border-calm-2 bg-white px-4 py-2.5" data-testid="outlook-requests-card">
    <p class="flex flex-wrap items-center justify-between gap-3 text-sm text-carbon">
      <span data-testid="outlook-request-line">{{ requestLine }}</span>
      <UiButton kind="secondary" size="sm" :aria-expanded="reviewing" aria-controls="outlook-review" data-testid="outlook-review" @click="review">{{ reviewing ? 'Close' : 'Review' }}</UiButton>
    </p>
    <div v-if="reviewing" id="outlook-review" ref="box" tabindex="-1" class="mt-3 outline-none">
      <OutlookRequests :project-id="outlook.project.id" :ended="outlook.project.ended" :requests="requests" :today="outlook.frame.today" @changed="emit('changed')" />
    </div>
  </div>
</template>
