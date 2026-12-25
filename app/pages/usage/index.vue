<script setup lang="ts">
import KitPage from '../../components/kit/KitPage.vue'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import KitDrawer from '../../components/kit/KitDrawer.vue'
import AdviceBody from '../../components/usage/AdviceBody.vue'
import UsageCounts from '../../components/usage/Counts.vue'
import Meters from '../../components/usage/Meters.vue'
import MonthHead from '../../components/usage/MonthHead.vue'
import OverReported from '../../components/usage/OverReported.vue'
import RealCostCard from '../../components/usage/RealCostCard.vue'
import Sessions from '../../components/usage/Sessions.vue'
import TagDialogs from '../../components/usage/TagDialogs.vue'
import ToolDetails from '../../components/usage/ToolDetails.vue'
import TotalStrip from '../../components/usage/TotalStrip.vue'
import WhereItWent from '../../components/usage/WhereItWent.vue'
import WorthALook, { type PastLine } from '../../components/usage/WorthALook.vue'
import { useAdvice, useMyCampaigns, useMyRecap } from '../../components/usage/use-advice'
import { monthLongWords } from '#shared/format/month-words'
import { kitUsd } from '../../components/kit/format'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import type { ConsumptionResp } from '../../components/usage/types'
import { filtersForRow, isFiltered, monthName, whenText, monthsBetween, noFilters, periodOf, type CubeDimName, type Label, type SessionFilters } from '../../components/usage/my-usage'
import { useMySessions } from '../../composables/useMySessions'
import { earlyFetchOption } from '../../utils/early-fetch'
import { useRefreshOnVisible } from '../../composables/useRefreshOnVisible'
import { useSortMyWork } from '../../composables/useSortMyWork'
import { useServerClock } from '../../composables/useServerClock'
import { cubeTotal, moveInCube } from '#shared/usage/cube'
import type { AiToolClass } from '#shared/usage/me-ai-budget'
import { lateFeedsSentence } from '#shared/usage/late-feeds'
import { copilotMayBeMissing } from '#shared/usage/needs-you'
import { overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import { utcMonthEnd } from '#shared/reports/clock'
import { SESSIONS_PAGE, type MyMonthResponse, type MyMonthsResponse, type MyProjectPart, type MySessionRow, type MySortResponse, type RealCost, type SpendCube } from '#shared/schemas/my-month'

type HomeRead = Pick<ConsumptionResp, 'disclosure' | 'allowance_ask' | 'attribution_stall' | 'late_feeds' | 'coverage' | 'own_copilot_usage'> & {
  unallocated: ConsumptionResp['mix']['unallocated']
  projects?: MyProjectPart[]
}

const PHONE_PAGE = 5

const { session, ensure } = useSession()
await ensure()

const route = useRoute()
const router = useRouter()
const { today } = useServerClock()
const currentMonth = computed(() => today.value?.slice(0, 7) ?? null)
const period = computed(() => periodOf(route.query, currentMonth.value))
const all = computed(() => period.value.all)
// why(invariant): this month is asked for without a parameter, so the server's own clock names it.
const asked = computed(() => (period.value.all || period.value.month === currentMonth.value ? null : period.value.month))

const monthRead = useFetch<MyMonthResponse>('/api/v1/me/month', {
  query: computed(() => (asked.value ? { month: asked.value } : {})),
  lazy: true,
})
const monthsRead = useFetch<MyMonthsResponse>('/api/v1/me/months', { immediate: period.value.all, watch: false, lazy: true })
// why(perf): one small read carries what only the month running now has: the stall, the allowance ask, the charge and late usage.
const { data: home, refresh: refreshHome } = useLazyFetch<HomeRead>('/api/v1/me/home', { server: false, $fetch: earlyFetchOption })
// why(perf): both are read in the browser after the page has drawn; neither holds it up.
const advice = useAdvice()
const campaignRead = useMyCampaigns()
const recapRead = useMyRecap()
const sortRead = useLazyFetch<MySortResponse>('/api/v1/me/sort', { server: false })
// why(invariant): the server waits for what it draws, or the page it sends and the data it sends with it disagree.
await Promise.all([monthRead, period.value.all ? monthsRead : null])

const month = computed(() => monthRead.data.value ?? null)
const shownMonth = computed(() => (all.value ? null : month.value))
const source = computed(() => (all.value ? monthsRead.data.value?.cube : month.value?.cube) ?? null)
const cube = shallowRef<SpendCube | null>(null)
watch(source, (next) => (cube.value = next), { immediate: true })
const total = computed(() => (cube.value ? cubeTotal(cube.value) : null))

const months = computed(() => {
  const now = currentMonth.value ?? month.value?.month
  if (!now) return []
  const first = month.value?.first_month ?? now
  return monthsBetween(first, now)
})
const pickedMonth = computed(() => (period.value.all ? null : (period.value.month ?? currentMonth.value ?? month.value?.month ?? null)))
const title = computed(() => (month.value ? monthName(month.value.month, currentMonth.value) : ''))

// why(invariant): the move is an estimate that answers at once; the month is read again when the person pauses, so the figures end exact.
let trueFigures: ReturnType<typeof setTimeout> | undefined
function readTrueFigures() {
  clearTimeout(trueFigures)
  trueFigures = setTimeout(() => void Promise.all([monthRead.refresh(), sessions.recount()]), 1500)
}
onBeforeUnmount(() => clearTimeout(trueFigures))

const sessions = useMySessions({
  month: () => asked.value,
  onMove: (move) => {
    if (cube.value) cube.value = moveInCube(cube.value, move)
  },
  onChanged: () => readTrueFigures(),
  pageSize: () => (import.meta.client && window.matchMedia?.('(max-width: 639px)').matches ? PHONE_PAGE : SESSIONS_PAGE),
})
const list = ref<InstanceType<typeof Sessions> | null>(null)

const countsOpen = ref(false)
const adviceOpen = ref(false)
const tool = ref<AiToolClass | null>(null)

function pick(next: string | 'all') {
  const query: Record<string, string> = next === 'all' ? { month: 'all' } : next === currentMonth.value ? {} : { month: next }
  void router.replace({ query })
}

function openList(filters: SessionFilters) {
  sessions.filters.value = filters
  void sessions.load()
  list.value?.show()
}

// why(invariant): links into the page open the list filtered; the bell, the mail and older pages use them.
function linkFilters(): SessionFilters | null {
  const filters = noFilters()
  const project = route.query.project ?? route.query.activity_project
  if (typeof project === 'string' && project) filters.project = project
  if (route.query.show === 'no-project' || route.query.show === 'no-kind') filters.show = route.query.show
  return isFiltered(filters) ? filters : null
}
function followLink() {
  if (route.hash === '#my-team') return void navigateTo('/reporting#my-team', { replace: true })
  // why(invariant): older alerts and mail link here for work of any month, which only Sort my work lists.
  if (route.hash === '#worklist') sortWork.open('project')
  if (route.query.counts === '1' || route.hash === '#default-project') countsOpen.value = true
}
let scrollWhenShown = false
function openLinked() {
  followLink()
  const filters = linkFilters()
  if (!filters) return false
  sessions.filters.value = filters
  scrollWhenShown = true
  return true
}
watch(list, (l) => {
  if (!l || !scrollWhenShown) return
  scrollWhenShown = false
  l.show()
})

onMounted(() => {
  openLinked()
  if (!all.value) void sessions.load()
})
watch(
  () => [route.hash, route.query.project, route.query.show, route.query.counts],
  () => {
    if (!openLinked()) return
    void sessions.load()
    list.value?.show()
  },
)
watch(
  () => [all.value, asked.value] as const,
  ([isAll]) => {
    if (isAll) return void monthsRead.execute()
    sessions.filters.value = noFilters()
    void sessions.load()
    void costRead.refresh()
  },
)

// why(invariant): the biggest sessions are named from the list only while it is the whole month, biggest first; a filtered list keeps what was last known.
const biggest = shallowRef<{ month: string; rows: MySessionRow[]; of: number } | null>(null)
watch(
  () => [sessions.rows.value, sessions.loading.value] as const,
  ([rows, busy]) => {
    const f = sessions.filters.value
    if (!busy && month.value && !isFiltered(f) && f.sort === 'cost') biggest.value = { month: month.value.month, rows: [...rows], of: sessions.total.value }
  },
)
const pastLines = computed<PastLine[]>(() => {
  const m = month.value
  const b = biggest.value
  const top = b?.rows[0]
  if (!m || m.is_current || !b || b.month !== m.month || !top || !total.value || total.value.usd <= 0) return []
  const share = Math.round(Math.min(1, Number(top.month_usd) / total.value.usd) * 100)
  // why(invariant): no share of a month that leaves out usage with no price.
  const lines = total.value.at_least ? [] : [{ title: `One session was ${share}% of ${title.value}`, detail: `${kitUsd(Number(top.month_usd))} on ${top.project?.name ?? 'no project'}, ${whenText(top)}`, action: 'See it' }]
  const five = b.rows.slice(0, 5)
  if (b.of > five.length && five.length === 5) {
    const usd = five.reduce((a, r) => a + Number(r.month_usd), 0)
    if (five.some((r) => r.at_least)) return lines
    lines.push({ title: `My five biggest sessions came to ${kitUsd(usd)}`, detail: `Out of ${b.of}. If I check only a few, check these`, action: 'See them' })
  }
  return lines
})
const findings = computed(() => (current.value ? advice.data.value?.insights : undefined))
const running = computed(() => {
  const recap = recapRead.data.value
  return [
    ...(recap?.show && recap.first_view ? [`My ${monthLongWords(recap.month)} review is ready`] : []),
    ...(advice.data.value?.trials ?? []).map((t) => `I am trying ${t.title}`),
    ...(campaignRead.data.value?.campaigns ?? []).map((c) => `Campaign: ${c.name}`),
  ]
})
const toCheck = computed(() => (current.value ? (sortRead.data.value?.check?.length ?? 0) : 0))

const lists = () => (all.value ? [monthsRead.refresh()] : [monthRead.refresh(), sessions.refresh(), costRead.refresh()])
const refreshAll = () => Promise.all([...lists(), refreshHome(), sortRead.refresh()])
useRefreshOnVisible(refreshAll)
const sortWork = useSortMyWork()
sortWork.onSorted(() => onSaved())

const current = computed(() => !all.value && month.value?.is_current === true)
const ask = computed(() => {
  const a = home.value?.allowance_ask
  return a?.asked && a.month === month.value?.month ? a : null
})
const overUsd = computed(() => (ask.value ? Math.max(0, Number(ask.value.open_usd) - Number(ask.value.allowance_usd)) : null))
// why(invariant): when nothing of it can be sorted here, the line says who can move it.
const askFor = computed(() => {
  const steps = ask.value?.steps ?? []
  if (steps.includes('tag-items')) return null
  if (steps.includes('ask-to-be-added')) return 'join' as const
  return steps.includes('ask-assignment') ? ('assign' as const) : null
})
const overQuiet = computed(() => overAllowanceNothingToDo(home.value?.allowance_ask) && home.value?.allowance_ask?.month === month.value?.month)
// why(invariant): every month together holds this month's gaps too.
const holdsNow = computed(() => current.value || period.value.all)
const notes = computed(() => {
  if (!holdsNow.value || !home.value) return []
  const late = lateFeedsSentence(home.value.late_feeds)
  return [...(late ? [late] : []), ...(copilotMayBeMissing(home.value) ? ['Copilot usage may be incomplete: an admin can connect the missing organisation.'] : [])]
})
// why(invariant): a project page opens only for its members, so it is offered only for a project the person is on.
const mine = computed(() => (home.value?.projects ?? []).filter((p) => p.role !== 'none').map((p) => p.code))
const missing = computed(() => holdsNow.value && !!home.value && (notes.value.length > 0 || !!home.value.attribution_stall))
const short = computed(() => current.value && !!home.value && (!!home.value.late_feeds?.length || !!home.value.attribution_stall))
const charge = computed(() => (current.value ? (home.value?.disclosure ?? null) : null))
const wholeList = computed(() => !isFiltered(sessions.filters.value) && !sessions.loading.value && !sessions.failure.value)

const basis = ref(route.query.view === 'cost' ? 'cost' : 'full')
// why(invariant): without an answer there is no switch, so the page never offers money it cannot show.
const costRead = useLazyFetch<RealCost>('/api/v1/me/real-cost', {
  query: computed(() => (asked.value ? { month: asked.value } : {})),
  server: false,
  watch: false,
})
const realCost = computed(() => (all.value || costRead.error.value ? null : (costRead.data.value ?? null)))
const atCost = computed(() => basis.value === 'cost' && realCost.value?.differs === true)

const downloadHref = computed(() => {
  const base = '/api/v1/me/activity/export'
  const m = pickedMonth.value
  return all.value || !m ? base : `${base}?from=${m}-01&to=${utcMonthEnd(`${m}-01`)}`
})

const dialogs = ref<InstanceType<typeof TagDialogs> | null>(null)
const toolBox = ref<InstanceType<typeof ToolDetails> | null>(null)
async function onSaved() {
  await Promise.all([refreshAll(), toolBox.value?.refresh()])
}
function fullDetails(row: MySessionRow) {
  if (row.source === 'session') dialogs.value?.openSession(row.id)
  else dialogs.value?.openProviderDay(row.id)
}
function seeSessions(by: CubeDimName, row: Label) {
  openList(filtersForRow(by, row))
}
const firstName = computed(() => (session.value?.displayName ?? '').split(/\s+/)[0] || 'there')
const failed = computed(() => (all.value ? monthsRead.error.value : monthRead.error.value))
const loading = computed(() => (all.value ? monthsRead.pending.value : monthRead.pending.value))
</script>

<template>
  <KitPage v-if="session" class="space-y-3 py-6 pb-20" data-testid="my-consumption">
    <UiAttributionStallBanner :stall="home?.attribution_stall" />

    <MonthHead
      v-model:basis="basis"
      :months="months"
      :month="pickedMonth"
      :current-month="currentMonth"
      :all="all"
      :show-cost="realCost?.differs === true"
      :download-href="downloadHref"
      @pick="pick"
      @sessions="list?.show()"
    />

    <OverReported @changed="onSaved" />
    <UiFetchErrorBanner v-if="failed && cube" :error="failed" label="your usage" @retry="refreshAll" />

    <div v-if="cube && total" class="space-y-3" :class="loading ? 'opacity-60' : ''" :aria-busy="loading || undefined">
      <RealCostCard v-if="atCost && realCost" :cost="realCost" />
      <template v-else>
        <TotalStrip :cube="cube" :total="total" :month="shownMonth" :current-month="currentMonth" :charge="charge" :notes="notes" :missing="missing" :short="short" @charge="countsOpen = true" />
        <WhereItWent :cube="cube" :mine="mine" @sessions="seeSessions" @open-month="pick" @tool="tool = $event as AiToolClass" @activity="dialogs?.openActivity($event)" />
      </template>
      <template v-if="!all && month">
        <div class="grid gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
          <Meters
            :cube="cube"
            :month-name="title"
            :no-project-sessions="wholeList ? sessions.counts.value.no_project : null"
            :no-kind-sessions="wholeList ? sessions.counts.value.no_kind : null"
            :over-quiet="overQuiet"
            :to-check="toCheck"
            :over-usd="overUsd"
            :ask-for="askFor"
            @sort="sortWork.open('project')"
            @label="sortWork.open('kind')"
            @check="sortWork.open('check')"
          />
          <WorthALook :findings="findings" :past="pastLines" :running="running" @open="adviceOpen = true" @see="list?.show()" />
        </div>
        <Sessions ref="list" :sessions="sessions" :cube="cube" :month-name="title" @full="fullDetails" />
      </template>
    </div>
    <UiEmptyState
      v-else-if="failed"
      headline="Couldn't load your usage"
      sub="Something went wrong fetching this page. Refresh to try again."
      data-testid="my-consumption-error"
    />
    <ReportSkeleton v-else :kpis="4" :rows="6" />

    <KitDrawer :open="countsOpen" title="Where my usage counts" @close="countsOpen = false">
      <UsageCounts :disclosure="home?.disclosure" @changed="onSaved" />
    </KitDrawer>
    <KitDrawer :open="adviceOpen" title="Advice, trials and campaigns" @close="adviceOpen = false">
      <AdviceBody :first-name="firstName" />
    </KitDrawer>
    <KitDrawer :open="tool !== null" title="Tool details" @close="tool = null">
      <ToolDetails v-if="tool && month" ref="toolBox" :tool="tool" :month="month.month" :current-month="currentMonth" @retag="dialogs?.tag($event)" />
    </KitDrawer>
    <TagDialogs ref="dialogs" @saved="onSaved" />
  </KitPage>
</template>
