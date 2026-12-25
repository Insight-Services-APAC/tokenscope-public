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
import { lateFeedsSentence } from '#shared/usage/late-feeds'
import { copilotMayBeMissing } from '#shared/usage/needs-you'
import type { HomeUsage } from './types'

const props = defineProps<{
  usage: HomeUsage | null
  // why(invariant): 0 when a suggestion already says it, so it is never said twice.
  inboxUnread: number
  month: string
  toolsFailed: boolean
  toolsChecking: boolean
  hasTeam: boolean
  // why(invariant): the provider reports usage and nothing is emitted from a device, so projects, models and sessions are missing.
  providerOnly: boolean
}>()
const emit = defineEmits<{ 'check-tools': [] }>()

const coverage = useMyAssignmentsRead<MyAssignmentsResponse>('/api/v1/me/assignments')
const defaults = useMyAssignmentsRead<MyDefaultsResponse>('/api/v1/me/default-project')
// why(invariant): said only in the month the default started, so the person knows from which day it counts.
const newDefaults = computed(() => (defaults.data.value?.defaults ?? []).filter((d) => props.month && d.fromDay.startsWith(props.month)))
// why(invariant): a default can be for one tool, so its line names the tool, and the one for all tools leaves out those with a default of their own.
const defaultUsage = (tool: string) => {
  if (tool !== '*') return `new ${defaultToolWords(tool)} usage I do not tag`
  return (defaults.data.value?.defaults ?? []).some((d) => d.tool !== '*') ? 'new usage I do not tag in my other tools' : 'new usage I do not tag'
}
</script>

<template>
  <div class="space-y-2" data-testid="home-notes">
    <p v-if="usage && lateFeedsSentence(usage.late_feeds)" class="text-sm text-carbon-2" data-testid="late-feeds">{{ lateFeedsSentence(usage.late_feeds) }}</p>
    <p v-if="usage && copilotMayBeMissing(usage)" class="text-sm text-carbon-2" data-testid="me-copilot-coverage">
      Copilot usage may be incomplete: TokenScope cannot confirm it sees every GitHub organisation. An admin can fix this.
    </p>
    <p v-if="providerOnly" class="text-sm text-carbon-2" data-testid="provider-only">
      My provider reports usage, but nothing is sent from my machine yet. Connect a tool above to see projects, models and sessions.
    </p>
    <p v-if="toolsFailed || toolsChecking" class="text-sm text-carbon flex flex-wrap items-center gap-x-3" data-testid="tools-check-failed">
      <span role="alert">{{ toolsChecking ? 'Checking my tools…' : "Couldn't check my tools." }}</span>
      <button
        type="button"
        class="text-brand-harmony font-semibold hover:underline"
        :aria-disabled="toolsChecking"
        data-testid="tools-check-again"
        @click="emit('check-tools')"
      >Try again</button>
    </p>
    <p v-if="inboxUnread > 0" class="text-sm text-carbon" data-testid="inbox-waiting">
      {{ inboxUnread }} {{ inboxUnread === 1 ? 'thing is' : 'things are' }} waiting in my
      <NuxtLink to="/inbox" class="text-brand-harmony font-semibold hover:underline">inbox</NuxtLink>.
    </p>
    <p
      v-for="a in coverage.data.value?.assignments ?? []"
      :key="a.id"
      class="text-sm text-carbon-2"
      data-testid="assignment-line"
    >
      {{ coverageSentence(a) }}
      <NuxtLink to="/usage?counts=1" class="text-brand-harmony font-semibold hover:underline">See where my usage counts</NuxtLink>
    </p>
    <p v-for="d in newDefaults" :key="d.tool" class="text-sm text-carbon-2" data-testid="default-set-line">
      From {{ fmtUtcDay(d.fromDay) }}, {{ defaultUsage(d.tool) }} goes to {{ countsTowards(d.shares) }}. Earlier days do not move.
    </p>
    <p v-if="hasTeam" class="text-sm">
      <NuxtLink to="/reporting#my-team" class="font-semibold text-brand-harmony hover:underline" data-testid="my-team-line">My team's spend by reporting line</NuxtLink>
    </p>
    <UiFreshness v-if="usage && usage.has_ever_emitted !== false" :minutes="usage.freshness_minutes_ago" />
  </div>
</template>
