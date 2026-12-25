<script setup lang="ts">
import { computed, onMounted } from 'vue'
import type { HomeUsage } from '../components/home/types'
import HomeBudget from '../components/home/Budget.vue'
import HomeByTool from '../components/home/ByTool.vue'
import HomeConnect from '../components/home/Connect.vue'
import HomeFirstDay from '../components/home/FirstDay.vue'
import HomeMonthCompare from '../components/home/MonthCompare.vue'
import HomeNotes from '../components/home/Notes.vue'
import HomeProjects from '../components/home/Projects.vue'
import HomeSuggestions from '../components/home/Suggestions.vue'
import KitPage from '../components/kit/KitPage.vue'
import OverReported from '../components/usage/OverReported.vue'
import RecapNotice from '../components/usage/RecapNotice.vue'
import { useInboxUnread } from '../composables/useInboxUnread'
import { useStoppedTools } from '../composables/useStoppedTools'
import { useOverReported } from '../composables/useOverReported'
import { earlyFetchOption } from '../utils/early-fetch'
import { overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import { homeTotal } from '../components/home/home-total'
import { monthEnd, projectViews } from '../components/home/project-views'
import { pickSuggestions } from '../components/home/pick-suggestions'
import { useSortMyWork } from '../composables/useSortMyWork'
import { copilotMayBeMissing, needsYou, sourceState } from '#shared/usage/needs-you'
import { monthLongWords } from '#shared/format/month-words'
import { cubeTotal } from '#shared/usage/cube'
import type { MyMonthResponse } from '#shared/schemas/my-month'

const { session, ensure } = useSession()
await ensure()

const homeFetch = useFetch<HomeUsage>('/api/v1/me/home')
const monthFetch = useFetch<MyMonthResponse>('/api/v1/me/month', { key: 'me-month' })
const { data: usage, refresh: refreshUsage, error: usageError, status: usageStatus } = homeFetch
const { data: month, refresh: refreshMonth, error: monthError } = monthFetch

const inbox = useInboxUnread()
const tools = useStoppedTools()
const flags = useOverReported()
// why(invariant): "Nothing needs you" rests on these reads, so they are asked again together.
useRefreshOnVisible(() => Promise.all([refreshUsage(), refreshMonth(), inbox.refresh(), tools.refresh(), flags.refresh()]))
const { data: team } = useLazyFetch<{ hasReports: boolean } | null>('/api/v1/me/reporting-lines', {
  query: { axis: 'manager' },
  server: false,
  default: () => null,
  $fetch: earlyFetchOption,
})
await Promise.all([homeFetch, monthFetch])

const loaded = computed(() => (usageError.value ? null : (usage.value ?? null)))
const cube = computed(() => (monthError.value ? null : (month.value?.cube ?? null)))
const ask = computed(() => (loaded.value?.allowance_ask?.asked ? loaded.value.allowance_ask : null))
// why(invariant): a tool that stopped, or a check that failed, leaves usage that may not have arrived.
const toolsUnsure = computed(() => tools.stopped.value.length > 0 || tools.state.value === 'failed')
const total = computed(() => homeTotal(loaded.value, toolsUnsure.value))
const pace = computed(() => ({
  month: loaded.value?.headline.month ?? month.value?.month ?? '',
  daysElapsed: loaded.value?.headline.run_rate.days_elapsed ?? 0,
  daysInMonth: loaded.value?.headline.run_rate.days_in_month ?? 31,
}))
const budget = computed(() => Number(loaded.value?.headline.quota?.total_usd ?? 0) || null)
const monthName = computed(() => (month.value ? monthLongWords(month.value.month) : ''))
const projects = computed(() => (loaded.value?.projects && cube.value ? projectViews(loaded.value.projects, cube.value, pace.value, total.value.late) : null))
const forecast = computed(() => {
  if (!cube.value || month.value?.month !== pace.value.month) return null
  const all = cubeTotal(cube.value)
  return monthEnd(total.value.shown, all.series, total.value.short || all.at_least, pace.value)
})
const partialLast = computed(() => !!cube.value?.partial && cube.value.partial === cube.value.points.at(-1))

// why(invariant): someone whose provider reports usage is never told there is nothing, whether it is priced, unpriced or late.
const providerUsage = computed(() => total.value.usd > 0 || total.value.unpriced || !!loaded.value?.late_feeds?.length || !!loaded.value?.own_copilot_usage)
const neverEmitted = computed(() => loaded.value?.has_ever_emitted === false)
const firstDay = computed(() => neverEmitted.value && !providerUsage.value)

const devices = computed(() => tools.devices.value?.map((d) => ({ tool: d.tool, state: d.state, lastDay: d.last_emission?.slice(0, 10) ?? null })) ?? null)

const noKindUsd = computed(() => (cube.value ? cubeTotal(cube.value, { kind: null }).usd : 0))
const suggestions = computed(() => {
  const u = loaded.value
  return pickSuggestions({
    projects: projects.value ?? [],
    noProject: u && !ask.value ? { usd: Number(u.unallocated.untagged_cost_usd), sessions: u.unallocated.needs_tagging_count } : null,
    overAllowance: ask.value
      ? { openUsd: Number(ask.value.open_usd), allowanceUsd: Number(ask.value.allowance_usd), atLeast: u?.unallocated.at_least_usd !== undefined, steps: ask.value.steps }
      : null,
    stopped: tools.stopped.value,
    noKindUsd: noKindUsd.value,
    waiting: inbox.unread.value,
  })
})
const inboxSaid = computed(() => suggestions.value.some((s) => s.key === 'waiting'))
const needs = computed(() => {
  const home = sourceState(usageStatus.value, usageError.value != null)
  return needsYou({
    inbox: { state: inbox.state.value, unread: inbox.unread.value },
    ask: { state: home, asked: loaded.value?.allowance_ask?.asked ?? null, overNothingToDo: overAllowanceNothingToDo(loaded.value?.allowance_ask) },
    tools: { state: tools.state.value, stopped: tools.stopped.value.length },
    figures: { state: home, late: total.value.late, incomplete: total.value.unpriced || copilotMayBeMissing(loaded.value) },
    flags: { state: flags.state.value, open: flags.flags.value.length },
  }).phrase
})

const firstName = computed(() => (session.value?.displayName ?? '').split(/\s+/)[0] || 'there')

// why(invariant): alerts and mail already sent link to /#worklist; the list now lives on My usage.
const route = useRoute()
onMounted(() => {
  if (route.hash === '#worklist') void navigateTo('/usage#worklist', { replace: true })
})

async function onSaved() {
  await Promise.all([refreshUsage(), refreshMonth()])
}
useSortMyWork().onSorted(() => void onSaved())
</script>

<template>
  <KitPage class="space-y-4 py-5 pb-12 tabular-nums">
    <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <h1 class="text-2xl font-extrabold tracking-tight text-carbon">Hello {{ firstName }}.</h1>
      <HomeConnect v-if="!firstDay" :devices="devices" />
    </header>

    <UiFetchErrorBanner :error="usageError" label="my usage summary" @retry="refreshUsage" />
    <UiFetchErrorBanner :error="monthError" label="my month" @retry="refreshMonth" />
    <UiAttributionStallBanner :stall="loaded?.attribution_stall" />

    <HomeFirstDay v-if="firstDay" :devices="devices" />
    <template v-else>
      <div v-if="loaded" class="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <HomeBudget class="xl:col-span-4" :usage="loaded" :total="total" :month="monthName" :forecast="forecast" />
        <HomeMonthCompare v-if="month && cube && (cube.cells.length || month.previous)" class="xl:col-span-8" :data="month" :budget="budget" :days-in-month="pace.daysInMonth" :forecast="forecast" :at-least="total.atLeast" :short="total.short" />
      </div>
      <HomeSuggestions v-if="loaded" :suggestions="suggestions" :needs="needs" />
    </template>

    <OverReported @changed="onSaved" />
    <RecapNotice :first-name="firstName" />

    <template v-if="!firstDay && cube && month">
      <HomeProjects v-if="projects" :projects="projects" :cube="cube" :month="month.month" :pace="pace" :partial="partialLast" />
      <HomeByTool v-if="cube.tools.length" :cube="cube" :month="month.month" :budget="budget" />
    </template>

    <HomeNotes
      :usage="loaded"
      :inbox-unread="inboxSaid ? 0 : inbox.unread.value"
      :month="month?.month ?? ''"
      :tools-failed="tools.state.value === 'failed'"
      :tools-checking="tools.checkingAgain.value"
      :has-team="!!team?.hasReports"
      :provider-only="neverEmitted && providerUsage"
      @check-tools="tools.checkAgain()"
    />
  </KitPage>
</template>
