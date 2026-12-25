<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BudgetEndAlert from '../BudgetEndAlert.vue'
import GettingStarted from '../GettingStarted.vue'
import AskAboutChange from '../AskAboutChange.vue'
import OutlookRequestsCard from '../OutlookRequestsCard.vue'
import ProjectAgents from '../ProjectAgents.vue'
import CopilotWhere from '../CopilotWhere.vue'
import ProjectAssignmentsCard from '../ProjectAssignmentsCard.vue'
import type { ManageTab } from '../ManagePanel.vue'
import ProjectBudgetCard from './ProjectBudgetCard.vue'
import ProjectGoingCard from './ProjectGoingCard.vue'
import ProjectHeadingCard from './ProjectHeadingCard.vue'
import ProjectBreakdown from './ProjectBreakdown.vue'
import ProjectWorkCost from './ProjectWorkCost.vue'
import ProjectLookAfter from './ProjectLookAfter.vue'
import { useInView } from '../../../composables/useInView'
import type { ProjectSetupResponse } from '#shared/projects/setup'
import type { ProjectAgentsResponse } from '#shared/agent-cost/project-section'
import type { WorkItemsResponse } from '#shared/work/report'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { ProjectResp } from './team'

const props = defineProps<{
  data: ProjectResp
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
  me: string | null
  base: string
  canManage: boolean
  canAsk: boolean
  askLabel: string
  setup: ProjectSetupResponse | null
  agents: ProjectAgentsResponse | null
  workItems: WorkItemsResponse | null
  workItemsFailed: boolean
  workItemsQuery: Record<string, string | undefined>
  windowParams: Record<string, string | undefined>
  askWindow: { month?: string | undefined; from?: string | undefined; to?: string | undefined }
  periodWord: string
  peopleTitle: string
  listTotals: boolean
}>()
const emit = defineEmits<{ changed: []; manage: [tab?: ManageTab]; ask: []; retry: []; 'retry-work': []; below: [] }>()

const ready = computed(() => (props.state === 'ready' ? props.outlook : null))
const mover = computed(() => {
  const c = props.data.team.change
  const m = c?.can_ask ? props.data.team.members.find((x) => x.teammate_id === c.mover_teammate_id) : null
  return m ? { id: m.teammate_id, name: m.display_name ?? m.email } : null
})
// why(invariant): the sentence is the velocity section's when spend is rising, and the people list's otherwise.
const moverSentence = computed(() => (props.data.velocity.is_flagged ? (props.data.team.change?.mover_sentence ?? null) : null))
const workReport = computed(() => (props.workItems?.has_work_items && !props.workItems.classified_only ? props.workItems : null))
const noTickets = computed(() => !!props.workItems && !workReport.value)

const below = ref<HTMLElement | null>(null)
const seen = useInView(below)
watch(seen, (v) => v && emit('below'), { immediate: true })

const breakdown = ref<InstanceType<typeof ProjectBreakdown> | null>(null)
defineExpose({ refresh: () => breakdown.value?.refresh() })
</script>

<template>
  <div class="space-y-4">
    <OutlookRequestsCard v-if="ready?.requests?.items.length" :outlook="ready" @changed="emit('changed')" />
    <BudgetEndAlert
      v-if="canManage && setup?.budget_end"
      :project-id="data.project.id"
      :project-name="data.project.display_name"
      :alert="setup.budget_end"
      @changed="emit('changed')"
    />
    <GettingStarted
      v-if="canManage && setup?.getting_started"
      :strip="setup.getting_started"
      :project-name="data.project.display_name"
      @open-members="emit('manage', 'members')"
      @open-budget="emit('manage', 'budget')"
    />

    <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <div class="space-y-4">
        <ProjectBudgetCard
          :outlook="outlook"
          :state="state"
          :can-manage="canManage"
          :can-change="canManage"
          :assigned-freshness="data.team.assigned_freshness ?? null"
          :provider-states="data.providerStates"
          :coverage="data.coverage"
          @retry="emit('retry')"
          @budget="emit('manage', 'budget')"
        />
        <ProjectGoingCard :outlook="ready" :velocity="data.velocity" :mover="moverSentence">
          <AskAboutChange v-if="mover" :code="data.project.code" :teammate-id="mover.id" :name="mover.name" :window="askWindow" />
        </ProjectGoingCard>
      </div>
      <ProjectHeadingCard v-if="ready" :outlook="ready" />
    </div>

    <ProjectBreakdown
      ref="breakdown"
      :data="data"
      :outlook="outlook"
      :state="state"
      :me="me"
      :base="base"
      :window-params="windowParams"
      :ask-window="askWindow"
      :period-word="periodWord"
      :people-title="peopleTitle"
      :list-totals="listTotals"
    />

    <div ref="below" class="space-y-4" data-testid="project-below">
      <p v-if="workItemsFailed" class="text-[13px] text-brand-heart" data-testid="work-cost-error">
        Could not load the cost per work item. <button type="button" class="font-semibold underline" @click="emit('retry-work')">Retry</button>
      </p>
      <div class="grid grid-cols-1 gap-4" :class="workReport ? 'lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]' : ''">
        <ProjectWorkCost v-if="workReport" :report="workReport" :base="base" :window-query="workItemsQuery" :spend-usd="Number(data.budget.window_cost_usd)" @retry="emit('retry-work')" />
        <ProjectLookAfter
          :data="data"
          :budget-usd="Number(data.budget.allocation_usd) || null"
          :parts="ready?.person_parts ?? []"
          :can-manage="canManage"
          :can-ask="canAsk"
          :ask-label="askLabel"
          :no-tickets="noTickets"
          @manage="emit('manage', $event)"
          @ask="emit('ask')"
        />
      </div>
      <ProjectAgents v-if="agents" :agents="agents" />
      <CopilotWhere :repositories="data.copilot_by_repository" />
      <ProjectAssignmentsCard v-if="seen" :key="data.project.id" :project-id="data.project.id" />
    </div>
  </div>
</template>
