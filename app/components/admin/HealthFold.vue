<script setup lang="ts">
import { computed, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    title: string
    summary?: string
    status?: 'ok' | 'problem' | 'unknown'
    testid: string
    lazy?: boolean
  }>(),
  { summary: '', status: 'unknown', lazy: false },
)
const emit = defineEmits<{ open: [] }>()

const isOpen = ref(props.status === 'problem')
const everOpened = ref(isOpen.value)
if (everOpened.value) emit('open')

watch(
  () => props.status,
  (s) => {
    if (s === 'problem') isOpen.value = true
  },
)
watch(isOpen, (o) => {
  if (o && !everOpened.value) {
    everOpened.value = true
    emit('open')
  }
})

function onToggle(e: Event) {
  isOpen.value = (e.target as HTMLDetailsElement).open
}

const mark = computed(() => (props.status === 'ok' ? '✓' : props.status === 'problem' ? '!' : '–'))
const markClass = computed(() =>
  props.status === 'ok' ? 'text-rag-green' : props.status === 'problem' ? 'text-brand-hunger' : 'text-carbon-3',
)
const showBody = computed(() => !props.lazy || everOpened.value)
</script>

<template>
  <details
    class="group border-b border-calm-2 last:border-b-0"
    :open="isOpen"
    :data-testid="testid"
    :data-status="status"
    @toggle="onToggle"
  >
    <summary class="flex items-baseline gap-3 py-2.5 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
      <span class="w-4 shrink-0 text-center font-bold" :class="markClass" aria-hidden="true">{{ mark }}</span>
      <span class="sr-only">{{ status === 'ok' ? 'Healthy: ' : status === 'problem' ? 'Needs attention: ' : 'Not checked: ' }}</span>
      <span class="text-[14px] font-semibold text-carbon">{{ title }}</span>
      <span v-if="summary" class="text-[13px] text-carbon-3" :data-testid="`${testid}-summary`">{{ summary }}</span>
      <span class="ml-auto text-[12px] text-carbon-3 group-open:hidden" aria-hidden="true">Show</span>
      <span class="ml-auto text-[12px] text-carbon-3 hidden group-open:inline" aria-hidden="true">Hide</span>
    </summary>
    <div v-if="showBody" class="pb-4 pl-7">
      <slot />
    </div>
  </details>
</template>
