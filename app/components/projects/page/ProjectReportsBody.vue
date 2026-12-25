<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import InfoDot from '../../ui/InfoDot.vue'
import CcHeaderNotes from '../../reporting/cost-centre/CcHeaderNotes.vue'
import LaneToggle from '../../reporting/LaneToggle.vue'
import DateRangeControl from '../../reporting/DateRangeControl.vue'
import PrintButton from '../../reporting/PrintButton.vue'
import ReportPrintHeader from '../../reporting/ReportPrintHeader.vue'
import type { ReportPrintFacts } from '../../reporting/print-facts'
import ProjectChargebackView from '../ChargebackView.vue'
import ProjectOutlook from '../ProjectOutlook.vue'
import ProjectAgents from '../ProjectAgents.vue'
import ProjectWorkItems from '../ProjectWorkItems.vue'
import ProjectPeople, { type PersonRow } from '../ProjectPeople.vue'
import ProjectAssignmentsCard from '../ProjectAssignmentsCard.vue'
import MoreMenu from '../MoreMenu.vue'
import AssignedFreshnessNote from '../AssignedFreshnessNote.vue'
import { codexUsdText } from '../../ai-budget/view-state'
import { teammateDrillTarget, type DrillTarget } from '../../reporting/drill-contract'
import { useInView } from '../../../composables/useInView'
import { peopleCount } from '#shared/usage/assignment-label'
import { isSpendFloor } from '#shared/projects/spend-floor'
import { PROJECT_LENS_COPY, type SpendLens } from '#shared/usage/lens'
import type { ProjectAgentsResponse } from '#shared/agent-cost/project-section'
import type { WorkItemsResponse } from '#shared/work/report'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { ProjectReportsChargebackResp, ProjectReportsResp } from './reports'
import { showAssignedNote, statedText } from './team'

type Frame = Parameters<typeof teammateDrillTarget>[2]

const props = defineProps<{
  payload: ProjectReportsResp | ProjectReportsChargebackResp
  data: ProjectReportsResp | null
  cb: ProjectReportsChargebackResp | null
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
  base: string
  grants: Parameters<typeof teammateDrillTarget>[0]
  frame: Frame
  backRoute: RouteLocationRaw
  agents: ProjectAgentsResponse | null
  workItems: WorkItemsResponse | null | undefined
  workItemsFailed: boolean
  workItemsQuery: Record<string, string | undefined>
  windowParams: Record<string, string | undefined>
  peopleTitle: string
  listTotals: boolean
  periodWords: string
  windowWord: string
  printFacts: ReportPrintFacts | null
  asOf: string | null
}>()
const emit = defineEmits<{ retry: []; 'retry-work': []; changed: []; below: [] }>()
const lane = defineModel<SpendLens>('lane', { required: true })
const PROJECT_LENS_CAPTIONS: Record<SpendLens, string> = {
  usage: PROJECT_LENS_COPY.usage.caption,
  chargeback: PROJECT_LENS_COPY.chargeback.caption,
}
const echoedLane = computed(() => lane.value)

// why(security): a contributor is a link only when the server says can_drill; absent counts as false
function contributorTarget(row: { teammate_id: string; is_active: boolean; can_drill?: boolean }): DrillTarget | null {
  return teammateDrillTarget(
    props.grants,
    { id: row.teammate_id, isActive: row.is_active, hasInScopeWindowRow: row.can_drill === true, isProvisional: false },
    props.frame,
  )
}
const reportsData = computed(() => props.data)
const reportsCb = computed(() => props.cb)
const reportsPayload = computed(() => props.payload)
const reportsFloor = computed(() => isSpendFloor(props.data?.budget))
const reportsRows = computed<PersonRow[]>(() =>
  (props.data?.contribution.named ?? []).map((r) => ({
    id: r.teammate_id,
    name: r.display_name,
    usd: r.cost_usd,
    floor: r.lower_bound === true,
    opens: true,
    target: contributorTarget(r),
  })),
)
const reportsAssignedNote = computed(() =>
  showAssignedNote(props.data?.contribution.assigned_freshness, props.data?.contribution.assigned_people ?? 0),
)

const below = ref<HTMLElement | null>(null)
const seen = useInView(below)
watch(seen, (v) => v && emit('below'), { immediate: true })

const peopleRef = ref<InstanceType<typeof ProjectPeople> | null>(null)
defineExpose({ refresh: () => peopleRef.value?.refresh() })
</script>

<template>
  <div>
      <nav class="text-[12px] text-carbon-3 mb-2 flex items-center gap-1.5" data-testid="project-reports-crumb">
        <NuxtLink :to="backRoute" class="hover:text-brand-harmony hover:underline">Reports</NuxtLink>
        <span aria-hidden="true">›</span>
        <span class="text-carbon-1 font-semibold">{{ reportsPayload.project.display_name ?? reportsPayload.project.code }}</span>
      </nav>
      <p
        v-if="reportsPayload.scope?.src"
        class="text-[12px] text-carbon-3 mb-3"
        data-testid="project-reports-provenance"
      >
        from Reports · {{ windowWord }}
        <InfoDot label="What the drill carried">
          The entry scope and window ride the link and this page echoes them, so going back restores
          the report you came from exactly, even after a refresh or on a shared link.
        </InfoDot>
      </p>

      <header class="flex items-center gap-x-4 gap-y-2 flex-wrap mb-5">
        <div class="mr-auto min-w-0">
          <h1 class="text-[28px] leading-9 font-bold tracking-[-0.5px] m-0 text-carbon">
            {{ reportsPayload.project.display_name ?? reportsPayload.project.code }}<span class="text-[17px] font-normal text-carbon-2" data-testid="project-period"> · {{ periodWords }}</span>
          </h1>
          <p class="text-[12px] text-carbon-3 m-0" data-testid="project-sub">{{ reportsPayload.project.code }} · You see this through your report access.</p>
        </div>
        <LaneToggle v-model="lane" :captions="PROJECT_LENS_CAPTIONS" :show-caption="false" :show-qualifier="false" />
        <InfoDot label="About these figures">
          {{ PROJECT_LENS_CAPTIONS[echoedLane] }}
          <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
            <NuxtLink to="/help#utc-days" class="underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
        </InfoDot>
        <CcHeaderNotes
          v-if="reportsData"
          :provider-states="reportsData.meta.providerStates"
          :coverage="reportsData.meta.coverage ?? undefined"
          placement-note
          lane="usage"
        />
        <MoreMenu>
          <DateRangeControl />
          <PrintButton />
        </MoreMenu>
      </header>
      <ReportPrintHeader :facts="printFacts" :as-of="asOf" />

      <div class="space-y-4">
        <ProjectChargebackView
          v-if="reportsCb"
          :block="reportsCb.chargeback"
          :window="reportsCb.window"
          :window-word="windowWord"
          :drill-target="contributorTarget"
        />

        <template v-if="reportsData">
          <ProjectOutlook
            :outlook="state === 'ready' ? outlook : null"
            :state="state"
            :base="base"
            :period-word="windowWord"
            :assigned-freshness="reportsData.contribution.assigned_freshness ?? null"
            @retry="emit('retry')"
            @changed="emit('changed')"
          />
          <ProjectWorkItems :report="workItems" :base="base" :failed="workItemsFailed" :window-query="workItemsQuery" @retry="emit('retry-work')" />

          <ProjectPeople
            ref="peopleRef"
            data-testid="project-reports-contribution"
            :title="peopleTitle"
            :rows="reportsRows"
            :base="base"
            :window-query="windowParams"
            :total="listTotals ? codexUsdText(Number(reportsData.budget.window_cost_usd), reportsFloor) : null"
            :rest-amount="reportsData.contribution.rest ?? null"
          >
            <li v-if="reportsData.contribution.remainder.members > 0" class="py-2 text-sm text-carbon" data-testid="project-reports-remainder">
              <span class="flex justify-between gap-3">
                <span>{{ peopleCount(reportsData.contribution.remainder.members) }}<template v-if="reportsRows.length"> outside your access</template></span>
                <strong class="tabular-nums">{{ statedText(reportsData.contribution.remainder) }}</strong>
              </span>
              <span v-if="!reportsRows.length" class="text-[12px] text-carbon-3">Your report access shows the project's spend, not who used it.</span>
            </li>
            <li v-if="reportsData.contribution.assigned_people > 0 || reportsAssignedNote" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="project-reports-assigned">
              <span>
                Assigned usage<span class="text-[12px] text-carbon-3"> · {{ peopleCount(reportsData.contribution.assigned_people) }}</span>
                <AssignedFreshnessNote v-if="reportsAssignedNote" class="ml-2" :freshness="reportsData.contribution.assigned_freshness ?? null" what="assigned" />
              </span>
              <strong class="tabular-nums">{{ codexUsdText(Number(reportsData.contribution.assigned_usd), reportsData.contribution.assigned_lower_bound === true) }}</strong>
            </li>
            <li v-if="Number(reportsData.budget.agent_cost_usd ?? 0) > 0 || reportsData.budget.agent_incomplete" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="people-agents">
              <span>Agents' run cost</span><strong class="tabular-nums">{{ codexUsdText(Number(reportsData.budget.agent_cost_usd), reportsData.budget.agent_incomplete === true) }}</strong>
            </li>
            <template #foot>
              <p v-if="reportsRows.length" class="text-[12px] text-carbon-3 mt-1" data-testid="project-reports-recorded">Opening someone's sessions here is recorded.</p>
              <p v-if="listTotals && reportsData.budget.dollars_incomplete" class="text-[12px] font-semibold text-rag-amber mt-1" data-testid="project-reports-incomplete">{{ reportsData.budget.dollars_incomplete }}</p>
            </template>
          </ProjectPeople>

          <div ref="below" class="space-y-4">
            <ProjectAgents v-if="agents" :agents="agents" />
          <ProjectAssignmentsCard v-if="seen" :key="reportsData.project.id" :project-id="reportsData.project.id" />
          </div>
        </template>
      </div>
  </div>
</template>
