<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import MeAssignmentNotice from '../me/AssignmentNotice.vue'
import MeLensDisclosure, { type LensDisclosureData } from '../me/LensDisclosure.vue'
import { useMyAssignmentsRead } from '../../composables/useMyAssignments'
import { defaultToolWords, type MyAssignmentsResponse, type MyDefaultsResponse } from '../me/assignment-notice-copy'
import { countsTowards } from '../assignments/assignment-copy'

defineProps<{ disclosure: LensDisclosureData }>()
const emit = defineEmits<{ changed: [] }>()

const route = useRoute()
// why(invariant): the default-project step, the bell and the mail all link to this anchor, so it opens the block it names, also when the person is already on the page.
const asked = () => route.query.counts === '1' || route.hash === '#default-project'
const open = ref(route.query.counts === '1')
// why(invariant): the page's figures arrive after the browser has looked for the anchor, so the block scrolls to itself.
const root = ref<HTMLElement | null>(null)
onMounted(() => {
  if (!asked()) return
  open.value = true
  if (route.hash === '#default-project') root.value?.scrollIntoView({ block: 'start' })
})
watch(() => [route.query.counts, route.hash], () => {
  if (asked()) open.value = true
})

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
  <div id="default-project" ref="root" class="scroll-mt-6" data-testid="usage-counts">
    <p class="text-sm text-carbon-2 flex flex-wrap items-baseline gap-x-2">
      <span v-if="defaultWords" data-testid="counts-default">Default project: {{ defaultWords }}.</span>
      <span v-if="assigned" data-testid="counts-assigned">{{ assigned }} {{ assigned === 1 ? 'assignment' : 'assignments' }}.</span>
      <button
        type="button"
        class="text-brand-harmony font-semibold hover:underline"
        :aria-expanded="open"
        data-testid="counts-toggle"
        @click="open = !open"
      >Where your usage counts</button>
    </p>
    <div v-if="open" class="mt-3 space-y-3">
      <MeAssignmentNotice with-default @changed="emit('changed')" />
      <MeLensDisclosure variant="line" :disclosure="disclosure" />
    </div>
  </div>
</template>
