<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import { codexUsdText, lowerBoundPctText } from '../../ai-budget/view-state'
import { costCentreBudgetState, type CostCentreBudgetState } from '#shared/reports/types'
import type {
  CostCentreCard as PnlCostCentreCard,
  CostCentreProject,
} from '#shared/schemas/cost-centres'
import {
  projectDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
} from '../drill-contract'
import { BU_LABEL, BU_LABEL_PLURAL, notBrokenDownNote } from '#shared/reports/vocabulary'
import { assignedPartNote } from '#shared/reports/unit-people'

const props = withDefaults(
  defineProps<{
    cards: PnlCostCentreCard[]
    windowLabel: string
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
  }>(),
  { drillGrants: () => NO_DRILL_GRANTS, drillWindow: () => ({}) },
)

function targetFor(ccId: string, row: { project: { code: string } }): RouteLocationRaw | null {
  const t = projectDrillTarget(props.drillGrants, row.project.code, {
    ...props.drillWindow,
    src: `cc:${ccId}`,
  })
  return t?.kind === 'link' ? t.to : null
}

type BudgetState = CostCentreBudgetState

const STATUS_LABEL: Record<BudgetState, string> = {
  over: 'Over budget',
  warn: 'Near budget',
  ok: 'On track',
  'not-started': 'Not started',
  none: 'No budget set',
}
// why(invariant): a total that leaves out usage with no price can show it is near or over its budget, never that it is on track.
const boundedState = (state: BudgetState, lowerBound: boolean): BudgetState => (lowerBound && (state === 'ok' || state === 'not-started') ? 'none' : state)
const BAR_CLASS: Record<BudgetState, string> = {
  over: 'bg-rag-red',
  warn: 'bg-rag-amber',
  ok: 'bg-rag-green',
  'not-started': '',
  none: '',
}
const DOT_CLASS: Record<BudgetState, string> = {
  over: 'bg-rag-red',
  warn: 'bg-rag-amber',
  ok: 'bg-rag-green',
  'not-started': 'bg-carbon-3/50',
  none: 'bg-carbon-3/50',
}
const TEXT_CLASS: Record<BudgetState, string> = {
  over: 'text-rag-red',
  warn: 'text-rag-amber',
  ok: 'text-rag-green',
  'not-started': 'text-carbon-3',
  none: 'text-carbon-3',
}
const ACCENT_CLASS: Record<BudgetState, string> = {
  over: 'border-l-rag-red',
  warn: 'border-l-rag-amber',
  ok: 'border-l-transparent',
  'not-started': 'border-l-transparent',
  none: 'border-l-transparent',
}

interface ProjectVm {
  project: CostCentreProject
  burnUsd: number
  allocationUsd: number
  burnLabel: string
  state: BudgetState
  statusLabel: string
  hasAlloc: boolean
  fillPct: number
  utilLabel: string
  runRate: string | null
  velocityFlagged: boolean
  exhaustion: string | null
  managers: string
  endState: string | null
  assigned: { usd: number; people: string; otherUnits: string | null } | null
}

interface CentreVm {
  card: PnlCostCentreCard
  burnUsd: number
  allocationUsd: number
  burnLabel: string
  utilLabel: string
  state: BudgetState
  hasAlloc: boolean
  fillPct: number
  projects: ProjectVm[]
  residualTerms: { label: string; usd: number; sign: '+' | '−' }[]
  ccBurnUsd: number
  memberUntaggedUsd: number
  omitted: { count: number; usd: number; dormant: number }
  omittedNote: string | null
}

function endStateOf(p: CostCentreProject): string | null {
  if (p.ended) return 'ended'
  if (p.end_date) return `ends ${p.end_date.slice(0, 10)}`
  return null
}

function assignedOf(p: CostCentreProject): ProjectVm['assigned'] {
  const usd = Number(p.assigned_usd)
  const note = assignedPartNote({
    assignedPeople: p.assigned_people,
    assignedOtherUnitPeople: p.assigned_other_unit_people,
  })
  return usd > 0 && note ? { usd, ...note } : null
}

function omittedOf(card: PnlCostCentreCard): { count: number; usd: number; dormant: number } {
  return {
    count: card.omitted_projects.count,
    usd: Number(card.omitted_projects.cost_usd),
    dormant: card.omitted_projects.dormant_count,
  }
}

function omittedNoteOf(o: { count: number; usd: number; dormant: number }): string | null {
  if (o.count === 0) return null
  const ranked = o.count - o.dormant
  const dormantPhrase = `${o.dormant} ended project${o.dormant === 1 ? '' : 's'} with no spend in this window`
  if (ranked <= 0) return `Not listed: ${dormantPhrase} (nothing to add to the total above).`
  const rankedPhrase = `${ranked} lower-ranked project${ranked === 1 ? '' : 's'} totalling ${fmtUsd(o.usd)}`
  return o.dormant > 0
    ? `Not listed: ${rankedPhrase}, and ${dormantPhrase}. Both are counted in the total above.`
    : `Not listed: ${rankedPhrase} — counted in the total above.`
}

const centres = computed<CentreVm[]>(() =>
  props.cards.map((card) => {
    const burnUsd = Number(card.mtd_cost_usd)
    const allocationUsd = Number(card.allocation_usd)
    const lowerBound = card.lower_bound === true
    const state = boundedState(costCentreBudgetState(card.utilisation), lowerBound)
    const hasAlloc = allocationUsd > 0 && card.utilisation != null
    const r = card.reconciliation
    const residualTerms = (
      [
        {
          label: 'chat and agent usage that cannot be put on a project',
          usd: Number(r.ingest_only_usd) - Number(r.not_broken_down_usd ?? 0),
          sign: '+',
        },
        {
          label: `not broken down yet (${notBrokenDownNote(Number(r.not_broken_down_people ?? 0)).toLowerCase()})`,
          usd: Number(r.not_broken_down_usd ?? 0),
          sign: '+',
        },
        { label: 'homed here, no project claim', usd: Number(r.untagged_usd), sign: '+' },
        { label: `on another ${BU_LABEL}'s projects`, usd: Number(r.foreign_project_usd), sign: '+' },
        { label: `on this ${BU_LABEL}'s projects, homed elsewhere`, usd: Number(r.off_centre_usd), sign: '−' },
      ] as { label: string; usd: number; sign: '+' | '−' }[]
    ).filter((t) => t.usd !== 0)

    return {
      card,
      burnUsd,
      allocationUsd,
      burnLabel: codexUsdText(burnUsd, lowerBound),
      utilLabel: !hasAlloc ? '' : lowerBound ? lowerBoundPctText(burnUsd, allocationUsd) : fmtPct(card.utilisation),
      state,
      hasAlloc,
      fillPct: hasAlloc ? Math.min((card.utilisation ?? 0) * 100, 100) : 0,
      ccBurnUsd: Number(r.burn_usd),
      memberUntaggedUsd: Number(r.member_untagged_usd),
      residualTerms,
      omitted: omittedOf(card),
      omittedNote: omittedNoteOf(omittedOf(card)),
      projects: card.projects
        .map((project) => {
          const pBurn = Number(project.mtd_cost_usd)
          const pAlloc = Number(project.allocation_usd)
          const pLowerBound = project.lower_bound === true
          const pState = boundedState(costCentreBudgetState(project.utilisation), pLowerBound)
          const pHasAlloc = pAlloc > 0 && project.utilisation != null
          const velocity = project.velocity
          const delta = velocity?.delta_pct ?? null
          return {
            project,
            burnUsd: pBurn,
            allocationUsd: pAlloc,
            state: pState,
            burnLabel: codexUsdText(pBurn, pLowerBound),
            statusLabel: pLowerBound && pHasAlloc && pState === 'none' ? 'Incomplete' : STATUS_LABEL[pState],
            hasAlloc: pHasAlloc,
            fillPct: pHasAlloc ? Math.min((project.utilisation ?? 0) * 100, 100) : 0,
            utilLabel: !pHasAlloc ? '' : pLowerBound ? lowerBoundPctText(pBurn, pAlloc) : fmtPct(project.utilisation),
            runRate:
              velocity && (Number(velocity.current_week_usd) > 0 || delta != null || velocity.current_unpriced)
                ? codexUsdText(Number(velocity.current_week_usd), velocity.current_unpriced === true)
                : null,
            velocityFlagged: velocity?.is_flagged ?? false,
            exhaustion: project.projected_exhaustion_date,
            managers: project.managers.join(', '),
            endState: endStateOf(project),
            assigned: assignedOf(project),
          }
        })
        .sort((a, b) => b.burnUsd - a.burnUsd),
    }
  }),
)
</script>

<template>
  <section class="space-y-6" data-testid="cc-project-table">
    <section
      v-for="cc in centres"
      :key="cc.card.id"
      class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] overflow-hidden"
      :data-testid="`cc-projects-${cc.card.code}`"
    >
      <header class="px-4 sm:px-5 py-4 border-b border-calm-1 flex items-start justify-between gap-5 flex-wrap">
        <div class="min-w-0">
          <h3 class="text-sm font-semibold text-carbon-1">
            {{ cc.card.display_name }}
            <span class="text-[11px] font-normal uppercase tracking-[0.6px] text-carbon-3 ml-1">
              {{ cc.card.region_code.toUpperCase() }}
            </span>
          </h3>
          <p class="text-[11px] text-carbon-3 mt-0.5">
            {{ cc.card.project_count }} project{{ cc.card.project_count === 1 ? '' : 's' }} ·
            {{ cc.card.member_count }} member{{ cc.card.member_count === 1 ? '' : 's' }}<template
              v-if="cc.card.cross_cou_member_count > 0"
            >
              ({{ cc.card.cross_cou_member_count }} from other {{ BU_LABEL_PLURAL }})</template>
            · {{ windowLabel }}
          </p>
        </div>
        <div class="min-w-[15rem] flex-1 max-w-sm">
          <div class="flex items-baseline justify-between gap-2 mb-1">
            <span
              class="text-[18px] font-bold tabular-nums text-carbon leading-none"
              :data-testid="`cc-projects-rollup-${cc.card.code}`"
            >{{ cc.burnLabel }}</span>
            <span
              v-if="cc.hasAlloc"
              class="text-[11px] font-semibold tabular-nums"
              :class="TEXT_CLASS[cc.state]"
            >{{ cc.utilLabel }}</span>
          </div>
          <div v-if="cc.hasAlloc" class="h-2 rounded-full bg-calm-1 overflow-hidden" role="presentation">
            <div class="h-full rounded-full" :class="BAR_CLASS[cc.state]" :style="{ width: `${cc.fillPct}%` }" />
          </div>
          <div v-else class="h-2 rounded-full border border-dashed border-calm" />
          <div class="mt-1 text-[11px] text-carbon-3">
            <template v-if="cc.card.dollars_incomplete">No budget status: Microsoft 365 Copilot {{ cc.card.dollars_incomplete }}</template>
            <template v-else-if="cc.hasAlloc">of {{ fmtUsd(cc.allocationUsd) }} allocated across its projects</template>
            <template v-else>No project budgets set in this {{ BU_LABEL }} yet</template>
          </div>
        </div>
      </header>

      <ul v-if="cc.projects.length" class="divide-y divide-calm-1">
        <li v-for="row in cc.projects" :key="row.project.id">
          <component
            :is="targetFor(cc.card.id, row) ? 'NuxtLink' : 'div'"
            v-bind="targetFor(cc.card.id, row) ? { to: targetFor(cc.card.id, row) } : {}"
            class="group border-l-2 px-4 sm:px-5 py-3.5 flex flex-col gap-3 transition-colors hover:bg-brand-harmony-sheer/60 focus-visible:-outline-offset-2 focus-visible:bg-brand-harmony-sheer md:grid md:items-center md:gap-x-5 md:gap-y-0 md:grid-cols-[minmax(9rem,1.4fr)_6.5rem_minmax(9.5rem,1.8fr)_minmax(8.5rem,auto)_0.6rem]"
            :class="ACCENT_CLASS[row.state]"
            :data-testid="`cc-project-${row.project.code}`"
            :data-state="row.state"
          >
            <div class="min-w-0">
              <div class="text-[14px] font-semibold text-carbon truncate group-hover:text-brand-harmony transition-colors">
                {{ row.project.display_name }}
              </div>
              <div class="text-[11px] text-carbon-3 truncate">
                {{ row.project.code }} · {{ row.project.type }}
                <template v-if="row.endState"> · {{ row.endState }}</template>
              </div>
              <div
                v-if="row.managers"
                class="text-[11px] text-carbon-2 truncate"
                :data-testid="`cc-project-pm-${row.project.code}`"
              >PM: {{ row.managers }}</div>
              <div v-else class="text-[11px] text-carbon-3 italic truncate">no project manager assigned</div>
            </div>

            <div class="md:text-right">
              <div class="md:hidden text-[10px] font-bold uppercase tracking-[1px] text-carbon-3 mb-0.5">Burn</div>
              <div class="text-[16px] font-bold tabular-nums text-carbon leading-none">
                {{ row.burnLabel }}
              </div>
              <div
                v-if="row.assigned"
                class="mt-1 text-[11px] text-carbon-3"
                :data-testid="`cc-project-assigned-${row.project.code}`"
              >
                <span
                  class="mr-1 inline-block h-[8px] w-[8px] rounded-[2px]"
                  style="background: var(--brand-vision)"
                  aria-hidden="true"
                />{{ fmtUsd(row.assigned.usd) }} assigned by a manager, {{ row.assigned.people
                }}<template v-if="row.assigned.otherUnits">; {{ row.assigned.otherUnits }}</template>
              </div>
            </div>

            <div class="min-w-0">
              <div class="flex items-center justify-between gap-2 mb-1">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold" :class="TEXT_CLASS[row.state]">
                  <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="DOT_CLASS[row.state]" aria-hidden="true" />
                  {{ row.statusLabel }}
                </span>
                <span v-if="row.hasAlloc" class="text-[11px] font-semibold tabular-nums" :class="TEXT_CLASS[row.state]">
                  {{ row.utilLabel }}
                </span>
              </div>
              <div v-if="row.hasAlloc" class="h-2 rounded-full bg-calm-1 overflow-hidden" role="presentation">
                <div class="h-full rounded-full" :class="BAR_CLASS[row.state]" :style="{ width: `${row.fillPct}%` }" />
              </div>
              <div v-else class="h-2 rounded-full border border-dashed border-calm" />
              <div class="mt-1 text-[11px] text-carbon-3 truncate">
                <template v-if="row.project.dollars_incomplete">No budget status: Microsoft 365 Copilot {{ row.project.dollars_incomplete }}</template>
                <template v-else-if="row.hasAlloc">of {{ fmtUsd(row.allocationUsd) }} allocated</template>
                <template v-else>Set an allocation to track burn against budget</template>
              </div>
            </div>

            <div class="md:text-right space-y-1">
              <div v-if="row.runRate" class="tabular-nums">
                <span class="md:hidden text-[10px] font-bold uppercase tracking-[1px] text-carbon-3 mr-1">Run-rate</span>
                <span class="text-[13px] text-carbon-2">last 7 days </span>
                <span class="text-[13px] font-semibold text-carbon">{{ row.runRate }}</span>
                <span
                  v-if="row.velocityFlagged"
                  class="ml-1 text-[11px] font-semibold text-rag-amber"
                  :data-testid="`cc-project-velocity-${row.project.code}`"
                >↑</span>
              </div>
              <div
                v-if="row.exhaustion"
                class="inline-flex items-center gap-1 text-[11px] font-semibold text-rag-amber"
                :data-testid="`cc-project-exhaustion-${row.project.code}`"
              >
                <span aria-hidden="true">⚠</span> budget runs out ~{{ row.exhaustion }}
              </div>
            </div>

            <span class="hidden md:flex items-center justify-center text-carbon-3 group-hover:text-brand-harmony transition-colors" aria-hidden="true">
              ›
            </span>
          </component>
        </li>
      </ul>
      <p
        v-else-if="cc.omitted.count > 0"
        class="px-4 sm:px-5 py-4 text-[12px] text-carbon-3"
        :data-testid="`cc-projects-none-active-${cc.card.code}`"
      >
        {{ cc.omittedNote }}
      </p>
      <p
        v-else
        class="px-4 sm:px-5 py-4 text-[12px] text-carbon-3"
        :data-testid="`cc-projects-empty-${cc.card.code}`"
      >
        No projects have this {{ BU_LABEL }} as their lead yet — until one does, its spend has no budget to sit against.
      </p>

      <p
        v-if="cc.projects.length && cc.omittedNote"
        class="px-4 sm:px-5 py-2.5 text-[11px] text-carbon-3 italic border-t border-calm-1"
        :data-testid="`cc-projects-omitted-${cc.card.code}`"
      >
        {{ cc.omittedNote }}
      </p>

      <footer
        class="px-4 sm:px-5 py-3 border-t border-calm-1 bg-calm-1/25 text-[11px] text-carbon-3 space-y-0.5"
        :data-testid="`cc-projects-reconciliation-${cc.card.code}`"
      >
        <div>
          Projects {{ fmtUsd(cc.burnUsd) }}<template v-for="t in cc.residualTerms" :key="t.label">
            {{ ' ' }}{{ t.sign }} {{ fmtUsd(t.usd) }} <span class="italic">{{ t.label }}</span>
          </template>
          = {{ fmtUsd(cc.ccBurnUsd) }} {{ BU_LABEL }} burn.
        </div>
        <div v-if="cc.memberUntaggedUsd !== 0">
          {{ fmtUsd(cc.memberUntaggedUsd) }} spent by this {{ BU_LABEL }}'s people has no project and no cost
          home — never added to the burn.
        </div>
      </footer>
    </section>
  </section>
</template>
