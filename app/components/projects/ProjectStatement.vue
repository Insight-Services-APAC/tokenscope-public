<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ProjectCloseOut from './ProjectCloseOut.vue'

const props = defineProps<{ code: string; todayUtc: string | null }>()

function defaultFrom(today: string): string {
  const y = Number(today.slice(0, 4))
  const m = Number(today.slice(5, 7))
  if (today.slice(8, 10) !== '01') return `${today.slice(0, 7)}-01`
  return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`
}

const from = ref('')
const to = ref('')
watch(
  () => props.todayUtc,
  (today) => {
    if (!today || from.value) return
    from.value = defaultFrom(today)
    to.value = today
  },
  { immediate: true },
)

const range = ref<{ from: string; to: string } | null>(null)
const problem = computed<string | null>(() => {
  if (!from.value || !to.value) return 'Pick both days.'
  if (from.value > to.value) return 'The start day is after the end day.'
  if (props.todayUtc && from.value >= props.todayUtc) return 'Start on a day before today: today is still filling and is left out.'
  return null
})
function show() {
  if (problem.value) return
  range.value = { from: from.value, to: to.value }
}
</script>

<template>
  <div class="space-y-4" data-testid="manage-statement-body">
    <p class="text-[12px] text-carbon-2">
      The same statement as a project's close-out, for the dates you pick. Dates are UTC days and only settled days count: a day still filling is left out.
    </p>
    <div class="flex items-end gap-3 flex-wrap print:hidden">
      <label class="text-[11px] text-carbon-3">
        From
        <input v-model="from" type="date" class="block px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="statement-from">
      </label>
      <label class="text-[11px] text-carbon-3">
        To
        <input v-model="to" type="date" class="block px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="statement-to">
      </label>
      <UiButton kind="primary" size="sm" :disabled="!!problem" data-testid="statement-show" @click="show">Show statement</UiButton>
    </div>
    <p v-if="problem" class="text-[12px] text-carbon-3 print:hidden" data-testid="statement-problem">{{ problem }}</p>
    <ProjectCloseOut v-if="range" :key="`${range.from}-${range.to}`" :code="code" :range="range" />
  </div>
</template>
