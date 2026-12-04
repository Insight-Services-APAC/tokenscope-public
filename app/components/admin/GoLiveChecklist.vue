<script setup lang="ts">
import { computed } from 'vue'
import type { GoLiveChecklist } from '#shared/admin/go-live'

const props = defineProps<{ checklist: GoLiveChecklist }>()

const allDone = computed(() => props.checklist.total > 0 && props.checklist.done === props.checklist.total)
const pct = computed(() => (props.checklist.total > 0 ? Math.round((props.checklist.done / props.checklist.total) * 100) : 0))
const heading = computed(() =>
  allDone.value
    ? `Ready to go live: all ${props.checklist.total} done`
    : `Ready to go live: ${props.checklist.done} of ${props.checklist.total}`,
)
</script>

<template>
  <details
    class="mb-4 rounded-xl border border-calm-2 bg-paper group"
    :open="!allDone"
    data-testid="admin-golive"
    :data-state="allDone ? 'done' : 'open'"
  >
    <summary class="flex items-center gap-3 px-4 py-3 cursor-pointer list-none min-h-[44px]">
      <span class="text-sm font-bold text-carbon" data-testid="admin-golive-heading">{{ heading }}</span>
      <span
        class="flex-1 max-w-[240px] h-2 rounded bg-calm-2 overflow-hidden"
        role="progressbar"
        :aria-valuenow="checklist.done"
        aria-valuemin="0"
        :aria-valuemax="checklist.total"
        :aria-label="heading"
      ><span class="block h-full bg-brand-harmony" :style="{ width: `${pct}%` }" /></span>
      <span class="ml-auto text-xs font-semibold text-brand-harmony">
        <span class="group-open:hidden">Show</span><span class="hidden group-open:inline">Hide</span>
      </span>
    </summary>
    <ul class="list-none m-0 px-4 pb-3 divide-y divide-calm-2" data-testid="admin-golive-lines">
      <li
        v-for="l in checklist.lines"
        :key="l.key"
        class="flex items-center gap-3 py-2 text-sm"
        :data-testid="`admin-golive-${l.key}`"
        :data-done="l.done ? 'true' : 'false'"
      >
        <span
          class="shrink-0 w-5 text-center font-bold"
          :class="l.done ? 'text-rag-green' : 'text-rag-amber'"
          aria-hidden="true"
        >{{ l.done ? '✓' : '!' }}</span>
        <span class="sr-only">{{ l.done ? 'Done:' : 'To do:' }}</span>
        <span class="min-w-0 flex-1 text-carbon">{{ l.label }}</span>
        <NuxtLink
          v-if="l.action"
          :to="l.action.to"
          class="shrink-0 inline-flex min-h-[32px] items-center px-3 rounded-md border border-calm-2 text-sm font-bold text-brand-harmony no-underline hover:border-brand-harmony/40"
          :data-testid="`admin-golive-action-${l.key}`"
        >{{ l.action.label }}</NuxtLink>
      </li>
    </ul>
  </details>
</template>
