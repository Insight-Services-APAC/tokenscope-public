<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { monthLongWords } from '#shared/format/month-words'
import { computed, nextTick, onMounted, ref, watch, watchEffect } from 'vue'
import { provideReportStateKeys, WINDOW_STATE_KEYS } from '../../composables/useReportState'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import type { StatedAmount } from '#shared/projects/people-list'
import InfoDot from '../../components/ui/InfoDot.vue'
import DateRangeControl from '../../components/reporting/DateRangeControl.vue'
import { monthEnd, monthWithin, type PeriodBounds } from '../../components/reporting/period-presets'
import CcHeaderNotes from '../../components/reporting/cost-centre/CcHeaderNotes.vue'
import ExportCsvButton from '../../components/reporting/ExportCsvButton.vue'
import PrintButton from '../../components/reporting/PrintButton.vue'
import ReportPrintHeader from '../../components/reporting/ReportPrintHeader.vue'
import { providePrintFacts } from '../../components/reporting/print-facts'
import LaneToggle from '../../components/reporting/LaneToggle.vue'
import ProjectChargebackView from '../../components/projects/ChargebackView.vue'
import ManagePanel, { type ManageTab } from '../../components/projects/ManagePanel.vue'
import BudgetRequestCard from '../../components/projects/BudgetRequestCard.vue'
import ProjectCloseOut from '../../components/projects/ProjectCloseOut.vue'
import UseInRepo from '../../components/projects/UseInRepo.vue'
import BudgetEndAlert from '../../components/projects/BudgetEndAlert.vue'
import GettingStarted from '../../components/projects/GettingStarted.vue'
import type { ProjectSetupResponse } from '#shared/projects/setup'
import AskAboutChange from '../../components/projects/AskAboutChange.vue'
import ProjectOutlook from '../../components/projects/ProjectOutlook.vue'
import ProjectAgents from '../../components/projects/ProjectAgents.vue'
import ProjectWorkItems from '../../components/projects/ProjectWorkItems.vue'
import ProjectPeople, { type PersonRow } from '../../components/projects/ProjectPeople.vue'
import CopilotWhere from '../../components/projects/CopilotWhere.vue'
import MoreMenu from '../../components/projects/MoreMenu.vue'
import type { M365Session } from '../../components/projects/ProjectTools.vue'
import ProjectActionDrawer from '../../components/projects/ActionDrawer.vue'
import AssignedFreshnessNote from '../../components/projects/AssignedFreshnessNote.vue'
import ProjectAssignmentsCard from '../../components/projects/ProjectAssignmentsCard.vue'
import type { EarlyProjectAssignments, ProjectAssignmentsResp } from '../../components/projects/project-assignments'
import { codexUsdText } from '../../components/ai-budget/view-state'
import { isSpendFloor } from '#shared/projects/spend-floor'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import type { BudgetRequestListResponse } from '#shared/schemas/project-budget'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import type { TeamChange } from '#shared/schemas/project-team-change'
import type { ProjectAgentsResponse } from '#shared/agent-cost/project-section'
import type { WorkItemsResponse } from '#shared/work/report'
import {
  entryReportRoute,
  teammateDrillTarget,
} from '../../components/reporting/drill-contract'
import { useDrillGrants } from '../../composables/useDrillContract'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type {
  MeProjectChargebackResponse,
  ReportsProjectChargebackResponse,
} from '#shared/reports/project-chargeback'
import { PROJECT_LENS_COPY, type SpendLens } from '#shared/usage/lens'
import { assignmentWho, peopleCount } from '#shared/usage/assignment-label'
import { SMALL_GROUP_MIN } from '#shared/schemas/usage-assignment'
import type { MemberContribution, VelocityState } from '#shared/schemas/usage'

interface ProjectResp {
  project: {
    id: string
    code: string
    display_name: string
    type: string
    wbs_code: string | null
    pursuit_outcome?: string | null
    end_date: string | null
    last_day?: string | null
    ended: boolean
  }
  viewer: {
    role: 'manager' | 'member'
    access: 'member' | 'cou-owner' | 'admin'
    budget_allocation_id: string | null
    budget_topup_allocation_id: string | null
    can_manage: boolean
  }
  window: {
    from: string
    to: string
    is_month: boolean
    month: string | null
    days_elapsed: number
    days_in_window: number
  }
  budget: {
    window_cost_usd: string
    allocation_usd: string
    dollars_incomplete?: string
    agent_incomplete?: boolean
    lower_bound?: true
    agent_cost_usd?: string
  }
  m365_sessions?: M365Session[]
  velocity: VelocityState
  lane_coverage: {
    otel_usd: string
    reconciled_usd: string
    assigned_usd: string
    assigned_people: number
    member_ingest_only_usd: string
    member_ingest_only_tools: string[]
  }
  team: {
    members: MemberContribution[]
    member_count: number
    change?: TeamChange
    assigned: {
      assignment_id: string
      units: string[]
      named_count: number
      covered_count: number
      from_day: string
      to_day: string | null
      people: number
      cost_usd: string | null
      lower_bound?: true
    }[]
    rest?: StatedAmount | null
    others?: StatedAmount | null
    assigned_other?: ({ assignments: number } & StatedAmount) | null
    assigned_usd: string
    assigned_lower_bound?: true
    assigned_people: number
    assigned_freshness?: AssignedFreshness | null
  }
  copilot_by_repository: { bound_repositories: number; lines: { month: string; repository: string; cost_usd: string }[] }
  copilot_surfaces?: { surface: string; label: string; cost_usd: string }[] | null
  untagged_pressure: { conversations: number; cost_usd: string; tokens: number }
  providerStates: ProviderState[]
  coverage: ReportCoverageMeta | null
  lane?: 'usage'
}

type ProjectChargebackResp = MeProjectChargebackResponse

const route = useRoute()
const code = computed(() => String(route.params.code ?? ''))

const lane = usePersonalLens()
const PROJECT_LENS_CAPTIONS: Record<SpendLens, string> = {
  usage: PROJECT_LENS_COPY.usage.caption,
  chargeback: PROJECT_LENS_COPY.chargeback.caption,
}

const { session, ensure } = useSession()
await ensure()

provideReportStateKeys(WINDOW_STATE_KEYS)
const rs = useReportState()
const windowQuery = computed(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
  lane: lane.value,
}))

const outlookQuery = computed(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
}))
const outlookWindow = computed(() => `${code.value}|${rs.month.value ?? ''}|${rs.from.value ?? ''}|${rs.to.value ?? ''}`)
// why(perf): the server render starts the member outlook before it waits on the project read, so both run at once and the render waits for both: the page arrives with its outlook. Started from a watch after the project read, it was not waited for and hydration mismatched. A reader who is not a member gets a refusal here, which is ignored, and the browser reads the reports outlook as before.
const earlyOutlookWindow = outlookWindow.value
const { data: outlookEarly } = useFetch<ProjectOutlookResponse>(
  () => `/api/v1/me/projects/${encodeURIComponent(code.value)}/outlook`,
  {
    key: `project-outlook-early:${code.value}`,
    query: outlookQuery,
    lazy: true,
    immediate: !import.meta.client && lane.value !== 'chargeback',
    watch: false,
  },
)
// why(perf): the server render reads the assignments card by code beside the project read, so the page arrives with it and the browser makes no read after hydration; a later project in the same page reads its own in the browser.
const earlyAssignmentsCode = code.value
const { data: assignmentsEarlyData, error: assignmentsEarlyError } = useFetch<ProjectAssignmentsResp>(
  () => `/api/v1/me/projects/${encodeURIComponent(code.value)}/assignments`,
  {
    key: `project-assignments-early:${code.value}`,
    lazy: true,
    immediate: !import.meta.client && lane.value !== 'chargeback',
    watch: false,
  },
)
const assignmentsEarly = computed<EarlyProjectAssignments | null>(() => {
  if (code.value !== earlyAssignmentsCode) return null
  if (assignmentsEarlyData.value) return { data: assignmentsEarlyData.value, status: null }
  const status = (assignmentsEarlyError.value as { statusCode?: number } | null)?.statusCode ?? null
  return status === null ? null : { data: null, status }
})
const { data: payload, error, pending, refresh: refreshProject } = await useFetch<ProjectResp | ProjectChargebackResp>(
  () => `/api/v1/me/projects/${encodeURIComponent(code.value)}`,
  { query: windowQuery, lazy: true },
)
const data = computed<ProjectResp | null>(() =>
  payload.value && payload.value.lane !== 'chargeback' ? payload.value : null,
)
const cbData = computed<ProjectChargebackResp | null>(() =>
  payload.value?.lane === 'chargeback' ? payload.value : null,
)

const budgetRequestsEligible = computed(
  () => !!payload.value && (payload.value.viewer.access === 'member' || payload.value.viewer.can_manage === true),
)
const {
  data: budgetRequests,
  error: budgetRequestsError,
  refresh: refreshBudgetRequests,
} = await useFetch<BudgetRequestListResponse>(
  () => `/api/v1/projects/${payload.value?.project.id ?? ''}/budget-requests`,
  { lazy: true, immediate: false },
)
watch(
  () => (budgetRequestsEligible.value ? payload.value?.project.id : null),
  (id) => {
    if (id) refreshBudgetRequests?.()
  },
  { immediate: true },
)
const myBudgetRequests = computed(() =>
  Array.isArray(budgetRequests.value?.mine) ? budgetRequests.value.mine : [],
)
const pendingBudgetRequests = computed(() =>
  Array.isArray(budgetRequests.value?.pending) ? budgetRequests.value.pending : [],
)
const budgetRequestsState = computed<'loading' | 'error' | 'ready'>(() =>
  budgetRequestsError.value ? 'error' : budgetRequests.value == null ? 'loading' : 'ready',
)
function retryBudgetRequests() {
  void refreshBudgetRequests?.()
}
const {
  data: outlookLive,
  error: outlookError,
  refresh: refreshOutlook,
} = await useFetch<ProjectOutlookResponse>(
  () =>
    data.value
      ? `/api/v1/me/projects/${encodeURIComponent(code.value)}/outlook`
      : `/api/v1/reports/project/${encodeURIComponent(code.value)}/outlook`,
  { query: outlookQuery, lazy: true, immediate: false, watch: false },
)
// why(invariant): an answer stands only for the window it was read for, so a changed month shows loading and never the last month's sentence.
const outlookLiveWindow = ref<string | null>(null)
watch(outlookLive, () => { outlookLiveWindow.value = outlookWindow.value }, { immediate: true, flush: 'sync' })
// why(invariant): the server's member outlook stands until the browser reads one of its own (a budget change, a retry), only on the member view and the window it was read for; another window shows loading until its own outlook arrives.
const outlook = computed<ProjectOutlookResponse | null>(() => {
  if (outlookLive.value) return outlookLiveWindow.value === outlookWindow.value ? outlookLive.value : null
  const early = data.value && !outlookError.value && outlookWindow.value === earlyOutlookWindow
  return early ? (outlookEarly.value ?? null) : null
})
const outlookState = computed<'loading' | 'error' | 'ready'>(() =>
  outlookError.value ? 'error' : typeof outlook.value?.sentence === 'string' ? 'ready' : 'loading',
)
// why(invariant): the agent section is fetched only when the outlook says agents are linked, so an install without the source, or a project without agents, never asks.
const hasAgents = computed(() => (outlook.value?.agents_linked ?? 0) > 0)
const { data: agentSection, error: agentsError, refresh: refreshAgents } = await useFetch<ProjectAgentsResponse>(
  () =>
    data.value
      ? `/api/v1/me/projects/${encodeURIComponent(code.value)}/agents`
      : `/api/v1/reports/project/${encodeURIComponent(code.value)}/agents`,
  { query: { month: computed(() => rs.month.value ?? undefined) }, lazy: true, immediate: false, watch: false },
)
// why(invariant): the agent section is read in the browser only: the server render does not wait for a read a watch starts, so its answer could reach the payload after the HTML was drawn.
watch(hasAgents, (on) => { if (on && import.meta.client) void refreshAgents() }, { immediate: true })
// why(invariant): the every-agent panel is read again when the page's month changes, so it never shows another month than the page.
watch(() => rs.month.value, () => { if (hasAgents.value) void refreshAgents() })
const peopleRef = ref<{ refresh: () => Promise<unknown> } | null>(null)
async function onManaged() {
  // why(invariant): a budget change moves the monthly budget line in the agents section too, so it is read again whenever agents are linked.
  forgetCloseOut()
  await Promise.all([refreshProject?.(), refreshBudgetRequests?.(), refreshOutlook?.(), hasAgents.value ? refreshAgents() : undefined, closeOutRef.value?.refresh(), peopleRef.value?.refresh(), canManage.value ? refreshSetup?.() : undefined])
}

const canManage = computed(() => payload.value?.viewer.can_manage === true)
const canRequestBudget = computed(() => payload.value?.viewer.access === 'member' && !canManage.value)
// why(rbac): only a manager asks for the setup route (the server refuses anyone else); a failed read hides the two panels rather than the page.
const { data: setup, refresh: refreshSetup } = await useFetch<ProjectSetupResponse>(
  () => `/api/v1/me/projects/${encodeURIComponent(code.value)}/setup`,
  { lazy: true, immediate: false, watch: false },
)
watch(
  () => (canManage.value && data.value ? payload.value?.project.id : null),
  (id) => {
    if (id) void refreshSetup?.()
  },
  { immediate: true },
)
const waitingForManager = computed(() =>
  budgetRequestsState.value === 'ready' ? pendingBudgetRequests.value.length : 0,
)
const mineWaiting = computed(() =>
  budgetRequestsState.value === 'ready' ? myBudgetRequests.value.filter((r) => r.status === 'pending').length : 0,
)
const requestButtonLabel = computed(() =>
  mineWaiting.value === 0
    ? 'Request more budget'
    : `${mineWaiting.value} request${mineWaiting.value === 1 ? '' : 's'} waiting`,
)

const manageOpen = ref(false)
const manageTab = ref<ManageTab>('budget')
const requestOpen = ref(false)
const moreRef = ref<InstanceType<typeof MoreMenu> | null>(null)
const projectName = computed(() => payload.value?.project.display_name ?? payload.value?.project.code ?? '')

function openManage(tab?: ManageTab) {
  manageTab.value = tab ?? (waitingForManager.value > 0 ? 'requests' : 'budget')
  manageOpen.value = true
}

const router = useRouter()
const locationHash = ref('')
onMounted(() => {
  locationHash.value = window.location.hash
})
const wantsManage = computed(() => route.hash === '#manage' || locationHash.value === '#manage')
watch(
  () => [wantsManage.value, canManage.value, moreRef.value] as const,
  ([wants, can, more]) => {
    if (!wants || !can || !more || manageOpen.value) return
    more.focus()
    openManage('requests')
  },
  { immediate: true, flush: 'post' },
)
function closeManage() {
  manageOpen.value = false
  locationHash.value = ''
  if (route.hash === '#manage') void router.replace({ query: route.query, hash: '' })
  else if (import.meta.client && window.location.hash === '#manage') {
    history.replaceState(history.state, '', window.location.pathname + window.location.search)
  }
}
const dashboardEl = ref<HTMLElement | null>(null)
async function refocusAfterLostAction() {
  await nextTick()
  if (!import.meta.client) return
  const next = document.querySelector<HTMLElement>('[data-testid="project-request-budget"], [data-testid="project-more"]')
  ;(next ?? dashboardEl.value)?.focus()
}
watch(canManage, (can) => {
  if (can || !manageOpen.value) return
  closeManage()
  void refocusAfterLostAction()
})
watch(canRequestBudget, (can) => {
  if (can || !requestOpen.value) return
  requestOpen.value = false
  void refocusAfterLostAction()
})

const notFound = computed(() => (error.value as { statusCode?: number } | null)?.statusCode === 404)

// why(security): the reports-depth fetch runs only for a caller whose /reports/meta holds the grant; a non-member without one still sees a 404
const drillGrants = useDrillGrants()
const reportsDepthEligible = computed(
  () =>
    notFound.value &&
    (drillGrants.value.project === 'member-in-scope' || drillGrants.value.project === 'region-wide'),
)

interface ProjectReportsResp {
  project: { id: string; code: string; display_name: string }
  admitted_by: string
  scope: { src: string | null }
  window: {
    from: string
    to: string
    is_month: boolean
    month: string
    days_elapsed: number
    days_in_window: number
  }
  budget: {
    window_cost_usd: string
    allocation_usd: string
    dollars_incomplete?: string
    agent_incomplete?: true
    lower_bound?: true
    agent_cost_usd?: string
  }
  contribution: {
    named: {
      teammate_id: string
      display_name: string
      cost_usd: string
      is_active: boolean
      can_drill?: boolean
      lower_bound?: true
    }[]
    rest?: StatedAmount | null
    remainder: { members: number; label: string } & StatedAmount
    assigned: {
      assignment_id: string
      units: string[]
      named_count: number
      covered_count: number
      from_day: string
      to_day: string | null
      people: number
      cost_usd: string | null
      lower_bound?: true
    }[]
    assigned_usd: string
    assigned_lower_bound?: true
    assigned_people: number
    assigned_freshness?: AssignedFreshness | null
    rows_total_usd: string
  }
  meta: { providerStates: ProviderState[]; coverage: ReportCoverageMeta | null }
  lane?: 'usage'
}

type ProjectReportsChargebackResp = ReportsProjectChargebackResponse

const {
  data: reportsPayload,
  pending: reportsPending,
  refresh: refreshReports,
} = await useFetch<ProjectReportsResp | ProjectReportsChargebackResp>(
  () => `/api/v1/reports/project/${encodeURIComponent(code.value)}`,
  {
    query: computed(() => ({ ...windowQuery.value, src: rs.src.value ?? undefined })),
    lazy: true,
    immediate: false,
  },
)
const reportsData = computed<ProjectReportsResp | null>(() =>
  reportsPayload.value && reportsPayload.value.lane !== 'chargeback' ? reportsPayload.value : null,
)
const reportsCb = computed<ProjectReportsChargebackResp | null>(() =>
  reportsPayload.value?.lane === 'chargeback' ? reportsPayload.value : null,
)

// why(invariant): the work-item section is read in the browser only, after the page's own read, so it never slows the first waves; it asks for the window the page shows and draws nothing when the project has no work-item spend.
const workItemsQuery = computed(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
}))
const workItemsBase = computed(() =>
  data.value
    ? `/api/v1/me/projects/${encodeURIComponent(code.value)}`
    : `/api/v1/reports/project/${encodeURIComponent(code.value)}`,
)
const { data: workItems, error: workItemsError, refresh: refreshWorkItems } = await useFetch<WorkItemsResponse>(
  () => `${workItemsBase.value}/work-items`,
  { query: workItemsQuery, lazy: true, immediate: false, watch: false },
)
watch(
  [() => data.value !== null || reportsData.value !== null, workItemsBase, workItemsQuery],
  ([ready]) => { if (ready && import.meta.client) void refreshWorkItems() },
  { immediate: true },
)

const echoedLane = computed<SpendLens>(
  () => (payload.value ?? reportsPayload.value)?.lane ?? 'usage',
)
const shownLane = computed<SpendLens>({
  get: () => echoedLane.value,
  set: (v: SpendLens) => {
    lane.value = v
  },
})

watch(
  reportsDepthEligible,
  (eligible) => {
    if (eligible) refreshReports()
  },
  { immediate: true },
)
watch(
  () => (data.value || reportsDepthEligible.value ? `${code.value}|${data.value ? 'member' : 'reports'}|${rs.month.value ?? ''}|${rs.from.value ?? ''}|${rs.to.value ?? ''}` : null),
  (c, was) => {
    // why(invariant): the browser reads the outlook again only for a view the server's read does not cover: another window, or the reports view; the first member view arrives with the page.
    const covered = was === undefined && c?.includes('|member|') && outlookEarly.value != null
    if (c && import.meta.client && !covered) refreshOutlook?.()
  },
  { immediate: true },
)

const reportsFrame = computed(() => ({
  src: rs.src.value,
  month: rs.month.value,
  from: rs.from.value,
  to: rs.to.value,
  today: todayIso.value,
}))
const reportsBackRoute = computed(() => entryReportRoute(reportsFrame.value))

// why(security): a contributor is a link only when the server says can_drill; absent counts as false
function contributorTarget(row: { teammate_id: string; is_active: boolean; can_drill?: boolean }) {
  return teammateDrillTarget(
    drillGrants.value,
    {
      id: row.teammate_id,
      isActive: row.is_active,
      hasInScopeWindowRow: row.can_drill === true,
      isProvisional: false,
    },
    reportsFrame.value,
  )
}

const reportsWindowWord = computed(() => {
  const w = reportsPayload.value?.window
  if (!w) return ''
  return w.is_month && w.month ? monthWordOf(w.month) : `${w.from} → ${w.to}`
})

const { clock: serverClock } = useServerClock()

// why(invariant): on an ended project the close-out is the page; the month view (current-month sessions, forecast, team change) sits behind one control, closed by default, so no figure for a period after the end shows unless the reader asks (issue 986).
const showMonth = ref(false)
const closeOutWindow = ref<{ from: string; to: string; lastSpendDay: string | null } | null>(null)
const closeOutFailed = ref(false)
const closeOutRef = ref<{ refresh: () => Promise<void> } | null>(null)
// why(invariant): a change through Manage, or the project reopening, can move its start, end and last spend, so the bounds wait for a fresh close-out rather than reuse the last one.
function forgetCloseOut() {
  closeOutWindow.value = null
  closeOutFailed.value = false
}
watch(() => payload.value?.project.ended === true, (ended) => { if (!ended) forgetCloseOut() })
// why(invariant): the project's dates are the close-out's start and its last day (the server's, the day before the exclusive end); until the close-out has said where the project starts there are no bounds, so no month is picked or shown.
const endedBounds = computed<PeriodBounds | null>(() => {
  const last = payload.value?.project.ended ? payload.value.project.last_day : null
  const start = closeOutWindow.value?.from
  return last && start ? { from: start, to: last } : null
})
const noDaysInside = computed(() => !!endedBounds.value?.from && endedBounds.value.from > endedBounds.value.to)
const usableBounds = computed(() => (noDaysInside.value ? null : endedBounds.value))
const insideBounds = (w: { from: string; to: string } | null | undefined, b: PeriodBounds) =>
  !!w && w.to <= b.to && (!b.from || w.from >= b.from)
// why(invariant): the figures shown are the payload's, so the month view waits until the payload's own window lies inside the project's dates; until the bounded read lands, the current month's figures (days after the end) never show.
const monthViewShown = computed(() => {
  const p = payload.value
  if (!p?.project.ended) return true
  const b = usableBounds.value
  return showMonth.value && !!b && insideBounds(p.window, b)
})
const monthViewWaitLine = computed(() =>
  closeOutFailed.value && !closeOutWindow.value
    ? "The month view needs the project's dates from the close-out above, which did not load."
    : noDaysInside.value
      ? 'The project has no days inside its dates, so there is no month to show.'
      : 'Loading the month…',
)
const askedWindow = computed(() =>
  rs.from.value && rs.to.value
    ? { from: rs.from.value, to: rs.to.value }
    : rs.month.value
      ? { from: `${rs.month.value}-01`, to: monthEnd(rs.month.value) }
      : null,
)
// why(invariant): a period asked for is kept while it lies inside the project's dates and clipped to them where it overlaps; only with none asked, or one wholly outside, does the view fall back to the last month with spend.
function holdToBounds() {
  const b = usableBounds.value
  const asked = askedWindow.value
  if (!showMonth.value || !b || insideBounds(asked, b)) return
  const overlaps = !!asked && asked.from <= b.to && (!b.from || asked.to >= b.from)
  if (overlaps) {
    return rs.patch({ month: null, from: b.from && asked!.from < b.from ? b.from : asked!.from, to: asked!.to > b.to ? b.to : asked!.to })
  }
  const spend = closeOutWindow.value?.lastSpendDay
  rs.patch(monthWithin((spend && spend <= b.to ? spend : b.to).slice(0, 7), b))
}
function toggleMonthView() {
  showMonth.value = !showMonth.value
  holdToBounds()
}
watch([askedWindow, usableBounds], () => holdToBounds())
const printFacts = providePrintFacts()
watchEffect(() => {
  const rp = reportsPayload.value
  if (!payload.value && rp) {
    const rscope = `Project ${rp.project.code}${rp.project.display_name ? `, ${rp.project.display_name}` : ''}`
    const rcb = reportsCb.value
    const rd = reportsData.value
    printFacts.value = rcb
      ? {
          scope: rscope,
          from: rcb.window.from,
          to: rcb.window.to,
          lens: 'chargeback',
          settling: [{ vendor: rcb.chargeback.settling.vendor, state: rcb.chargeback.settling.state }],
        }
      : rd
        ? {
            scope: rscope,
            from: rd.window.from,
            to: rd.window.to,
            lens: 'usage',
            settling: rd.meta.providerStates.map((ps) => ({ vendor: ps.vendor, state: ps.state })),
          }
        : null
    return
  }
  const p = payload.value
  if (!p) {
    printFacts.value = null
    return
  }
  const scope = `Project ${p.project.code}${p.project.display_name ? `, ${p.project.display_name}` : ''}`
  if (!monthViewShown.value) {
    // why(invariant): the printed close-out carries the project's own dates and no other range (issue 986).
    const w = closeOutWindow.value
    printFacts.value = w ? { scope, from: w.from, to: w.to, lens: 'usage', settling: [] } : null
    return
  }
  if (cbData.value) {
    const cb = cbData.value
    printFacts.value = {
      scope,
      from: cb.window.from,
      to: cb.window.to,
      lens: 'chargeback',
      settling: [{ vendor: cb.chargeback.settling.vendor, state: cb.chargeback.settling.state }],
    }
  } else if (data.value) {
    const d = data.value
    printFacts.value = {
      scope,
      from: d.window.from,
      to: d.window.to,
      lens: 'usage',
      settling: d.providerStates.map((ps) => ({ vendor: ps.vendor, state: ps.state })),
    }
  } else {
    printFacts.value = null
  }
})
const todayIso = computed<string | null>(() => serverClock.value?.today ?? null)
function monthWordOf(month: string): string {
  return dateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(Date.parse(`${month}-01T00:00:00Z`)),
  )
}
const windowWord = computed(() => {
  const w = payload.value?.window
  if (!w) return ''
  return w.is_month ? monthWordOf(w.month!) : `${w.from} → ${w.to}`
})
const spendUsd = computed(() => Number(data.value?.budget.window_cost_usd ?? 0))
const lowerBound = computed(() => isSpendFloor(data.value?.budget))
const reportsFloor = computed(() => isSpendFloor(reportsData.value?.budget))
const spendText = computed(() => codexUsdText(spendUsd.value, lowerBound.value))
const allFigures = computed(() => data.value ?? reportsData.value)
const agentUsd = computed(() => Number(data.value?.budget.agent_cost_usd ?? 0))

type PageWindow = { from: string; to: string; is_month: boolean; month: string | null }
// why(invariant): a month still filling is named to today's date; a whole month and a range are named by their own days.
function periodWords(w: PageWindow): string {
  const today = todayIso.value
  if (!w.is_month || !w.month) return `${fmtUtcDay(w.from)} to ${fmtUtcDay(w.to, { year: true })}`
  if (today && w.month === today.slice(0, 7)) return `${monthLongWords(w.month)}, to ${fmtUtcDay(today)}`
  return monthLongWords(w.month, true)
}
const projectSub = computed(() => {
  const p = payload.value?.project
  if (!p) return ''
  const end = p.ended ? 'ended' : p.last_day ? `ends ${fmtUtcDay(p.last_day, { year: true })}` : null
  return [p.code, p.type, p.wbs_code ? `WBS ${p.wbs_code}` : null, end].filter(Boolean).join(' · ')
})

const requestsOnPage = computed(() => !!data.value && monthViewShown.value && (outlook.value?.requests?.items.length ?? 0) > 0)
const requestUnderList = computed(() => canRequestBudget.value && !!data.value && monthViewShown.value)
// why(invariant): the people are counted over the page's own period; where the headline counts other days (a project's whole life, or a chosen range beside the current month), the list names its period and states its own total.
const ownFrame = computed(() => {
  const f = outlook.value?.frame
  return !!f && !f.closed_month && (f.kind === 'project' || !!f.range_note)
})
// why(invariant): with no headline to carry the period's total and what it leaves out (it is loading, or failed), the list states both.
const listTotals = computed(() => ownFrame.value || outlookState.value !== 'ready')
const statedText = (a: StatedAmount): string => codexUsdText(Number(a.cost_usd), a.lower_bound === true)
const windowParams = computed(() => {
  const w = allFigures.value?.window
  if (!w) return outlookQuery.value
  return w.is_month ? { month: w.month ?? undefined, from: undefined, to: undefined } : { month: undefined, from: w.from, to: w.to }
})
const peopleTitle = (n: number): string => {
  const w = allFigures.value?.window
  return `Who and what${n > 0 ? `: ${peopleCount(n)}` : ''}${ownFrame.value && w ? `, ${periodWords(w)}` : ''}`
}

const askWindow = computed(() => ({ month: rs.month.value ?? undefined, from: rs.from.value ?? undefined, to: rs.to.value ?? undefined }))
const mover = computed(() => {
  const c = data.value?.team.change
  const m = c?.can_ask ? data.value?.team.members.find((x) => x.teammate_id === c.mover_teammate_id) : null
  return m ? { id: m.teammate_id, name: m.display_name ?? m.email } : null
})
// why(invariant): a floor is never compared, so someone whose usage on either side has no price has a change that is not known.
function changeWords(m: MemberContribution): string | null {
  const change = data.value?.team.change
  const c = change && !change.empty_reason ? change.members[m.teammate_id] : null
  if (!c) return null
  if (c.incomplete || m.lower_bound) return 'Not known'
  if (c.change_pct === null) return Number(c.current_usd) > 0 ? 'new' : null
  return `${c.change_pct > 0 ? '+' : ''}${Math.round(c.change_pct)}% ${change!.label}`
}
// why(invariant): a person's amount holds today and their change does not, so the list says which days the change compares.
const changeBasis = computed(() => {
  const c = data.value?.team.change
  return c && !c.empty_reason && c.days > 0 && memberRows.value.some((r) => r.change)
    ? `Changes compare the first ${c.days} settled ${c.days === 1 ? 'day' : 'days'} of each month.`
    : null
})
const shareOf = (usd: number): string => `${spendUsd.value > 0 ? Math.round((usd / spendUsd.value) * 100) : 0}% of the spend`
const daysWord = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`
// why(rbac): the route serves someone else's sessions only to the project's manager, so only their rows open for everyone; anyone else opens their own.
const memberRows = computed<PersonRow[]>(() =>
  (data.value?.team.members ?? []).map((m) => {
    const name = m.display_name ?? m.email
    const own = m.teammate_id === session.value?.teammateId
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
      opens: own || data.value?.viewer.role === 'manager',
    }
  }),
)
const reportsRows = computed<PersonRow[]>(() =>
  (reportsData.value?.contribution.named ?? []).map((r) => ({
    id: r.teammate_id,
    name: r.display_name,
    usd: r.cost_usd,
    floor: r.lower_bound === true,
    opens: true,
    target: contributorTarget(r),
  })),
)
// why(rbac): a viewer who may not see who used the project still sees their own row, so the line for the others leaves them out.
const hiddenPeople = computed(() => (data.value ? data.value.team.member_count - data.value.team.members.length : 0))
function assignmentDays(a: { from_day: string; to_day: string | null }): string {
  return a.to_day ? `${fmtUtcDay(a.from_day)} to ${fmtUtcDay(a.to_day, { year: true })}` : `from ${fmtUtcDay(a.from_day, { year: true })}`
}
const exportFilename = computed(() => {
  const w = payload.value?.window
  const stamp = w?.is_month ? w.month : w ? `${w.from}_${w.to}` : (todayIso.value?.slice(0, 7) ?? 'window')
  const lens = echoedLane.value === 'chargeback' ? '-chargeback' : ''
  return `tokenscope-project-${code.value}-team${lens}-${stamp}.csv`
})
function showAssignedNote(f: AssignedFreshness | null | undefined, people: number): boolean {
  if (!f) return false
  return people > 0 || f.state !== 'current'
}
// why(invariant): the total of one assignment says its amount twice, so it goes and its "how current" note moves to that line; a withheld amount keeps the total, the one place it is counted.
const soleAssigned = computed(() => {
  const t = data.value?.team
  const only = t?.assigned.length === 1 && !t.assigned_other ? t.assigned[0]! : null
  return !!only && only.cost_usd != null && Number(only.cost_usd) === Number(t!.assigned_usd)
})
const assignedNote = computed(() => showAssignedNote(data.value?.team.assigned_freshness, data.value?.team.assigned_people ?? 0))
const reportsAssignedNote = computed(() =>
  showAssignedNote(
    reportsData.value?.contribution.assigned_freshness,
    reportsData.value?.contribution.assigned_people ?? 0,
  ),
)
const memberIngestOnlyUsd = computed(() => Number(data.value?.lane_coverage.member_ingest_only_usd ?? 0))
const memberIngestOnlyTools = computed(() => data.value?.lane_coverage.member_ingest_only_tools ?? [])
</script>

<template>
  <div v-if="session" ref="dashboardEl" tabindex="-1" class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20 outline-none" data-testid="project-dashboard">
    <template v-if="payload">
      <header id="manage" class="flex items-center gap-x-4 gap-y-2 flex-wrap mb-5">
        <div class="mr-auto min-w-0">
          <h1 class="text-[28px] leading-9 font-bold tracking-[-0.5px] m-0 text-carbon">
            {{ projectName }}<span v-if="monthViewShown" class="text-[17px] font-normal text-carbon-2" data-testid="project-period"> · {{ periodWords(payload.window) }}</span>
          </h1>
          <p class="text-[12px] text-carbon-3 m-0" data-testid="project-sub">{{ projectSub }}</p>
        </div>
        <template v-if="monthViewShown">
          <LaneToggle v-model="shownLane" :captions="PROJECT_LENS_CAPTIONS" :show-caption="false" :show-qualifier="false" />
          <InfoDot label="About these figures">
            {{ PROJECT_LENS_CAPTIONS[echoedLane] }}
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
            <NuxtLink to="/help#utc-days" class="underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
          </InfoDot>
          <CcHeaderNotes v-if="data" :provider-states="data.providerStates" :coverage="data.coverage" lane="usage" />
        </template>
        <MoreMenu ref="moreRef">
          <DateRangeControl v-if="monthViewShown" :bounds="usableBounds" />
          <PrintButton />
          <ExportCsvButton
            v-if="data && monthViewShown && data.viewer.access === 'member'"
            :endpoint="`/api/v1/me/projects/${encodeURIComponent(code)}/team/export`"
            :params="windowQuery"
            :filename="exportFilename"
          />
          <UiButton v-if="canRequestBudget && !requestUnderList" kind="secondary" size="sm" aria-haspopup="dialog" data-testid="project-request-budget" @click="requestOpen = true">{{ requestButtonLabel }}</UiButton>
          <UiButton v-if="canManage" kind="primary" size="sm" aria-haspopup="dialog" data-testid="project-manage-open" @click="openManage()">Manage</UiButton>
        </MoreMenu>
      </header>
      <ReportPrintHeader :facts="printFacts" :as-of="serverClock?.now ?? null" />

      <div class="space-y-4" data-close-out-scope>
        <p v-if="canManage && waitingForManager > 0 && !requestsOnPage" class="text-sm text-carbon" data-testid="project-requests-waiting">
          {{ waitingForManager }} budget request{{ waitingForManager === 1 ? '' : 's' }} waiting.
          <button type="button" class="font-semibold text-brand-harmony underline" @click="openManage('requests')">Review</button>
        </p>
        <ProjectCloseOut v-if="payload.project.ended" ref="closeOutRef" :code="code" @window="closeOutWindow = $event" @failed="closeOutFailed = $event" />
        <div v-if="payload.project.ended" class="print:hidden" data-testid="ended-month-toggle-row">
          <UiButton
            kind="secondary"
            size="sm"
            :aria-expanded="showMonth ? 'true' : 'false'"
            aria-controls="ended-month-view"
            data-testid="ended-month-toggle"
            @click="toggleMonthView"
          >
            {{ showMonth ? 'Hide the month view' : 'Show a month' }}
          </UiButton>
        </div>
        <p v-if="showMonth && !monthViewShown" class="text-sm text-carbon-3" role="status" data-testid="ended-month-loading">{{ monthViewWaitLine }}</p>
        <div v-if="monthViewShown" id="ended-month-view" class="space-y-4" data-testid="project-month-view">
          <ProjectChargebackView v-if="cbData" :block="cbData.chargeback" :window="cbData.window" :window-word="windowWord">
            <template #actions>
              <ExportCsvButton
                v-if="cbData.viewer.access === 'member'"
                :endpoint="`/api/v1/me/projects/${encodeURIComponent(code)}/team/export`"
                :params="windowQuery"
                :filename="exportFilename"
              />
            </template>
          </ProjectChargebackView>

          <template v-if="data">
            <BudgetEndAlert
              v-if="canManage && setup?.budget_end"
              :project-id="data.project.id"
              :project-name="data.project.display_name"
              :alert="setup.budget_end"
              @changed="onManaged"
            />
            <p v-if="data.velocity.is_flagged" class="rounded-lg border border-rag-amber/40 bg-rag-amber/10 px-4 py-2.5 text-sm text-carbon flex items-center justify-between gap-3 flex-wrap" data-testid="velocity-flag">
              <span>
                Spend is faster than usual: the last 7 settled days are {{ Math.round((data.velocity.delta_pct ?? 0) * 100) }}% above the 4-week average.
                <span v-if="data.team.change?.mover_sentence" data-testid="team-mover-sentence">{{ data.team.change.mover_sentence }}</span>
              </span>
              <AskAboutChange v-if="mover" :code="code" :teammate-id="mover.id" :name="mover.name" :window="askWindow" />
            </p>
            <GettingStarted
              v-if="canManage && setup?.getting_started"
              :strip="setup.getting_started"
              :project-name="data.project.display_name"
              @open-members="openManage('members')"
              @open-budget="openManage('budget')"
            />
            <ProjectOutlook
              :outlook="outlookState === 'ready' ? (outlook ?? null) : null"
              :state="outlookState"
              :base="workItemsBase"
              :can-manage="canManage"
              :m365-sessions="data.m365_sessions"
              :assigned-freshness="data.team.assigned_freshness ?? null"
              :period-word="windowWord"
              @retry="refreshOutlook?.()"
              @changed="onManaged"
              @budget="openManage('budget')"
            />
            <ProjectWorkItems :report="workItems" :base="workItemsBase" :failed="!!workItemsError" :window-query="workItemsQuery" @retry="refreshWorkItems()" />

            <ProjectPeople ref="peopleRef" :title="peopleTitle(data.team.member_count)" :rows="memberRows" :base="workItemsBase" :window-query="windowParams" :total="listTotals ? spendText : null" :rest-amount="data.team.rest ?? null">
              <template v-if="!data.velocity.is_flagged && data.team.change?.mover_sentence" #lead>
                <p class="flex items-center justify-between gap-3 flex-wrap text-[13px] text-carbon-2">
                  <span data-testid="team-mover-sentence">{{ data.team.change.mover_sentence }}</span>
                  <AskAboutChange v-if="mover" :code="code" :teammate-id="mover.id" :name="mover.name" :window="askWindow" />
                </p>
              </template>
              <li v-if="hiddenPeople > 0" class="py-2 text-sm text-carbon" data-testid="team-owner-aggregate-note">
                <span class="flex justify-between gap-3">
                  <span>{{ peopleCount(hiddenPeople) }}<template v-if="memberRows.length"> besides you</template></span>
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
                  {{ fmtUsd(memberIngestOnlyUsd) }} more can't be put on any project<template v-if="memberIngestOnlyTools.length"> ({{ memberIngestOnlyTools.join(', ') }})</template>.
                  <InfoDot label="About usage with no project">
                    <span data-testid="lane-excluded-non-additive">
                      These people's own totals on surfaces that carry no project tag. Company and Business Unit totals count it.
                      It appears in full on every project they're on, so don't add it up across projects.
                    </span>
                  </InfoDot>
                </p>
                <UiButton v-if="requestUnderList" class="mt-3" kind="secondary" size="sm" aria-haspopup="dialog" data-testid="project-request-budget" @click="requestOpen = true">{{ requestButtonLabel }}</UiButton>
              </template>
            </ProjectPeople>

            <ProjectAgents v-if="hasAgents && agentSection && !agentsError" :agents="agentSection" />
            <CopilotWhere :surfaces="data.copilot_surfaces" :repositories="data.copilot_by_repository" />
            <ProjectAssignmentsCard :key="data.project.id" :project-id="data.project.id" :early="assignmentsEarly" />
            <UseInRepo v-if="data.viewer.access === 'member' && !data.project.ended" :code="data.project.code" :name="data.project.display_name" />
          </template>
        </div>
      </div>

      <ProjectActionDrawer
        v-if="canRequestBudget"
        :open="requestOpen"
        title="Request more budget"
        :eyebrow="projectName"
        testid="project-request-drawer"
        @close="requestOpen = false"
      >
        <BudgetRequestCard
          :project-id="payload.project.id"
          :ended="payload.project.ended"
          :mine="myBudgetRequests"
          :requests-state="budgetRequestsState"
          :prefill="outlook?.budget_request_prefill ?? null"
          @changed="onManaged"
          @retry="retryBudgetRequests"
        />
      </ProjectActionDrawer>
      <ProjectActionDrawer
        v-if="canManage"
        :open="manageOpen"
        title="Manage this project"
        :eyebrow="projectName"
        testid="project-manage-drawer"
        @close="closeManage"
      >
        <ManagePanel
          v-model:tab="manageTab"
          :project-id="payload.project.id"
          :project-code="payload.project.code"
          :end-date="payload.project.end_date"
          :ended="payload.project.ended"
          :project-type="payload.project.type"
          :pursuit-outcome="payload.project.pursuit_outcome ?? null"
          :budget-allocation-id="payload.viewer.budget_allocation_id"
          :budget-topup-allocation-id="payload.viewer.budget_topup_allocation_id ?? null"
          :today-utc="todayIso"
          :pending-requests="pendingBudgetRequests"
          :requests-state="budgetRequestsState"
          @changed="onManaged"
          @retry="retryBudgetRequests"
        />
      </ProjectActionDrawer>
    </template>

    <template v-else-if="reportsPayload">
      <nav class="text-[12px] text-carbon-3 mb-2 flex items-center gap-1.5" data-testid="project-reports-crumb">
        <NuxtLink :to="reportsBackRoute" class="hover:text-brand-harmony hover:underline">Reports</NuxtLink>
        <span aria-hidden="true">›</span>
        <span class="text-carbon-1 font-semibold">{{ reportsPayload.project.display_name ?? reportsPayload.project.code }}</span>
      </nav>
      <p
        v-if="reportsPayload.scope?.src"
        class="text-[12px] text-carbon-3 mb-3"
        data-testid="project-reports-provenance"
      >
        from Reports · {{ reportsWindowWord }}
        <InfoDot label="What the drill carried">
          The entry scope and window ride the link and this page echoes them, so going back restores
          the report you came from exactly, even after a refresh or on a shared link.
        </InfoDot>
      </p>

      <header class="flex items-center gap-x-4 gap-y-2 flex-wrap mb-5">
        <div class="mr-auto min-w-0">
          <h1 class="text-[28px] leading-9 font-bold tracking-[-0.5px] m-0 text-carbon">
            {{ reportsPayload.project.display_name ?? reportsPayload.project.code }}<span class="text-[17px] font-normal text-carbon-2" data-testid="project-period"> · {{ periodWords(reportsPayload.window) }}</span>
          </h1>
          <p class="text-[12px] text-carbon-3 m-0" data-testid="project-sub">{{ reportsPayload.project.code }} · You see this through your report access.</p>
        </div>
        <LaneToggle v-model="shownLane" :captions="PROJECT_LENS_CAPTIONS" :show-caption="false" :show-qualifier="false" />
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
      <ReportPrintHeader :facts="printFacts" :as-of="serverClock?.now ?? null" />

      <div class="space-y-4">
        <ProjectChargebackView
          v-if="reportsCb"
          :block="reportsCb.chargeback"
          :window="reportsCb.window"
          :window-word="reportsWindowWord"
          :drill-target="contributorTarget"
        />

        <template v-if="reportsData">
          <ProjectOutlook
            :outlook="outlookState === 'ready' ? (outlook ?? null) : null"
            :state="outlookState"
            :base="workItemsBase"
            :period-word="reportsWindowWord"
            :assigned-freshness="reportsData.contribution.assigned_freshness ?? null"
            @retry="refreshOutlook?.()"
            @changed="onManaged"
          />
          <ProjectWorkItems :report="workItems" :base="workItemsBase" :failed="!!workItemsError" :window-query="workItemsQuery" @retry="refreshWorkItems()" />

          <ProjectPeople
            ref="peopleRef"
            data-testid="project-reports-contribution"
            :title="peopleTitle(reportsData.contribution.named.length + reportsData.contribution.remainder.members)"
            :rows="reportsRows"
            :base="workItemsBase"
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

          <ProjectAgents v-if="hasAgents && agentSection && !agentsError" :agents="agentSection" />
          <ProjectAssignmentsCard :key="reportsData.project.id" :project-id="reportsData.project.id" :early="assignmentsEarly" />
        </template>
      </div>
    </template>

    <ReportSkeleton v-else-if="reportsDepthEligible && reportsPending" :kpis="2" :rows="6" />

    <UiEmptyState
      v-else-if="notFound"
      headline="Project not found"
      sub="No project with this code among your current memberships."
    />
    <UiEmptyState
      v-else-if="error"
      headline="Couldn't load this project"
      sub="Something went wrong fetching the dashboard. Refresh to try again."
      data-testid="project-dashboard-error"
    />
    <ReportSkeleton v-else-if="pending" :kpis="4" :rows="6" />
  </div>
</template>
