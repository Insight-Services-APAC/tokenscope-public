<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import InfoDot from '../../components/ui/InfoDot.vue'
import ProjectRequestsPanel from '../../components/projects/ProjectRequestsPanel.vue'
import KitCard from '../../components/kit/KitCard.vue'
import KitSwitch from '../../components/kit/KitSwitch.vue'
import ProjectCardTile from '../../components/projects/list/ProjectCardTile.vue'
import ProjectRowLine from '../../components/projects/list/ProjectRowLine.vue'
import ProjectsEnded from '../../components/projects/list/ProjectsEnded.vue'
import ProjectsOverview from '../../components/projects/list/ProjectsOverview.vue'
import ProjectsWaiting from '../../components/projects/list/ProjectsWaiting.vue'
import { byStanding, projectRow, type ProjectClock, type ProjectRow, type StandKey } from '../../components/projects/list/model'
import { PROJECT_VIEW_OPTIONS, useProjectView, type ProjectViewChoice } from '../../composables/useProjectView'
import { utcDayOfMonth, utcDaysInMonth } from '#shared/reports/clock'
import type { ProjectCard } from '#shared/schemas/usage'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import AssignedFreshnessNote from '../../components/projects/AssignedFreshnessNote.vue'
import { monthLongWords } from '#shared/format/month-words'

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
const monthKey = computed(() => lastMonthPeriod.value?.month ?? todayUtc.value?.slice(0, 7) ?? null)
const monthWord = computed(() => (monthKey.value ? monthLongWords(monthKey.value, true) : ''))
const monthName = computed(() => (monthKey.value ? monthLongWords(monthKey.value) : ''))

const clock = computed<ProjectClock>(() => ({
  today: todayUtc.value,
  settled: settledUtc.value,
  daysInMonth: daysInMonth.value,
  lastMonth: lastMonthPeriod.value,
}))
const isFolded = (p: ProjectCard) => p.ended_before_period ?? p.ended
const live = computed(() => (data.value?.projects ?? []).filter((p) => !isFolded(p)).map((p) => projectRow(p, clock.value)).sort(byStanding))
const ended = computed(() => (data.value?.projects ?? []).filter(isFolded))
// why(invariant): an ended project that used something in the month is money of that month, so the total counts it.
const counted = computed(() => [...live.value, ...ended.value.filter((p) => Number(p.mtd_cost_usd) > 0).map((p) => projectRow(p, clock.value))])

const filter = ref<StandKey | null>(null)
watch(isLastMonth, () => {
  filter.value = null
})
const shown = computed(() => (filter.value ? live.value.filter((r) => r.standing.state === filter.value) : live.value))
// why(invariant): the two groups exist only for someone who has both.
const groups = computed<{ key: string; title: string | null; rows: ProjectRow[] }[]>(() => {
  const managed = shown.value.filter((r) => r.card.role === 'manager')
  const worked = shown.value.filter((r) => r.card.role !== 'manager')
  const both = live.value.some((r) => r.card.role === 'manager') && live.value.some((r) => r.card.role !== 'manager')
  if (!both) return [{ key: 'all', title: null, rows: shown.value }]
  return [
    { key: 'manage', title: 'I manage', rows: managed },
    { key: 'work', title: 'I work on', rows: worked },
  ].filter((g) => g.rows.length)
})
const view = useProjectView('projects', () => live.value.length)
const rowScale = computed(() => Math.max(0, ...shown.value.map((r) => Math.max(r.used, r.forecast ?? 0, r.budget ?? 0))) * 1.02)
const columns = computed(() => Math.min(3, Math.max(1, ...groups.value.map((g) => (g.rows.length === 4 ? 2 : g.rows.length)))))

const untaggedUsd = computed(() => (isLastMonth.value ? 0 : Number(data.value?.untagged_usd ?? 0)))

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
  <div v-if="session" class="px-[max(3vw,16px,calc((100vw_-_1760px)/2))] py-6 pb-20" data-testid="my-projects">
    <header class="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
      <h1 class="m-0 text-[26px] font-bold tracking-tight text-carbon">My projects</h1>
      <p class="m-0 text-[14px] text-carbon-2" data-testid="projects-lane-pill">
        {{ monthWord }}<template v-if="!isLastMonth && dayOfMonth">, day {{ dayOfMonth }} of {{ daysInMonth }}</template>. Everyone's use, not only mine.
      </p>
      <InfoDot label="About these figures">
        Indicative attributed usage, the lens budgets read; each project's own page has a Chargeback lens.
        <template v-if="isLastMonth">Each figure is the month's attributed usage, against the budget in force at its end.</template>
        <template v-else>Each project's total and line take finished days from the daily rollup and today live, so they are as current
        as the line above them says; my own part is live. Rising fast comes from the rollup too<template v-if="aggregateAge">,
        last refreshed {{ aggregateAge }} ago for the least recently updated project</template>.<template v-if="neverRolledUp > 0">
          {{ neverRolledUp }} project<template v-if="neverRolledUp > 1">s have</template><template v-else> has</template>
          no rollup yet, so whether spend is rising there is unknown rather than quiet.</template></template>
        The list shows this month or last month. Membership is who is on a project now, so a project you
        have left is not listed for either month.
        <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
      </InfoDot>
      <div class="ml-auto flex flex-wrap items-center gap-2">
        <div class="inline-flex overflow-hidden rounded-lg border border-calm-2 bg-white text-[13px] font-semibold" data-testid="projects-period">
          <NuxtLink
            :to="{ query: { ...route.query, period: undefined } }"
            class="px-3 py-1.5"
            :class="!isLastMonth ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2 hover:bg-paper'"
            :aria-current="!isLastMonth ? 'true' : undefined"
            data-testid="projects-period-current"
          >This month</NuxtLink>
          <NuxtLink
            :to="{ query: { ...route.query, period: 'last' } }"
            class="border-l border-calm-2 px-3 py-1.5"
            :class="isLastMonth ? 'bg-brand-harmony-sheer text-brand-harmony' : 'text-carbon-2 hover:bg-paper'"
            :aria-current="isLastMonth ? 'true' : undefined"
            data-testid="projects-period-last"
          >Last month</NuxtLink>
        </div>
        <ProjectRequestsPanel part="button" />
      </div>
    </header>

    <div
      v-if="createdCode"
      class="mb-4 rounded-md border border-brand-harmony/40 bg-brand-harmony-sheer px-4 py-3 text-sm text-carbon-2"
      role="status"
      data-testid="projects-created-notice"
    >
      Project <span class="font-mono font-bold">{{ createdCode }}</span> was created. You are not a member,
      so it does not appear in this list: its project manager runs it from their My projects.
    </div>

    <p v-if="data?.totals_freshness && data.projects.length" class="mb-3" data-testid="projects-totals-freshness">
      <AssignedFreshnessNote :freshness="data.totals_freshness" what="project-total" />
    </p>

    <template v-if="data?.projects.length">
      <div class="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-3" data-testid="projects-band">
        <ProjectsOverview v-model:filter="filter" :rows="counted" :stands="live" :month="monthName" />
        <ProjectsWaiting :untagged-usd="untaggedUsd" />
      </div>

      <KitCard title="Each project">
        <template #actions>
          <div class="flex items-center gap-3">
            <button v-if="filter" type="button" class="text-[13px] font-semibold text-brand-harmony" data-testid="projects-filter-clear" @click="filter = null">
              Show all {{ live.length }}
            </button>
            <KitSwitch v-if="live.length" :model-value="view" :options="PROJECT_VIEW_OPTIONS" label="How projects are shown" data-testid="projects-view" @update:model-value="view = $event as ProjectViewChoice" />
          </div>
        </template>
        <div v-if="view !== 'details' && live.length" class="hidden grid-cols-[minmax(0,2fr)_minmax(0,3fr)_6rem_6rem_6rem_13rem_7.5rem] gap-x-4 border-b border-calm-2 pb-1 text-right text-xs text-carbon-3 lg:grid" aria-hidden="true" data-testid="projects-columns">
          <span class="text-left">Project</span><span /><span>Used</span><span>{{ isLastMonth ? '' : 'Month end' }}</span><span>Budget</span>
        </div>
        <section v-for="g in groups" :key="g.key" class="mt-1" :data-testid="`projects-group-${g.key}`">
          <h3 v-if="g.title" class="mb-2 mt-3 text-[14px] font-bold text-carbon">{{ g.title }} <span class="text-carbon-3">{{ g.rows.length }}</span></h3>
          <div
            v-if="view === 'details'"
            class="grid grid-cols-1 gap-4 md:grid-cols-2"
            :class="columns >= 3 ? 'xl:grid-cols-3' : ''"
          >
            <ProjectCardTile v-for="r in g.rows" :key="r.card.id" :row="r" :month="monthKey ?? ''" :days-in-month="lastMonthPeriod?.days_in_month ?? daysInMonth" />
          </div>
          <ul v-else class="divide-y divide-calm-2">
            <ProjectRowLine v-for="r in g.rows" :key="r.card.id" :row="r" :scale="rowScale" />
          </ul>
        </section>
        <p v-if="!live.length" class="py-2 text-sm text-carbon-3">No project of mine is running.</p>
        <ProjectsEnded :projects="ended" :period="isLastMonth ? 'last month' : 'this month'" />
      </KitCard>
      <ProjectRequestsPanel class="mt-4" part="list" />
    </template>
    <template v-else-if="error">
      <UiEmptyState headline="Couldn't load your projects" sub="Something went wrong fetching this page. Refresh to try again." data-testid="my-projects-error" />
    </template>
    <template v-else-if="!pending">
      <ProjectRequestsPanel class="mb-4" part="list" />
      <UiEmptyState headline="No project memberships" sub="You'll see every project you're assigned to here." />
      <AlertsAlertList menu="my-projects" hide-when-empty />
    </template>
    <ReportSkeleton v-else :kpis="0" :rows="8" />
  </div>
</template>
