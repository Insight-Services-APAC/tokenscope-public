<script setup lang="ts">
import { computed, ref } from 'vue'
import InfoDot from '../../ui/InfoDot.vue'
import KitCard from '../../kit/KitCard.vue'
import UseInRepo from '../UseInRepo.vue'
import type { ManageTab } from '../ManagePanel.vue'
import { kitUsd } from '../../kit/format'
import { peopleCount } from '#shared/usage/assignment-label'
import { fmtUtcDay, fmtUsd } from '../../../composables/useFormat'
import { ACTIVITY_TAG_EXAMPLE, REPO_TAG_COMMAND } from '#shared/projects/repo-tag-command'
import type { ProjectResp } from './team'

const props = defineProps<{
  data: ProjectResp
  budgetUsd: number | null
  parts: ReadonlyArray<{ part_usd: string }>
  canManage: boolean
  canAsk: boolean
  askLabel: string
  noTickets: boolean
}>()
const emit = defineEmits<{ manage: [tab: ManageTab]; ask: [] }>()

const people = computed(() => (props.data.team.member_count ? peopleCount(props.data.team.member_count) : 'Who is on the project'))
// why(invariant): how it is divided is said only from two or more people's parts, and only to a manager, who sees everyone's.
const division = computed(() => {
  if (!props.canManage || props.parts.length < 2) return ''
  return new Set(props.parts.map((p) => p.part_usd)).size === 1 ? 'split evenly' : 'split by person'
})
const budget = computed(() => {
  if (!props.budgetUsd) return 'No budget'
  const amount = `${kitUsd(props.budgetUsd)}${props.data.window.is_month ? ' a month' : ''}`
  return division.value ? `${amount}, ${division.value}` : amount
})
const ended = computed(() => props.data.project.ended)
const endDate = computed(() => (props.data.project.last_day ? fmtUtcDay(props.data.project.last_day, { year: true }) : 'None'))
const inRepo = computed(() => props.data.viewer.access === 'member' && !ended.value)
const rest = ref(false)
const open = ref<'repo' | 'ticket' | null>(null)
const toggle = (key: 'repo' | 'ticket') => (open.value = open.value === key ? null : key)
const untagged = computed(() => props.data.untagged_pressure)
const ingestOnly = computed(() => Number(props.data.lane_coverage.member_ingest_only_usd))
const hasRest = computed(() => props.canManage || props.noTickets || untagged.value.conversations > 0 || ingestOnly.value > 0)
const btn = 'rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-brand-harmony hover:bg-brand-harmony-sheer'
const line = 'grid grid-cols-[6rem_minmax(0,1fr)_auto] sm:grid-cols-[9rem_minmax(0,1fr)_auto] items-center gap-3 border-t border-calm-2 py-2.5 text-[14px]'
</script>

<template>
  <KitCard title="Look after this project" data-testid="look-after">
    <ul class="m-0 list-none p-0">
      <li :class="line" data-testid="look-people">
        <b>People</b><span>{{ people }}</span>
        <button v-if="canManage" type="button" :class="btn" @click="emit('manage', 'members')">Change</button>
      </li>
      <li :class="line" data-testid="look-budget">
        <b>Budget</b><span>{{ budget }}</span>
        <button v-if="canManage && !ended" type="button" :class="btn" data-testid="look-budget-change" @click="emit('manage', 'budget')">Change</button>
        <button v-else-if="canAsk" type="button" :class="btn" data-testid="look-budget-ask" @click="emit('ask')">{{ askLabel }}</button>
      </li>
      <li :class="line" data-testid="look-end">
        <b>End date</b><span>{{ endDate }}</span>
        <button v-if="canManage" type="button" :class="btn" @click="emit('manage', 'end-date')">Set</button>
      </li>
      <li v-if="inRepo" :class="line" data-testid="look-repo">
        <b>Put a repo here</b><code class="break-all text-[13px] font-semibold text-brand-harmony">{{ REPO_TAG_COMMAND }}</code>
        <button type="button" :class="btn" :aria-expanded="open === 'repo'" data-testid="look-repo-how" @click="toggle('repo')">How</button>
      </li>
      <li v-if="inRepo && open === 'repo'"><UseInRepo :code="data.project.code" :name="data.project.display_name" opened /></li>
      <li v-if="hasRest" class="border-t border-calm-2 pt-2.5">
        <button type="button" class="text-[13px] font-semibold text-brand-harmony" :aria-expanded="rest" data-testid="look-more" @click="rest = !rest">
          {{ rest ? 'Show less' : 'More' }}
        </button>
      </li>
      <template v-if="rest">
        <li v-if="canManage" :class="line" data-testid="look-repositories">
          <b>Repositories</b><span>Which repositories count here</span>
          <button type="button" :class="btn" @click="emit('manage', 'repositories')">Change</button>
        </li>
        <li v-if="canManage" :class="line" data-testid="look-statement">
          <b>Statement</b><span>Print or send what the project used</span>
          <button type="button" :class="btn" @click="emit('manage', 'statement')">Open</button>
        </li>
        <li v-if="noTickets" :class="line" data-testid="look-tickets">
          <b>Cost per ticket</b><span>No work item named yet</span>
          <button type="button" :class="btn" :aria-expanded="open === 'ticket'" data-testid="look-tickets-how" @click="toggle('ticket')">How</button>
        </li>
        <li v-if="noTickets && open === 'ticket'" class="pb-2 text-[13px] text-carbon-2" data-testid="look-tickets-text">
          Name one and this shows what each ticket cost:
          <code class="rounded bg-track px-1">{{ ACTIVITY_TAG_EXAMPLE }}</code>. Branch names that start with an issue number or key are read too.
        </li>
        <li v-if="untagged.conversations > 0" :class="line" data-testid="look-untagged">
          <b>May belong here</b>
          <span>{{ untagged.conversations }} session{{ untagged.conversations === 1 ? '' : 's' }} on no project ({{ fmtUsd(untagged.cost_usd) }})</span>
          <InfoDot label="About sessions that may belong here">Sessions by these people on no project. Everyone tags their own, from their to-do list.</InfoDot>
        </li>
        <li v-if="ingestOnly > 0" :class="line" data-testid="look-no-project">
          <b>Carries no project</b>
          <span>{{ fmtUsd(ingestOnly) }} can't be put on any project</span>
          <InfoDot label="About usage with no project">
            These people's own totals on surfaces that carry no project tag. Company and Business Unit totals count it.
            It appears in full on every project they're on, so don't add it up across projects.
          </InfoDot>
        </li>
      </template>
    </ul>
  </KitCard>
</template>
