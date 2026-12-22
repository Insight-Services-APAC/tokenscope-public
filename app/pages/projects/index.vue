<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { computed, ref } from 'vue'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import InfoDot from '../../components/ui/InfoDot.vue'
import MonthSpark from '../../components/charts/MonthSpark.vue'
import ProjectRequestsPanel from '../../components/projects/ProjectRequestsPanel.vue'
import {
  budgetPace,
  budgetPaceKind,
  budgetPaceLabel,
  projectedMonthEnd,
  PACE_MIN_DAYS,
  type BudgetPace,
} from '../../composables/useRagState'
import { utcDayOfMonth, utcDaysInMonth, utcMonthEnd } from '#shared/reports/clock'
import { fmtUtcDay } from '../../composables/useFormat'
import { denseDays } from '#shared/reports/day-axis'
import type { ProjectCard } from '#shared/schemas/usage'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import AssignedFreshnessNote from '../../components/projects/AssignedFreshnessNote.vue'
import { closeOnFillingDay } from '../../utils/spark-filling'
import TotalsFreshnessChip from '../../components/projects/TotalsFreshnessChip.vue'
import { codexUsdText, lowerBoundPctText } from '../../components/ai-budget/view-state'

const { session, ensure } = useSession()
await ensure()

const route = useRoute()
const createdCode = computed(() => {
  const c = route.query.created
  return typeof c === 'string' && c !== '' ? c : null
})

interface ProjectsSummary {
  projects: ProjectCard[]
  total: number
  period?: { kind: 'current' | 'last'; month: string; last_day: string; days_in_month: number }
  untagged_usd: string | null
  totals_freshness?: AssignedFreshness | null
  page_freshness: {
    aggregate_minutes_ago: number | null
    projects_never_rolled_up: number
    worst_minutes_ago: number | null
  }
}

const isLastMonth = computed(() => route.query.period === 'last')
const { data, pending, error } = await useFetch<ProjectsSummary>(
  '/api/v1/me/projects/summary',
  { lazy: true, query: computed(() => (isLastMonth.value ? { period: 'last' } : {})) },
)

const { clock: serverClock } = useServerClock()
const todayUtc = computed<string | null>(() => serverClock.value?.today ?? null)
const settledUtc = computed<string | null>(() => serverClock.value?.settledThrough ?? null)
const dayOfMonth = computed(() => (todayUtc.value ? utcDayOfMonth(todayUtc.value) : 0))
const daysInMonth = computed(() => (todayUtc.value ? utcDaysInMonth(todayUtc.value) : 0))
const lastMonthPeriod = computed(() => (isLastMonth.value ? data.value?.period ?? null : null))
const monthWord = computed(() => {
  const day = lastMonthPeriod.value ? `${lastMonthPeriod.value.month}-01` : todayUtc.value
  return day
    ? dateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
        new Date(Date.parse(`${day}T00:00:00Z`)),
      )
    : ''
})
const monthEndLabel = computed(() => (todayUtc.value ? fmtUtcDay(utcMonthEnd(todayUtc.value)) : ''))

// why(invariant): an agent total with a gap is a lower bound, so no pace, percentage or projection is stated from it (the member page words it the same way); the Microsoft note alone leaves them as they were.
const agentGap = (p: ProjectCard) => p.agent_incomplete === true
// why(invariant): a total that leaves out usage with no price is a floor: it can show a project over its budget, never under it, on a pace or not started, and no projection is made from it.
const lowerBound = (p: ProjectCard) => p.lower_bound === true
// why(invariant): agent days still filling count at the outlook's own estimate in pace and projection, as on the project's own page; the figure shown stays the actual spend, and last month has nothing filling.
const paceSpend = (p: ProjectCard) => Number(p.mtd_cost_usd) + (isLastMonth.value ? 0 : Number(p.filling_estimate_usd ?? 0))
function paceOf(p: ProjectCard): BudgetPace | 'incomplete' {
  if (agentGap(p) && Number(p.allocation_usd) > 0) return 'incomplete'
  if (lowerBound(p) && Number(p.allocation_usd) > 0) return Number(p.mtd_cost_usd) > Number(p.allocation_usd) ? 'over' : 'incomplete'
  return budgetPace(paceSpend(p), Number(p.allocation_usd), dayOfMonth.value, daysInMonth.value)
}
function spendLine(p: ProjectCard): string {
  const spend = Number(p.mtd_cost_usd)
  const alloc = Number(p.allocation_usd)
  if (!(alloc > 0)) return `${lowerBound(p) ? codexUsdText(spend, true) : fmtUsd(p.mtd_cost_usd)} · no budget set`
  if (agentGap(p)) return `${fmtUsd(p.mtd_cost_usd)} of ${fmtUsd(alloc)} · incomplete, so no budget status is shown`
  if (lowerBound(p)) return `${codexUsdText(spend, true)} of ${fmtUsd(alloc)} · ${lowerBoundPctText(spend, alloc)}${spend > 0 ? ' used' : ''}`
  const used = Math.round((spend / alloc) * 100)
  if (isLastMonth.value) return `${fmtUsd(p.mtd_cost_usd)} of ${fmtUsd(alloc)} · ${used}% used`
  const day = dayOfMonth.value
  const projected = projectedMonthEnd(paceSpend(p), day, daysInMonth.value)
  const paceLeg =
    day < PACE_MIN_DAYS
      ? ' · too early to project'
      : projected != null && day < daysInMonth.value
        ? ` · on pace for ~${fmtUsd(projected)} by ${monthEndLabel.value}`
        : ''
  return `${fmtUsd(p.mtd_cost_usd)} of ${fmtUsd(alloc)} · ${used}% used${paceLeg}`
}

const PACE_RANK: Record<BudgetPace | 'incomplete', number> = {
  'over': 0,
  'pace-over': 1,
  'warning': 2,
  'healthy': 3,
  'too-early': 4,
  'incomplete': 4,
  'not-started': 5,
  'no-budget': 6,
}
type FactPace = 'over' | 'within' | 'none' | 'incomplete'
function factOf(p: ProjectCard): FactPace {
  const alloc = Number(p.allocation_usd)
  if (!(alloc > 0)) return 'none'
  if (agentGap(p)) return 'incomplete'
  if (Number(p.mtd_cost_usd) > alloc) return 'over'
  return lowerBound(p) ? 'incomplete' : 'within'
}
const FACT_RANK: Record<FactPace, number> = { over: 0, within: 1, none: 2, incomplete: 2 }
const FACT_LABEL: Record<FactPace, string> = { over: 'Over', within: 'Within budget', none: 'No budget', incomplete: 'Incomplete' }
const FACT_KIND: Record<FactPace, 'rag-red' | 'rag-green' | 'neutral'> = { over: 'rag-red', within: 'rag-green', none: 'neutral', incomplete: 'neutral' }
const paceLabel = (v: BudgetPace | 'incomplete') => (v === 'incomplete' ? 'Incomplete' : budgetPaceLabel(v))
const paceKind = (v: BudgetPace | 'incomplete') => (v === 'incomplete' ? 'neutral' : budgetPaceKind(v))
const pillLabel = (p: ProjectCard) =>
  isLastMonth.value ? FACT_LABEL[factOf(p)] : paceLabel(paceOf(p))
const pillKind = (p: ProjectCard) =>
  isLastMonth.value ? FACT_KIND[factOf(p)] : paceKind(paceOf(p))

const isFolded = (p: ProjectCard) => p.ended_before_period ?? p.ended
const liveProjects = computed(() =>
  (data.value?.projects ?? [])
    .filter((p) => !isFolded(p))
    .sort((a, b) =>
      isLastMonth.value
        ? FACT_RANK[factOf(a)] - FACT_RANK[factOf(b)] || a.code.localeCompare(b.code, 'en')
        : PACE_RANK[paceOf(a)] - PACE_RANK[paceOf(b)] || a.code.localeCompare(b.code, 'en'),
    ),
)
const endedProjects = computed(() => (data.value?.projects ?? []).filter(isFolded))
const endedWithSpend = computed(() => endedProjects.value.filter((p) => Number(p.mtd_cost_usd) > 0))
const endedQuiet = computed(() =>
  endedProjects.value.filter((p) => !(Number(p.mtd_cost_usd) > 0)).sort((a, b) => a.code.localeCompare(b.code, 'en')),
)
const endedOpen = ref(false)
const periodWord = computed(() => (isLastMonth.value ? 'last month' : 'this month'))
const endedOn = (p: ProjectCard) => (p.end_date ? `ended ${fmtUtcDay(p.end_date, { year: true })}` : 'ended')
const endedContributes = computed(() => endedProjects.value.some((p) => Number(p.mine_mtd_usd) > 0))

const mineTotal = computed(() =>
  (data.value?.projects ?? []).reduce((a, p) => a + Number(p.mine_mtd_usd), 0),
)
const untaggedUsd = computed(() => (isLastMonth.value ? 0 : Number(data.value?.untagged_usd ?? 0)))

function sparkOf(p: ProjectCard): { data: number[]; partial: boolean } {
  const last = lastMonthPeriod.value
  if (last) {
    const byDay = new Map(p.spark.map((d) => [d.day, Number(d.cost_usd)]))
    return { data: denseDays(last.last_day, last.days_in_month).map((day) => byDay.get(day) ?? 0), partial: false }
  }
  const t = todayUtc.value
  const settled = settledUtc.value
  if (!t || !settled) return { data: [], partial: false }
  const byDay = new Map(p.spark.map((d) => [d.day, Number(d.cost_usd)]))
  const settledCount = utcDayOfMonth(t) - 1
  const data = (settledCount > 0 ? denseDays(settled, settledCount) : []).map(
    (day) => byDay.get(day) ?? 0,
  )
  const closed = closeOnFillingDay(data, `${t.slice(0, 7)}-01`, p.agent_still_filling ?? [], settled, byDay)
  if (closed) return closed
  const todayUsd = byDay.get(t)
  if (todayUsd === undefined) return { data, partial: false }
  return { data: [...data, todayUsd], partial: true }
}

function minePct(p: ProjectCard): number | null {
  const total = Number(p.mtd_cost_usd)
  if (!(total > 0)) return null
  return Math.min(100, Math.round((Number(p.mine_mtd_usd) / total) * 100))
}


function endState(p: ProjectCard): string | null {
  if (p.ended) return 'ended'
  if (p.end_date) return `ends ${fmtUtcDay(p.end_date, { year: true })}`
  return null
}
function velocityNote(p: ProjectCard): string | null {
  const d = p.velocity.delta_pct
  if (d == null) return null
  const pct = Math.round(d * 100)
  if (pct === 0) return 'last 7 settled days level with the 4-week average'
  return `last 7 settled days ${Math.abs(pct)}% ${pct > 0 ? 'above' : 'below'} the 4-week average`
}

const aggregateAge = computed(() => {
  const m = data.value?.page_freshness?.aggregate_minutes_ago
  if (m == null) return null
  if (m < 60) return `${Math.round(m)} min`
  if (m < 60 * 48) return `${Math.round(m / 60)} h`
  return `${Math.round(m / 1440)} d`
})
const neverRolledUp = computed(() => data.value?.page_freshness?.projects_never_rolled_up ?? 0)
</script>

<template>
  <div v-if="session" class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="my-projects">
    <UiPageHead
      eyebrow="My projects"
      title="My projects"
      sub="Every project you're on: the same view your whole team sees."
      :crumbs="['My projects']"
    />

    <div
      v-if="createdCode"
      class="mb-4 px-4 py-3 rounded-md bg-brand-harmony-sheer border border-brand-harmony/40 text-sm text-carbon-2"
      role="status"
      data-testid="projects-created-notice"
    >
      Project <span class="font-mono font-bold">{{ createdCode }}</span> was created. You are not a member,
      so it does not appear in this list: its project manager runs it from their My projects.
    </div>

    <AlertsAlertList menu="my-projects" hide-when-empty />

    <ProjectRequestsPanel />

    <div class="flex flex-wrap items-center gap-2 mb-3">
      <UiBadge kind="neutral" data-testid="projects-lane-pill">Attributed usage · {{ isLastMonth ? monthWord : 'month to date' }}</UiBadge>
      <InfoDot label="About these figures">
        Indicative attributed usage, the lens budgets read, so there is no lane toggle
        here; each project's own page has a Chargeback lens.
        <template v-if="isLastMonth">Each figure is the month's attributed usage, against the budget in force at its end.</template>
        <template v-else>Each project's month-to-date total and sparkline take finished days from
        the daily rollup and today live, so they are as current as the line above them says;
        your contribution is live. The velocity flag comes from the
        rollup too<template v-if="aggregateAge">, last refreshed {{ aggregateAge }} ago for the least
          recently updated project</template>.<template v-if="neverRolledUp > 0">
          {{ neverRolledUp }} project<template v-if="neverRolledUp > 1">s have</template><template v-else> has</template>
          no rollup yet, so the velocity flag there is unknown rather than quiet.</template></template>
        The list shows this month or last month. Membership is who is on a project now, so a project you
        have left is not listed for either month.
        <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
      </InfoDot>
      <div class="ml-auto inline-flex rounded-md border border-calm-2 overflow-hidden text-[12px] font-semibold" data-testid="projects-period">
        <NuxtLink
          :to="{ query: { ...route.query, period: undefined } }"
          class="px-3 py-1"
          :class="!isLastMonth ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2 hover:bg-calm/40'"
          :aria-current="!isLastMonth ? 'true' : undefined"
          data-testid="projects-period-current"
        >This month</NuxtLink>
        <NuxtLink
          :to="{ query: { ...route.query, period: 'last' } }"
          class="px-3 py-1 border-l border-calm-2"
          :class="isLastMonth ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2 hover:bg-calm/40'"
          :aria-current="isLastMonth ? 'true' : undefined"
          data-testid="projects-period-last"
        >Last month</NuxtLink>
      </div>
    </div>

    <section
      v-if="data?.projects?.length"
      class="flex items-baseline gap-3 flex-wrap border-b border-calm-2 pb-3 mb-5"
      data-testid="projects-band"
    >
      <span class="text-[17px] font-extrabold text-carbon">{{ monthWord }}</span>
      <span
        class="text-[22px] font-extrabold text-carbon tracking-[-0.02em]"
        style="font-variant-numeric: tabular-nums"
        data-testid="projects-band-total"
      >{{ fmtUsd(mineTotal) }}</span>
      <span class="text-[12.5px] text-carbon-2">
        your contribution<template v-if="endedContributes"> across live and ended</template> · {{ liveProjects.length }}
        project{{ liveProjects.length === 1 ? '' : 's' }}<template v-if="endedProjects.length"> · {{ endedProjects.length }} ended</template><template v-if="!isLastMonth"> · day {{ dayOfMonth }} of {{ daysInMonth }}</template>
      </span>
      <NuxtLink
        v-if="untaggedUsd > 0"
        to="/usage"
        class="ml-auto text-[11.5px] font-semibold text-brand-harmony hover:underline"
        data-testid="projects-untagged-pullthrough"
      >{{ fmtUsd(untaggedUsd) }} untagged → worklist</NuxtLink>
    </section>

    <p v-if="data?.totals_freshness && data.projects.length" class="-mt-2 mb-4" data-testid="projects-totals-freshness">
      <AssignedFreshnessNote :freshness="data.totals_freshness" what="project-total" />
    </p>

    <div v-if="liveProjects.length" class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
      <NuxtLink
        v-for="p in liveProjects"
        :key="p.id"
        :to="`/projects/${encodeURIComponent(p.code)}`"
        class="block group"
        :data-testid="`project-card-${p.code}`"
      >
        <UiCard class="h-full transition-shadow group-hover:shadow-lg">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="text-base font-bold text-carbon truncate group-hover:text-brand-harmony transition-colors">
                {{ p.display_name }}
              </div>
              <div class="text-[11px] text-carbon-3 mt-0.5">
                {{ p.code }} · {{ p.type }}<template v-if="p.wbs_code"> · WBS {{ p.wbs_code }}</template> ·
                {{ p.member_count }} member{{ p.member_count === 1 ? '' : 's' }}
              </div>
            </div>
            <div class="flex flex-col items-end gap-1 shrink-0">
              <UiBadge :kind="pillKind(p)" :data-testid="`pace-${p.code}`">
                {{ pillLabel(p) }}
              </UiBadge>
              <TotalsFreshnessChip :freshness="p.totals_freshness" show="chip" />
              <UiBadge v-if="!isLastMonth && p.velocity.is_flagged" kind="rag-amber" data-testid="velocity-flag">
                velocity ↑
              </UiBadge>
              <UiBadge v-if="endState(p)" :kind="p.ended ? 'neutral' : 'outline'">
                {{ endState(p) }}
              </UiBadge>
            </div>
          </div>

          <div class="mt-3">
            <MonthSpark v-bind="sparkOf(p)" :span="lastMonthPeriod?.days_in_month ?? daysInMonth" :height="34" />
          </div>

          <div class="mt-3">
            <ChartsUtilBar
              v-if="!agentGap(p) && !lowerBound(p)"
              :used="Number(p.mtd_cost_usd)"
              :total="Number(p.allocation_usd) > 0 ? Number(p.allocation_usd) : null"
            />
            <p
              class="text-[11px] text-carbon-2 mt-1.5"
              style="font-variant-numeric: tabular-nums"
              :data-testid="`spend-line-${p.code}`"
            >
              {{ spendLine(p) }}
            </p>
            <p v-if="p.totals_freshness" class="mt-0.5" :data-testid="`totals-freshness-${p.code}`">
              <TotalsFreshnessChip :freshness="p.totals_freshness" show="text" />
            </p>
            <p
              v-if="p.dollars_incomplete"
              class="text-[11px] font-semibold text-rag-amber mt-0.5"
              :data-testid="`incomplete-${p.code}`"
            >{{ p.dollars_incomplete }}</p>

            <p
              class="text-[11px] text-carbon-3 mt-1 flex items-center gap-2"
              style="font-variant-numeric: tabular-nums"
              :data-testid="`mine-${p.code}`"
            >
              yours {{ fmtUsd(p.mine_mtd_usd) }}<template v-if="minePct(p) != null"> · {{ minePct(p) }}%</template>
              <span
                v-if="minePct(p) != null"
                class="inline-block w-[52px] h-[8px] rounded bg-calm-2 overflow-hidden"
                aria-hidden="true"
              >
                <span
                  class="block h-full bg-brand-vision"
                  :style="{ width: `${Math.min(minePct(p)!, 100)}%` }"
                  :data-testid="`mine-share-bar-${p.code}`"
                />
              </span>
            </p>

            <p
              v-if="!isLastMonth && velocityNote(p)"
              class="text-[11px] text-carbon-3 mt-1"
              :class="p.velocity.is_flagged ? 'text-rag-amber font-semibold' : ''"
              :data-testid="`velocity-note-${p.code}`"
            >
              {{ velocityNote(p) }}
            </p>
            <p
              v-else-if="!isLastMonth"
              class="text-[11px] text-carbon-3 mt-1 italic"
              :data-testid="`velocity-baseline-${p.code}`"
            >
              velocity needs a baseline: unknown, not quiet
            </p>
          </div>
        </UiCard>
      </NuxtLink>
    </div>
    <UiEmptyState
      v-else-if="error"
      headline="Couldn't load your projects"
      sub="Something went wrong fetching this page. Refresh to try again."
      data-testid="my-projects-error"
    />
    <UiEmptyState
      v-else-if="!pending"
      headline="No project memberships"
      sub="You'll see a card here for every project you're assigned to."
    />
    <ReportSkeleton v-else :kpis="0" :rows="8" />

    <ul v-if="endedWithSpend.length" class="mt-5 divide-y divide-calm-2 border-y border-calm-2" data-testid="projects-ended-spend">
      <li v-for="p in endedWithSpend" :key="p.id">
        <NuxtLink
          :to="`/projects/${encodeURIComponent(p.code)}`"
          class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm hover:bg-calm/30"
          :data-testid="`project-ended-spend-${p.code}`"
        >
          <span class="font-semibold text-carbon">{{ p.display_name }}</span>
          <span class="text-[11px] text-carbon-3 font-mono">{{ p.code }}</span>
          <span class="text-carbon-2 text-[12.5px]">ended, {{ fmtUsd(p.mtd_cost_usd) }} {{ periodWord }}</span>
          <TotalsFreshnessChip :freshness="p.totals_freshness" />
          <span class="ml-auto text-[12px] font-semibold text-brand-harmony">Open</span>
        </NuxtLink>
      </li>
    </ul>

    <section v-if="endedQuiet.length" class="mt-5" data-testid="projects-ended-fold">
      <button
        type="button"
        class="text-sm font-semibold text-brand-harmony hover:underline underline-offset-2"
        :aria-expanded="endedOpen"
        data-testid="projects-ended-toggle"
        @click="endedOpen = !endedOpen"
      >{{ endedOpen ? '▾' : '▸' }} Ended projects ({{ endedQuiet.length }})</button>
      <ul v-if="endedOpen" class="mt-2 divide-y divide-calm-2 border-y border-calm-2">
        <li v-for="p in endedQuiet" :key="p.id">
          <NuxtLink
            :to="`/projects/${encodeURIComponent(p.code)}`"
            class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm hover:bg-calm/30"
            :data-testid="`project-ended-${p.code}`"
          >
            <span class="font-semibold text-carbon">{{ p.display_name }}</span>
            <span class="text-[11px] text-carbon-3 font-mono">{{ p.code }}</span>
            <span class="text-[12.5px] text-carbon-2">{{ endedOn(p) }}</span>
            <span class="ml-auto text-[12px] font-semibold text-brand-harmony">Open</span>
          </NuxtLink>
        </li>
      </ul>
    </section>
  </div>
</template>
