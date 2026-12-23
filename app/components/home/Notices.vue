<script setup lang="ts">
import { computed } from 'vue'
import { useMyAssignmentsRead } from '../../composables/useMyAssignments'
import {
  coverageSentence,
  defaultToolWords,
  type MyAssignmentsResponse,
  type MyDefaultsResponse,
} from '../me/assignment-notice-copy'
import { countsTowards } from '../assignments/assignment-copy'
import { fmtUtcDay } from '../../composables/useFormat'
import { shiftUtcDay } from '#shared/reports/clock'

const props = defineProps<{
  stopped: { id: string; tool: string; device: string; lastDay: string | null }[]
  inboxUnread: number
  month: string
  toolsFailed: boolean
  toolsChecking: boolean
}>()
const emit = defineEmits<{ 'check-tools': [] }>()

// why(invariant): a tool stops part way through the last day it sent, so its figures are whole only to the day before.
const lastWholeDay = (day: string) => fmtUtcDay(shiftUtcDay(day, -1))

const coverage = useMyAssignmentsRead<MyAssignmentsResponse>('/api/v1/me/assignments')
const defaults = useMyAssignmentsRead<MyDefaultsResponse>('/api/v1/me/default-project')
// why(invariant): said only in the month the default started, so the person knows from which day it counts.
const newDefaults = computed(() => (defaults.data.value?.defaults ?? []).filter((d) => props.month && d.fromDay.startsWith(props.month)))
// why(invariant): a default can be for one tool, so its line names the tool, and the one for all tools leaves out those with a default of their own.
const defaultUsage = (tool: string) => {
  if (tool !== '*') return `new ${defaultToolWords(tool)} usage you do not tag`
  return (defaults.data.value?.defaults ?? []).some((d) => d.tool !== '*') ? 'new usage you do not tag in your other tools' : 'new usage you do not tag'
}
</script>

<template>
  <div class="space-y-3">
    <p v-if="toolsFailed || toolsChecking" class="text-sm text-carbon flex flex-wrap items-center gap-x-3" data-testid="tools-check-failed">
      <span role="alert">{{ toolsChecking ? 'Checking your tools…' : "Couldn't check your tools." }}</span>
      <button
        type="button"
        class="text-brand-harmony font-semibold hover:underline"
        :aria-disabled="toolsChecking"
        data-testid="tools-check-again"
        @click="emit('check-tools')"
      >Try again</button>
    </p>
    <div
      v-for="t in stopped"
      :key="t.id"
      class="rounded-lg border border-rag-amber/40 bg-rag-amber/5 px-4 py-3 flex flex-wrap items-center justify-between gap-2"
      :data-testid="`stopped-tool-${t.id}`"
    >
      <p class="text-sm text-carbon">
        <template v-if="t.lastDay"><span class="font-bold">{{ t.tool }}'s figures run to {{ lastWholeDay(t.lastDay) }}.</span> It stopped sending from {{ t.device }}.</template>
        <template v-else><span class="font-bold">{{ t.tool }} stopped sending.</span> {{ t.device }}</template>
      </p>
      <NuxtLink to="/account#your-devices" class="text-sm text-brand-harmony font-semibold hover:underline">Check the connection</NuxtLink>
    </div>
    <p v-if="inboxUnread > 0" class="text-sm text-carbon" data-testid="inbox-waiting">
      {{ inboxUnread }} {{ inboxUnread === 1 ? 'thing is' : 'things are' }} waiting in your
      <NuxtLink to="/inbox" class="text-brand-harmony font-semibold hover:underline">inbox</NuxtLink>.
    </p>
    <p
      v-for="a in coverage.data.value?.assignments ?? []"
      :key="a.id"
      class="text-sm text-carbon-2"
      data-testid="assignment-line"
    >
      {{ coverageSentence(a) }}
      <NuxtLink to="/usage?counts=1" class="text-brand-harmony font-semibold hover:underline">See where your usage counts</NuxtLink>
    </p>
    <p v-for="d in newDefaults" :key="d.tool" class="text-sm text-carbon-2" data-testid="default-set-line">
      From {{ fmtUtcDay(d.fromDay) }}, {{ defaultUsage(d.tool) }} goes to {{ countsTowards(d.shares) }}. Earlier days do not move.
    </p>
  </div>
</template>
