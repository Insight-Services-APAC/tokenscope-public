<script setup lang="ts">
import { computed, ref } from 'vue'
import InfoDot from '../../ui/InfoDot.vue'
import ProjectPeople, { type PersonRow } from '../ProjectPeople.vue'
import AskAboutChange from '../AskAboutChange.vue'
import AssignedFreshnessNote from '../AssignedFreshnessNote.vue'
import { codexUsdText } from '../../ai-budget/view-state'
import { fmtTokens, fmtUsd, fmtUtcDay } from '../../../composables/useFormat'
import { isSpendFloor } from '#shared/projects/spend-floor'
import { assignmentWho, peopleCount } from '#shared/usage/assignment-label'
import { SMALL_GROUP_MIN } from '#shared/schemas/usage-assignment'
import type { MemberContribution } from '#shared/schemas/usage'
import { showAssignedNote, statedText, type ProjectResp } from './team'

const props = defineProps<{
  data: ProjectResp
  me: string | null
  title: string
  base: string
  windowParams: Record<string, string | undefined>
  // why(invariant): with no headline to carry the period's total and what it leaves out (it is loading, or failed), the list states both.
  listTotals: boolean
  askWindow: { month?: string | undefined; from?: string | undefined; to?: string | undefined }
}>()

const spendUsd = computed(() => Number(props.data.budget.window_cost_usd))
const lowerBound = computed(() => isSpendFloor(props.data.budget))
const agentUsd = computed(() => Number(props.data.budget.agent_cost_usd ?? 0))

// why(invariant): a floor is never compared, so someone whose usage on either side has no price has a change that is not known.
function changeWords(m: MemberContribution): string | null {
  const change = props.data.team.change
  const c = change && !change.empty_reason ? change.members[m.teammate_id] : null
  if (!c) return null
  if (c.incomplete || m.lower_bound) return 'Not known'
  if (c.change_pct === null) return Number(c.current_usd) > 0 ? 'new' : null
  return `${c.change_pct > 0 ? '+' : ''}${Math.round(c.change_pct)}% ${change!.label}`
}
const shareOf = (usd: number): string => `${spendUsd.value > 0 ? Math.round((usd / spendUsd.value) * 100) : 0}% of the spend`
const daysWord = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`
// why(rbac): the route serves someone else's sessions only to the project's manager, so only their rows open for everyone; anyone else opens their own.
const rows = computed<PersonRow[]>(() =>
  props.data.team.members.map((m) => {
    const name = m.display_name ?? m.email
    const own = m.teammate_id === props.me
    return {
      id: m.teammate_id,
      name: own ? 'You' : name,
      ...(own ? { alias: name } : {}),
      usd: m.cost_usd,
      floor: m.lower_bound === true,
      facts: [daysWord(m.active_days), `last ${fmtTimeAgo(m.last_event)}`],
      opensTo: [
        ...(m.lower_bound && Number(m.cost_per_active_day) === 0 ? [] : [`${codexUsdText(Number(m.cost_per_active_day), m.lower_bound === true)} a day used`]),
        `${fmtTokens(m.tokens)} tokens`,
        ...(lowerBound.value ? [] : [shareOf(Number(m.cost_usd))]),
      ],
      change: changeWords(m),
      opens: own || props.data.viewer.role === 'manager',
    }
  }),
)
// why(invariant): a person's amount holds today and their change does not, so the list says which days the change compares.
const changeBasis = computed(() => {
  const c = props.data.team.change
  return c && !c.empty_reason && c.days > 0 && rows.value.some((r) => r.change)
    ? `Changes compare the first ${c.days} settled ${c.days === 1 ? 'day' : 'days'} of each month.`
    : null
})
const mover = computed(() => {
  const c = props.data.team.change
  const m = c?.can_ask ? props.data.team.members.find((x) => x.teammate_id === c.mover_teammate_id) : null
  return m ? { id: m.teammate_id, name: m.display_name ?? m.email } : null
})
// why(rbac): a viewer who may not see who used the project still sees their own row, so the line for the others leaves them out.
const hiddenPeople = computed(() => props.data.team.member_count - props.data.team.members.length)
function assignmentDays(a: { from_day: string; to_day: string | null }): string {
  return a.to_day ? `${fmtUtcDay(a.from_day)} to ${fmtUtcDay(a.to_day, { year: true })}` : `from ${fmtUtcDay(a.from_day, { year: true })}`
}
// why(invariant): the total of one assignment says its amount twice, so it goes and its "how current" note moves to that line; a withheld amount keeps the total, the one place it is counted.
const soleAssigned = computed(() => {
  const t = props.data.team
  const only = t.assigned.length === 1 && !t.assigned_other ? t.assigned[0]! : null
  return !!only && only.cost_usd != null && Number(only.cost_usd) === Number(t.assigned_usd)
})
const assignedNote = computed(() => showAssignedNote(props.data.team.assigned_freshness, props.data.team.assigned_people))
const memberIngestOnlyUsd = computed(() => Number(props.data.lane_coverage.member_ingest_only_usd))

const peopleRef = ref<InstanceType<typeof ProjectPeople> | null>(null)
defineExpose({ refresh: () => peopleRef.value?.refresh() })
</script>

<template>
  <ProjectPeople ref="peopleRef" :title="title" :rows="rows" :base="base" :window-query="windowParams" :total="listTotals ? codexUsdText(spendUsd, lowerBound) : null" :rest-amount="data.team.rest ?? null">
    <template v-if="!data.velocity.is_flagged && data.team.change?.mover_sentence" #lead>
      <p class="flex items-center justify-between gap-3 flex-wrap text-[13px] text-carbon-2">
        <span data-testid="team-mover-sentence">{{ data.team.change.mover_sentence }}</span>
        <AskAboutChange v-if="mover" :code="data.project.code" :teammate-id="mover.id" :name="mover.name" :window="askWindow" />
      </p>
    </template>
    <li v-if="hiddenPeople > 0" class="py-2 text-sm text-carbon" data-testid="team-owner-aggregate-note">
      <span class="flex justify-between gap-3">
        <span>{{ peopleCount(hiddenPeople) }}<template v-if="rows.length"> besides you</template></span>
        <strong v-if="data.team.others" class="tabular-nums">{{ statedText(data.team.others) }}</strong>
      </span>
      <span class="text-[12px] text-carbon-3">Only the project's own people see who.</span>
    </li>
    <li v-for="a in data.team.assigned" :key="a.assignment_id" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="team-assigned-line">
      <span>
        {{ assignmentWho(a.units, a.named_count) }}
        <span class="text-[12px] text-carbon-3"> · assigned · {{ peopleCount(a.people) }} · {{ assignmentDays(a) }}</span>
        <AssignedFreshnessNote v-if="soleAssigned" class="ml-2" :freshness="data.team.assigned_freshness ?? null" what="assigned" />
      </span>
      <strong v-if="a.cost_usd != null" class="tabular-nums">{{ codexUsdText(Number(a.cost_usd), a.lower_bound === true) }}</strong>
      <span v-else class="text-[12px] text-carbon-3 whitespace-nowrap" data-testid="team-assigned-withheld">
        Not shown
        <InfoDot label="Why this amount is not shown">
          An assignment on this project covers fewer than {{ SMALL_GROUP_MIN }} people, so its amount is shown only to
          someone who may already see each of those people's usage. It is counted in All assigned usage.
        </InfoDot>
      </span>
    </li>
    <li v-if="data.team.assigned_other" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="team-assigned-other">
      <span>Other assignments <span class="text-[12px] text-carbon-3"> · the {{ data.team.assigned_other.assignments.toLocaleString('en-US') }} with no amount, together</span></span>
      <strong class="tabular-nums">{{ statedText(data.team.assigned_other) }}</strong>
    </li>
    <li v-if="!soleAssigned && (data.team.assigned.length || assignedNote)" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="team-assigned-subtotal">
      <span>
        All assigned usage<span v-if="data.team.assigned_people > 0" class="text-[12px] text-carbon-3"> · {{ peopleCount(data.team.assigned_people) }}</span>
        <AssignedFreshnessNote class="ml-2" :freshness="data.team.assigned_freshness ?? null" what="assigned" />
      </span>
      <strong class="tabular-nums">{{ codexUsdText(Number(data.team.assigned_usd), data.team.assigned_lower_bound === true) }}</strong>
    </li>
    <li v-if="agentUsd > 0 || data.budget.agent_incomplete" class="py-2 flex justify-between gap-3 text-sm text-carbon" data-testid="people-agents">
      <span>Agents' run cost</span><strong class="tabular-nums">{{ codexUsdText(agentUsd, data.budget.agent_incomplete === true) }}</strong>
    </li>
    <li v-if="!data.team.member_count && !data.team.assigned.length && agentUsd === 0 && !data.budget.agent_incomplete" class="py-2 text-sm text-carbon-3">No spend in this period yet.</li>
    <template #foot>
      <p v-if="changeBasis" class="text-[12px] text-carbon-3 mt-1" data-testid="team-change-basis">{{ changeBasis }}</p>
      <p v-if="listTotals && data.budget.dollars_incomplete" class="text-[12px] font-semibold text-rag-amber mt-1" data-testid="project-hero-incomplete">{{ data.budget.dollars_incomplete }}</p>
      <p v-if="data.untagged_pressure.conversations > 0" class="text-[13px] text-carbon-2 mt-2" data-testid="untagged-pressure">
        {{ data.untagged_pressure.conversations }} more session{{ data.untagged_pressure.conversations === 1 ? '' : 's' }} by these people ({{ fmtUsd(data.untagged_pressure.cost_usd) }}) may belong here.
        <InfoDot label="About sessions that may belong here">Sessions on no project. Everyone tags their own, from their to-do list.</InfoDot>
      </p>
      <p v-if="memberIngestOnlyUsd > 0" class="text-[13px] text-carbon-2 mt-2" data-testid="lane-excluded-bucket">
        {{ fmtUsd(memberIngestOnlyUsd) }} more can't be put on any project<template v-if="data.lane_coverage.member_ingest_only_tools.length"> ({{ data.lane_coverage.member_ingest_only_tools.join(', ') }})</template>.
        <InfoDot label="About usage with no project">
          <span data-testid="lane-excluded-non-additive">
            These people's own totals on surfaces that carry no project tag. Company and Business Unit totals count it.
            It appears in full on every project they're on, so don't add it up across projects.
          </span>
        </InfoDot>
      </p>
    </template>
  </ProjectPeople>
</template>
