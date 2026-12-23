<script setup lang="ts">
import InfoDot from '../ui/InfoDot.vue'
import { OVER_ALLOWANCE_NOTHING_TO_DO, overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import { computed } from 'vue'
import BudgetStateCell from '../reporting/BudgetStateCell.vue'
import AssignedFreshnessNote from '../projects/AssignedFreshnessNote.vue'
import TotalsFreshnessChip from '../projects/TotalsFreshnessChip.vue'
import { monthLongWords } from '#shared/format/month-words'
import { projectedMonthEnd } from '../../composables/useRagState'
import { AI_TOOL_LABEL, type MyAiBudgetBody, type MyAiProjectRow } from '#shared/usage/me-ai-budget'
import { rowAmountText, splitHasUnpriced, toolAmountText } from '../ai-budget/view-state'
import { floorAmount, toolAmount } from './tool-amount'
import { totalFloor } from './total-floor'
import { TOOL_LANE_COLOUR as AI_COLOUR } from './tool-colours'
import type { ConsumptionResp, WhereItWentRow } from './types'

const props = defineProps<{ usage: ConsumptionResp; ai: MyAiBudgetBody | null; aiOn: boolean; noTagging?: boolean }>()
const emit = defineEmits<{ undecided: []; activity: [name: string] }>()

// why(invariant): the split by tool is a read of its own, so after a change of period it can still hold the one before; it is used only for the period on screen.
const samePeriod = computed(() => {
  const shown = props.usage.hero_tiles?.window
  const read = props.ai?.window
  return !shown || !read || (shown.from === read.from && shown.to === read.to)
})
const aiRows = computed(() => {
  const out = new Map<string, MyAiProjectRow>()
  if (!samePeriod.value) return out
  for (const r of props.ai?.where_it_went ?? []) out.set(r.project_id ?? '', r)
  return out
})
const splitFor = (projectId: string | null) => (props.aiOn ? (aiRows.value.get(projectId ?? '')?.by_tool ?? []) : [])
const splitTotalFor = (projectId: string | null) => (props.aiOn ? (aiRows.value.get(projectId ?? '')?.total_usd ?? null) : null)
// why(invariant): the server's floor marks a row with the preview off as well as on.
const amountText = (usd: string, atLeast: string | undefined, projectId: string | null) =>
  atLeast !== undefined
    ? toolAmount({ usd, at_least_usd: atLeast })
    : rowAmountText(usd, splitFor(projectId), splitTotalFor(projectId))
const rowUnpriced = (projectId: string | null) => splitHasUnpriced(splitFor(projectId))
// why(invariant): the project total is a lower bound when anyone's usage in it has no price (the server's flag), or the viewer's own split says theirs has none.
const rowLowerBound = (r: WhereItWentRow) => r.project_total_lower_bound === true || r.mine_at_least_usd !== undefined || rowUnpriced(r.project_id)

const monthEndLabel = computed(() => {
  const w = props.usage.hero_tiles?.window
  if (!w?.is_month || !w.month || !(w.days_in_month ?? 0)) return null
  return `${w.days_in_month} ${monthLongWords(w.month)}`
})

const whereItWent = computed(() => props.usage.where_it_went ?? null)
const whereMax = computed(() => {
  const w = whereItWent.value
  if (!w) return 1
  return Math.max(1e-9, ...w.rows.map((r) => Number(r.mine_usd)), Number(w.untagged_usd))
})
const NO_PROJECT_SEGMENTS = [
  { key: 'worklist', label: 'needs tagging', colour: 'bg-rag-amber' },
  { key: 'activity_tagged', label: 'activity-tagged', colour: 'bg-brand-harmony/60' },
  { key: 'dismissed', label: 'dismissed', colour: 'bg-cloud' },
  { key: 'untaggable', label: 'untaggable', colour: 'bg-calm' },
  { key: 'frozen', label: 'left over on usage that counts towards an ended budget (can\'t be changed)', colour: 'bg-calm-2' },
] as const
// why(invariant): the server's floor is on the whole no-project amount, so each part of it is a floor too.
const noProjectFloor = computed(() => whereItWent.value?.untagged_at_least_usd !== undefined)
const taggedFloor = computed(() => props.usage.mix.unallocated?.at_least_usd !== undefined)
const noProjectWorklistUsd = computed(() =>
  Number(whereItWent.value?.no_project?.worklist_usd ?? 0),
)
const noProjectSegments = computed(() => {
  const np = whereItWent.value?.no_project
  if (!np) return []
  const raw = NO_PROJECT_SEGMENTS.map((s) => ({
    ...s,
    usd: Number(np[`${s.key}_usd` as keyof typeof np] ?? 0),
  })).filter((s) => s.usd > 0)
  const sum = raw.reduce((a, s) => a + s.usd, 0)
  return sum > 0 ? raw.map((s) => ({ ...s, pct: (s.usd / sum) * 100 })) : []
})

function rowProjection(r: WhereItWentRow): number | null {
  const w = props.usage.hero_tiles?.window
  if (!w?.is_month || w.days_elapsed == null || w.days_in_month == null) return null
  if (!('allocation_usd' in r) || r.allocation_usd == null) return null
  return projectedMonthEnd(Number(r.project_total_usd), w.days_elapsed, w.days_in_month)
}
const hasAssignedRow = computed(() => (whereItWent.value?.rows ?? []).some((r) => r.assigned === true))
function rowBudgetUsd(r: WhereItWentRow): number | null | undefined {
  if (!('allocation_usd' in r)) return undefined
  return r.allocation_usd == null ? null : Number(r.allocation_usd)
}

// why(invariant): the allowance is the current month's, so the line shows only when the page shows that month.
const overThisMonth = computed(
  () => overAllowanceNothingToDo(props.usage.allowance_ask) && props.usage.hero_tiles?.window?.month === props.usage.allowance_ask?.month,
)

const taggedByActivity = computed(() =>
  (props.usage.mix.tagged_spend ?? []).filter((t) => t.activity && Number(t.cost_usd) > 0),
)
</script>

<template>
  <div class="space-y-3">
      <UiCard v-if="whereItWent" data-testid="where-it-went">
        <UiEyebrow>
          Where it went
          <InfoDot label="About the against-budget column">
            The against-budget column is the PROJECT's state, the same figure the PM and the
            reports project axis see, never your share of it.
            <template v-if="hasAssignedRow">
              A project marked (assigned) is one you are not a member of: your usage counts towards
              it through an assignment, and this page shows your amount only.
            </template>
          </InfoDot>
        </UiEyebrow>
        <p v-if="aiOn" class="text-[11px] text-carbon-3 mt-0.5 mb-3" data-testid="where-by-tool-caption">Your spend by project, split by tool · this window</p>
        <p v-else class="text-[11px] text-carbon-3 mt-0.5 mb-3">Your spend by budget destination · this window</p>
        <p v-if="whereItWent.totals_freshness" class="-mt-2 mb-3" data-testid="where-totals-freshness">
          <AssignedFreshnessNote :freshness="whereItWent.totals_freshness" what="project-total" />
        </p>
        <div class="hidden sm:flex items-center gap-3 text-[10px] font-bold uppercase tracking-wide text-carbon-3 mb-1.5">
          <span class="flex-none w-[220px]">Project</span>
          <span class="flex-1" data-testid="where-bar-label">{{ totalFloor(usage).floor ? 'your spend' : 'share of your spend' }}</span>
          <span class="flex-none w-[90px] text-right">this window</span>
          <span class="flex-none w-[170px] text-right">against budget</span>
        </div>
        <div class="space-y-1.5">
          <div
            v-for="r in whereItWent.rows"
            :key="r.project_id"
            class="flex flex-wrap items-center gap-x-3 gap-y-1"
            :data-testid="`where-row-${r.code}`"
          >
            <span class="flex-none w-full sm:w-[220px] text-[13px] font-semibold text-carbon truncate">
              <NuxtLink
                v-if="r.is_member"
                :to="`/projects/${r.code}`"
                class="hover:text-brand-harmony hover:underline underline-offset-2"
                :data-testid="`where-link-${r.code}`"
              >{{ r.display_name }}</NuxtLink>
              <template v-else>{{ r.display_name }}</template>
              <span v-if="r.assigned" class="font-normal text-carbon-3" :data-testid="`where-assigned-${r.code}`"> (assigned)</span>
            </span>
            <span class="flex-1 min-w-12 sm:min-w-0 h-[10px] rounded bg-calm-2/50 overflow-hidden">
              <span
                v-if="splitFor(r.project_id).length"
                class="flex h-full rounded overflow-hidden"
                :style="{ width: `${(Number(r.mine_usd) / whereMax) * 100}%` }"
              >
                <span
                  v-for="t in splitFor(r.project_id)"
                  :key="t.tool"
                  class="block h-full"
                  :style="{ width: `${(Number(t.usd) / Math.max(0.01, Number(r.mine_usd))) * 100}%`, background: AI_COLOUR[t.tool] }"
                />
              </span>
              <span
                v-else
                class="block h-full bg-brand-harmony rounded"
                :style="{ width: `${(Number(r.mine_usd) / whereMax) * 100}%` }"
              />
            </span>
            <span class="flex-none w-[90px] text-right text-[13px] font-bold text-carbon" style="font-variant-numeric: tabular-nums" :data-testid="`where-amount-${r.code}`">
              {{ amountText(r.mine_usd, r.mine_at_least_usd, r.project_id) }}
            </span>
            <span class="flex-none w-[170px] text-right">
              <TotalsFreshnessChip v-if="!r.assigned" :freshness="r.totals_freshness" class="justify-end mb-0.5" />
              <BudgetStateCell
                v-if="!r.assigned"
                :usd="Number(r.project_total_usd)"
                :budget-usd="rowBudgetUsd(r)"
                :projected-usd="rowLowerBound(r) ? null : rowProjection(r)"
                :month-end="monthEndLabel"
                :lower-bound="rowLowerBound(r)"
              />
            </span>
            <ul v-if="splitFor(r.project_id).length" class="w-full flex flex-wrap gap-x-3 text-[11.5px] text-carbon-2" data-testid="where-tools">
              <li v-for="t in splitFor(r.project_id)" :key="t.tool" class="inline-flex items-center gap-1">
                <span class="inline-block w-2 h-2 rounded-full" :style="{ background: AI_COLOUR[t.tool] }" aria-hidden="true" />
                {{ AI_TOOL_LABEL[t.tool] }} {{ toolAmountText(t) }}
              </li>
            </ul>
          </div>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="where-row-untagged">
            <span class="flex-none w-full sm:w-[220px] text-[13px] font-semibold text-carbon">
              {{ aiOn ? 'Not on a project' : 'No project' }}
              <button
                v-if="noProjectWorklistUsd > 0 && !noTagging"
                type="button"
                class="ml-1.5 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-rag-amber/10 text-rag-amber hover:underline"
                data-testid="where-untagged-worklist-pill"
                @click="emit('undecided')"
              >{{ floorAmount(noProjectWorklistUsd, noProjectFloor) }} → worklist</button>
            </span>
            <span class="flex-1 min-w-12 sm:min-w-0 h-[10px] rounded bg-calm-2/50 overflow-hidden">
              <span
                v-if="noProjectSegments.length"
                class="flex h-full rounded overflow-hidden"
                :style="{ width: `${(Number(whereItWent.untagged_usd) / whereMax) * 100}%` }"
              >
                <span
                  v-for="s in noProjectSegments"
                  :key="s.key"
                  :class="s.colour"
                  :style="{ width: `${s.pct}%` }"
                  :title="`${floorAmount(s.usd, noProjectFloor)} ${s.label}`"
                  :data-testid="`where-untagged-seg-${s.key}`"
                />
              </span>
              <span
                v-else
                class="block h-full bg-calm rounded"
                :style="{ width: `${(Number(whereItWent.untagged_usd) / whereMax) * 100}%` }"
              />
            </span>
            <span class="flex-none w-[90px] text-right text-[13px] font-bold text-carbon" style="font-variant-numeric: tabular-nums" data-testid="where-amount-untagged">
              {{ amountText(whereItWent.untagged_usd, whereItWent.untagged_at_least_usd, null) }}
            </span>
            <span class="flex-none w-[170px] text-right">
              <BudgetStateCell :usd="Number(whereItWent.untagged_usd)" />
            </span>
            <ul v-if="splitFor(null).length" class="w-full flex flex-wrap gap-x-3 text-[11.5px] text-carbon-2" data-testid="where-tools">
              <li v-for="t in splitFor(null)" :key="t.tool" class="inline-flex items-center gap-1">
                <span class="inline-block w-2 h-2 rounded-full" :style="{ background: AI_COLOUR[t.tool] }" aria-hidden="true" />
                {{ AI_TOOL_LABEL[t.tool] }} {{ toolAmountText(t) }}
              </li>
            </ul>
          </div>
          <p v-if="overThisMonth" class="text-[12px] text-carbon-2" data-testid="over-allowance-quiet">
            {{ OVER_ALLOWANCE_NOTHING_TO_DO }}
          </p>
        </div>
      </UiCard>

      <UiCard v-if="taggedByActivity.length" data-testid="activity-chips">
        <UiEyebrow>By activity · tagged spend</UiEyebrow>
        <p class="text-[11px] text-carbon-3 mt-0.5">Click a tag to see how it broke down: models, token lanes, and the sessions behind it.</p>
        <div class="flex flex-wrap gap-2 mt-3">
          <button
            v-for="a in taggedByActivity"
            :key="a.activity"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-calm-2 text-xs text-carbon-2 hover:border-brand-harmony hover:text-brand-harmony transition-colors capitalize"
            :data-testid="`activity-chip-${a.activity}`"
            @click="emit('activity', a.activity)"
          >
            {{ a.activity }}
            <span class="font-semibold text-carbon" style="font-variant-numeric: tabular-nums">{{ floorAmount(a.cost_usd, taggedFloor) }}</span>
          </button>
        </div>
      </UiCard>
  </div>
</template>
