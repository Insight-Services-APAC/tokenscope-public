<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { computed, nextTick, onMounted, ref, watch, watchEffect, type ComponentPublicInstance } from 'vue'
import { provideReportStateKeys, WINDOW_STATE_KEYS } from '../../composables/useReportState'
import { modelDisplay } from '../../composables/useModelDisplay'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import InfoDot from '../../components/ui/InfoDot.vue'
import { ADVISORY_INFO, advisorySentence } from '#shared/usage/advisory-copy'
import ScopeKpiTile from '../../components/reporting/ScopeKpiTile.vue'
import DateRangeControl from '../../components/reporting/DateRangeControl.vue'
import { monthEnd, monthWithin, type PeriodBounds } from '../../components/reporting/period-presets'
import { monthLabel } from '../../components/reporting/window-labels'
import CcHeaderNotes from '../../components/reporting/cost-centre/CcHeaderNotes.vue'
import ModelSplitPanel from '../../components/reporting/ModelSplitPanel.vue'
import ExportCsvButton from '../../components/reporting/ExportCsvButton.vue'
import PrintButton from '../../components/reporting/PrintButton.vue'
import ReportPrintHeader from '../../components/reporting/ReportPrintHeader.vue'
import { providePrintFacts } from '../../components/reporting/print-facts'
import LaneToggle from '../../components/reporting/LaneToggle.vue'
import ProjectChargebackView from '../../components/projects/ChargebackView.vue'
import DrillName from '../../components/reporting/DrillName.vue'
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
import ProjectSpendLines from '../../components/projects/ProjectSpendLines.vue'
import ProjectActionDrawer from '../../components/projects/ActionDrawer.vue'
import AssignedFreshnessNote from '../../components/projects/AssignedFreshnessNote.vue'
import ProjectAssignmentsCard from '../../components/projects/ProjectAssignmentsCard.vue'
import type { EarlyProjectAssignments, ProjectAssignmentsResp } from '../../components/projects/project-assignments'
import { closeOnFillingDay } from '../../utils/spark-filling'
import { codexUsdText, lowerBoundPctText } from '../../components/ai-budget/view-state'
import BrokenDownBar, { type BrokenDownSegment } from '../../components/usage/BrokenDownBar.vue'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import { focusTarget } from '../../composables/useModalA11y'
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
import {
  budgetPace,
  budgetPaceKind,
  budgetPaceLabel,
} from '../../composables/useRagState'
import { modelBucketKind, modelRowLabel } from '#shared/reports/model-attribution'
import { seriesColor } from '../../composables/useChartScale'
import type { DriverRow, ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type {
  MeProjectChargebackResponse,
  ReportsProjectChargebackResponse,
} from '#shared/reports/project-chargeback'
import { PROJECT_LENS_COPY, type SpendLens } from '#shared/usage/lens'
import { assignmentWho, peopleCount } from '#shared/usage/assignment-label'
import { SMALL_GROUP_MIN } from '#shared/schemas/usage-assignment'
import type {
  ActivitySlice,
  MemberContribution,
  ModelDaySpend,
  ProjectModelRow,
  VelocityState,
} from '#shared/schemas/usage'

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
  // why(invariant): present only when the agent run cost source is on and the project has linked agents.
  agent?: {
    cost_usd: string
    daily: { day: string; cost_usd: string }[]
    still_filling: string[]
    filling_estimate_usd: string
  }
  m365_sessions?: Array<{
    day: string
    credits: number
    usd: number | null
    firstAt: string | null
    lastAt: string | null
    activity: string | null
  }>
  velocity: VelocityState
  series_by_model: ModelDaySpend[]
  burn: {
    window_days: number
    from: string
    settled_to: string
    to: string
    series_by_model: ModelDaySpend[]
    advisory_cost_usd: string | null
    advisory_uncovered_days: number
    advisory_basis: string
  }
  mix: {
    by_model: ProjectModelRow[]
    by_activity: ActivitySlice[]
  }
  hero: {
    active_members: number
    assigned_members: number
    deltas: {
      basis: string
      compare_days?: number | null
      pace_days?: number | null
      empty_reason: string | null
      spend_pct: number | null
      burn_pct: number | null
      active_members_abs: number | null
      untagged_pct: number | null
    }
  }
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
    concentration_top2_share: number | null
    assigned: {
      assignment_id: string
      units: string[]
      named_count: number
      covered_count: number
      from_day: string
      to_day: string | null
      people: number
      cost_usd: string | null
    }[]
    assigned_other?: { assignments: number; cost_usd: string } | null
    assigned_usd: string
    assigned_people: number
    assigned_freshness?: AssignedFreshness | null
  }
  copilot_by_repository: { bound_repositories: number; lines: { month: string; repository: string; cost_usd: string }[] }
  copilot_surfaces?: { surface: string; label: string; cost_usd: string }[] | null
  untagged_pressure: { conversations: number; cost_usd: string; tokens: number }
  page_freshness: { aggregate_minutes_ago: number | null }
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

//
provideReportStateKeys(WINDOW_STATE_KEYS)
const rs = useReportState()
const burnWindowDays = ref<30 | 90>(30)
const windowQuery = computed(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
  window: burnWindowDays.value,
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
// why(invariant): the server's member outlook stands until the browser reads one of its own (a budget change, a retry), only on the member view and the window it was read for; another window shows loading until its own outlook arrives.
const outlook = computed<ProjectOutlookResponse | null>(() => {
  if (outlookLive.value) return outlookLive.value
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
// why(invariant): with agent run cost on the page the model split measures against the people's attributed spend and says so, because the page total also holds money no model explains; without it the wording is what it was.
const modelBaseWord = computed(() => (hasAgents.value || data.value?.agent != null ? "people's attributed spend" : undefined))
// why(invariant): the every-agent panel is read again when the page's month changes, so it never shows another month than the page.
watch(() => rs.month.value, () => { if (hasAgents.value) void refreshAgents() })
async function onManaged() {
  // why(invariant): a budget change moves the monthly budget line in the agents section too, so it is read again whenever agents are linked.
  forgetCloseOut()
  await Promise.all([refreshProject?.(), refreshBudgetRequests?.(), refreshOutlook?.(), hasAgents.value ? refreshAgents() : undefined, closeOutRef.value?.refresh(), canManage.value ? refreshSetup?.() : undefined])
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
const manageBtn = ref<ComponentPublicInstance | null>(null)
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
  () => [wantsManage.value, canManage.value, manageBtn.value] as const,
  ([wants, can, btn]) => {
    if (!wants || !can || !btn || manageOpen.value) return
    focusTarget(btn)?.focus()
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
  const next = document.querySelector<HTMLElement>('[data-testid="project-request-budget"], [data-testid="project-manage-open"]')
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
    burn_per_day_usd: string | null
    dollars_incomplete?: string
    lower_bound?: true
    agent_cost_usd?: string
  }
  mix: { by_model: ProjectModelRow[] }
  contribution: {
    named: {
      teammate_id: string
      display_name: string
      cost_usd: string
      is_active: boolean
      can_drill?: boolean
    }[]
    remainder: { members: number; label: string; cost_usd: string }
    assigned: {
      assignment_id: string
      units: string[]
      named_count: number
      covered_count: number
      from_day: string
      to_day: string | null
      people: number
      cost_usd: string | null
    }[]
    assigned_usd: string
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

const reportsMixTotalUsd = computed(() =>
  (reportsData.value?.mix.by_model ?? []).reduce((a, m) => a + Number(m.cost_usd), 0),
)
const reportsPanelRows = computed<DriverRow[] | null>(() => {
  if (!reportsData.value) return null
  return reportsData.value.mix.by_model.map((m) => ({
    key: m.key,
    label: modelRowLabel(m.key, m.label),
    usd: Number(m.cost_usd),
    sharePct: reportsMixTotalUsd.value > 0 ? Number(m.cost_usd) / reportsMixTotalUsd.value : 0,
    spendClass: 'indicative' as const,
    ...(m.note ? { note: m.note } : {}),
    ...(m.gap_reason ? { gap_reason: m.gap_reason as DriverRow['gap_reason'] } : {}),
  }))
})
const reportsBarMax = computed(() => {
  const c = reportsData.value?.contribution
  if (!c) return 0
  return Math.max(
    0,
    ...c.named.map((r) => Number(r.cost_usd)),
    Number(c.remainder.cost_usd),
    Number(c.assigned_usd),
  )
})
function reportsBarWidth(usd: number): string {
  return reportsBarMax.value > 0 ? `${Math.min(100, (usd / reportsBarMax.value) * 100).toFixed(1)}%` : '0%'
}
const reportsWindowWord = computed(() => {
  const w = reportsPayload.value?.window
  if (!w) return ''
  return w.is_month && w.month ? monthWordOf(w.month) : `${w.from} → ${w.to}`
})

const reportsPace = computed(() => {
  const d = reportsData.value
  if (!d?.window.is_month) return null
  if (d.budget.dollars_incomplete || d.budget.lower_bound) return null
  return budgetPace(
    Number(d.budget.window_cost_usd),
    Number(d.budget.allocation_usd),
    d.window.days_elapsed,
    d.window.days_in_window,
  )
})

const { clock: serverClock } = useServerClock()

// why(invariant): on an ended project the close-out is the page; the month view (current-month untagged pressure, forecast, team change) sits behind one control, closed by default, so no figure for a period after the end shows unless the reader asks (issue 986).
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
const windowNoun = computed(() => {
  const w = data.value?.window
  const t = todayIso.value
  if (!w || !t) return 'this window'
  if (w.is_month && w.month === t.slice(0, 7)) return 'this month'
  return 'in this window'
})
const spendUsd = computed(() => Number(data.value?.budget.window_cost_usd ?? 0))
// why(invariant): a total that leaves out usage with no price is a lower bound: it reads "at least", and no pace is stated from it.
const lowerBound = computed(() => data.value?.budget.lower_bound === true)
const spendText = computed(() => codexUsdText(spendUsd.value, lowerBound.value))
const allocationUsd = computed(() => Number(data.value?.budget.allocation_usd ?? 0))
// why(invariant): agent days still filling count in the pace badge at the outlook's own estimate (the agents' delivered pace), so a filling day is valued as the outlook values it, never as zero; the KPI figure itself stays the actual spend.
const fillingEstimateUsd = computed(() => Number(data.value?.agent?.filling_estimate_usd ?? 0))
const pace = computed(() => {
  const w = data.value?.window
  if (!w?.is_month) return null
  if (data.value?.budget.dollars_incomplete || lowerBound.value) return null
  return budgetPace(spendUsd.value + fillingEstimateUsd.value, allocationUsd.value, w.days_elapsed, w.days_in_window)
})
// why(invariant): an agent run cost gap makes the total a lower bound, so no budget percentage or pace is stated from it; the Microsoft note alone leaves them as they were.
const agentGap = computed(() => !!data.value?.budget.agent_incomplete)
const usedPct = computed(() =>
  allocationUsd.value > 0 && !agentGap.value ? Math.round((spendUsd.value / allocationUsd.value) * 100) : null,
)
const leadSub = computed(() => {
  const w = data.value?.window
  if (!w) return undefined
  if (!(allocationUsd.value > 0)) return 'no budget set'
  if (!w.is_month) return `of ${fmtUsd(allocationUsd.value)} a month. Pace is shown for whole months only.`
  if (agentGap.value) return `of ${fmtUsd(allocationUsd.value)}. The total is incomplete, so no budget status is shown.`
  if (lowerBound.value) return `${lowerBoundPctText(spendUsd.value, allocationUsd.value)} of ${fmtUsd(allocationUsd.value)}`
  return `${usedPct.value}% of ${fmtUsd(allocationUsd.value)}`
})

const elapsedDays = computed(() => Math.max(1, data.value?.window.days_elapsed ?? 1))
const burnPerDay = computed(() => spendUsd.value / elapsedDays.value)

const dailyTotals = computed<{ data: number[]; partial: boolean }>(() => {
  const w = data.value?.window
  const burn = data.value?.burn
  if (!w || !burn) return { data: [], partial: false }
  const byDay = new Map<string, number>()
  for (const r of data.value?.series_by_model ?? []) {
    byDay.set(r.day, (byDay.get(r.day) ?? 0) + Number(r.cost_usd))
  }
  // why(invariant): the agents' run cost joins the daily totals here, not the per-model rows, so an agent-only project draws its real line and the model charts stay people's usage.
  for (const r of data.value?.agent?.daily ?? []) byDay.set(r.day, (byDay.get(r.day) ?? 0) + Number(r.cost_usd))
  const start = Date.parse(`${w.from}T00:00:00Z`)
  const edge = burn.settled_to < w.to ? burn.settled_to : w.to
  const settledCount = Math.min(
    w.days_elapsed,
    Math.floor((Date.parse(`${edge}T00:00:00Z`) - start) / 86_400_000) + 1,
  )
  const series = Array.from({ length: Math.max(0, settledCount) }, (_, i) => {
    const day = new Date(start + i * 86_400_000).toISOString().slice(0, 10)
    return byDay.get(day) ?? 0
  })
  // why(invariant): a still-filling agent day is drawn partial and never as a dip: the line stops at the last full day and the first filling day closes it as the one partial point.
  const closed = closeOnFillingDay(series, w.from, data.value?.agent?.still_filling ?? [], edge, byDay)
  if (closed) return closed
  const todayUsd = burn.to > edge && burn.to <= w.to ? byDay.get(burn.to) : undefined
  if (todayUsd === undefined) return { data: series, partial: false }
  return { data: [...series, todayUsd], partial: true }
})

const sparkSpan = computed(() =>
  data.value?.window.is_month ? data.value.window.days_in_window : undefined,
)

function moneyDelta(pct: number | null | undefined) {
  const reason = data.value?.hero.deltas.empty_reason
  if (pct == null) {
    return { label: undefined, trend: undefined, empty: reason ?? 'too early to compare' }
  }
  return {
    label: fmtPct(Math.abs(pct)),
    trend: pct === 0 ? ('flat' as const) : pct > 0 ? ('up' as const) : ('down' as const),
    empty: undefined,
  }
}
const spendDelta = computed(() => moneyDelta(data.value?.hero.deltas.spend_pct))
// why(invariant): the spend, member and untagged tiles and the team table compare the first N settled UTC days of each month and say so.
function settledDaysWords(n: number | null | undefined): string | null {
  return n ? `first ${n} settled ${n === 1 ? 'day' : 'days'} of each month` : null
}
const deltaBasis = computed(() => {
  const d = data.value?.hero.deltas
  if (!d) return undefined
  const days = settledDaysWords(d.compare_days)
  return days ? `${d.basis}, ${days}` : d.basis
})
const BURN_DELTA_WITHHELD = 'Changes by the same amount as spend, because both periods have the same number of days.'
// why(invariant): only when no settled day exists do active people and untagged spend compare the month to date with the first N days of last month (the pace window); otherwise they share the spend tile's settled-day basis.
const paceBasis = computed(() => {
  const d = data.value?.hero.deltas
  if (!d) return undefined
  const n = d.pace_days
  return n ? `${d.basis}: month to date against its first ${n} ${n === 1 ? 'day' : 'days'}` : deltaBasis.value
})
const untaggedDelta = computed(() => moneyDelta(data.value?.hero.deltas.untagged_pct))
const membersDelta = computed(() => {
  const d = data.value?.hero.deltas.active_members_abs
  const reason = data.value?.hero.deltas.empty_reason
  if (d == null) return { label: undefined, trend: undefined, empty: reason ?? 'too early to compare' }
  if (d === 0) return { label: 'no change', trend: 'flat' as const, empty: undefined }
  return { label: String(Math.abs(d)), trend: d > 0 ? ('up' as const) : ('down' as const), empty: undefined }
})

const modelKeyOrder = computed(() => data.value?.mix.by_model.map((m) => m.label) ?? [])
const burnRemainderKeys = computed(() =>
  (data.value?.mix.by_model ?? [])
    .filter((m) => modelBucketKind(m.key) !== 'model')
    .map((m) => m.label),
)
const stackedRows = computed(() =>
  (data.value?.burn?.series_by_model ?? []).map((r) => ({
    day: r.day,
    key: r.model,
    value: Number(r.cost_usd),
  })),
)
const burnBlock = computed(() => data.value?.burn ?? null)
const stackEndDay = computed<string | null>(() => burnBlock.value?.settled_to ?? null)
const stackWindowDays = computed(() => burnBlock.value?.window_days ?? burnWindowDays.value)
const partialDay = computed<string | null>(() => burnBlock.value?.to ?? null)
const burnAdvisoryUsd = computed<number | null>(() => {
  const raw = burnBlock.value?.advisory_cost_usd
  return raw == null ? null : Number(raw)
})
const burnAdvisoryUnavailable = computed(
  () => burnBlock.value != null && burnBlock.value.advisory_cost_usd == null,
)
const burnAdvisoryUncoveredDays = computed(
  () => burnBlock.value?.advisory_uncovered_days ?? 0,
)
const ADVISORY_BASIS_NOTE: Record<string, string> = {
  'otel-aggregate-all-identities':
    'Counted from the telemetry summary, which does not record who each session belongs to. It covers everyone on this project, including devices not yet confirmed to a person, so it is not part of the bars above.',
}
const burnAdvisoryNote = computed(() =>
  burnBlock.value ? (ADVISORY_BASIS_NOTE[burnBlock.value.advisory_basis] ?? null) : null,
)

const mixTotalUsd = computed(() =>
  (data.value?.mix.by_model ?? []).reduce((a, m) => a + Number(m.cost_usd), 0),
)
const panelRows = computed<DriverRow[] | null>(() => {
  if (!data.value) return null
  return data.value.mix.by_model.map((m) => ({
    key: m.key,
    label: modelRowLabel(m.key, m.label),
    usd: Number(m.cost_usd),
    sharePct: mixTotalUsd.value > 0 ? Number(m.cost_usd) / mixTotalUsd.value : 0,
    spendClass: 'indicative' as const,
    ...(m.note ? { note: m.note } : {}),
    ...(m.gap_reason ? { gap_reason: m.gap_reason as DriverRow['gap_reason'] } : {}),
  }))
})

const activityTotalUsd = computed(() =>
  (data.value?.mix.by_activity ?? []).reduce((a, s) => a + Number(s.cost_usd), 0),
)
// why(invariant): one chosen activity filters the "What makes up this spend" list; a click on the Activity mix sets it, a second click clears it.
const spendActivity = ref<string | null>(null)
function pickActivity(label: string) {
  spendActivity.value = spendActivity.value === label ? null : label
}
const activitySegments = computed(() =>
  (data.value?.mix.by_activity ?? []).map((s, i) => ({
    label: s.activity ?? 'untagged',
    usd: Number(s.cost_usd),
    pct: activityTotalUsd.value > 0 ? Number(s.cost_usd) / activityTotalUsd.value : 0,
    color: seriesColor(i),
  })),
)

const teamTotalUsd = computed(
  () =>
    (data.value?.team.members ?? []).reduce((a, m) => a + Number(m.cost_usd), 0) +
    Number(data.value?.team.assigned_usd ?? 0),
)
function sharePctOf(usd: number): number {
  return teamTotalUsd.value > 0 ? Math.round((usd / teamTotalUsd.value) * 100) : 0
}
type TeamSort = 'cost' | 'change'
const teamSort = ref<TeamSort>('cost')
const changeOf = (m: MemberContribution) => data.value?.team.change?.members[m.teammate_id] ?? null
// why(invariant): sorted by the dollars added, largest rise first, so a person with no earlier spend (no percentage) still ranks by what they added.
const sortedMembers = computed(() => {
  const list = [...(data.value?.team.members ?? [])]
  if (teamSort.value === 'cost') return list
  const key = (m: MemberContribution) => Number(changeOf(m)?.change_usd ?? 0)
  return list.sort((a, b) => key(b) - key(a) || Number(b.cost_usd) - Number(a.cost_usd))
})
function changeWords(m: MemberContribution): string {
  const c = changeOf(m)
  if (!c) return ''
  if (c.change_pct === null) return Number(c.current_usd) > 0 ? 'new' : '–'
  return `${c.change_pct > 0 ? '+' : ''}${Math.round(c.change_pct)}%`
}
function memberSharePct(m: MemberContribution): number {
  return sharePctOf(Number(m.cost_usd))
}
function assignmentDays(a: { from_day: string; to_day: string | null }): string {
  return a.to_day
    ? `${fmtUtcDay(a.from_day)} to ${fmtUtcDay(a.to_day, { year: true })}`
    : `from ${fmtUtcDay(a.from_day, { year: true })}`
}
const concentrationPct = computed(() => {
  const c = data.value?.team.concentration_top2_share
  return c == null ? null : Math.round(c * 100)
})
const exportFilename = computed(() => {
  const w = payload.value?.window
  const stamp = w?.is_month ? w.month : w ? `${w.from}_${w.to}` : (todayIso.value?.slice(0, 7) ?? 'window')
  const lens = echoedLane.value === 'chargeback' ? '-chargeback' : ''
  return `tokenscope-project-${code.value}-team${lens}-${stamp}.csv`
})

const aggregateAge = computed(() => {
  const m = data.value?.page_freshness.aggregate_minutes_ago
  if (m == null) return null
  if (m < 60) return `${Math.round(m)} min`
  if (m < 60 * 48) return `${Math.round(m / 60)} h`
  return `${Math.round(m / 1440)} d`
})

const reconciledUsd = computed(() => Number(data.value?.lane_coverage.reconciled_usd ?? 0))
const assignedUsd = computed(() => Number(data.value?.lane_coverage.assigned_usd ?? 0))
// why(invariant): the agents' run cost is its own segment, never part of what the people placed themselves; with no agent cost the two segments are what they always were. A credit (agent cost at or below zero) draws no segment and is not taken off the people's, so the segments always foot to the total the bar shows.
function placedBySegments(totalUsd: number, assigned: number, assignedPeople: number, ownPeople: number | null, agentCostUsd = 0): BrokenDownSegment[] {
  const agentUsd = agentCostUsd > 0 ? agentCostUsd : 0
  const agents: BrokenDownSegment[] = agentUsd > 0 ? [{ key: 'agents', label: "Agents' run cost", usd: agentUsd, colour: 'var(--brand-zeal)' }] : []
  return [
    {
      key: 'own',
      label: 'Placed by the people themselves',
      usd: Math.max(totalUsd - assigned - agentUsd, 0),
      colour: 'var(--brand-harmony)',
      ...(ownPeople != null && ownPeople > 0 ? { detail: peopleCount(ownPeople) } : {}),
    },
    {
      key: 'assigned',
      label: 'Assigned',
      usd: assigned,
      colour: 'var(--brand-harmony-lite)',
      detail: peopleCount(assignedPeople),
    },
    ...agents,
  ]
}
const placedBy = computed(() => {
  const d = data.value
  if (!d) return []
  const own = d.team.members.length > 0 ? d.team.members.filter((m) => Number(m.cost_usd) > 0).length : null
  return placedBySegments(spendUsd.value, assignedUsd.value, d.lane_coverage.assigned_people, own, Number(d.budget.agent_cost_usd ?? 0))
})
const reportsPlacedBy = computed(() => {
  const r = reportsData.value
  if (!r) return []
  return placedBySegments(
    Number(r.budget.window_cost_usd),
    Number(r.contribution.assigned_usd),
    r.contribution.assigned_people,
    null,
    Number(r.budget.agent_cost_usd ?? 0),
  )
})
function showAssignedNote(f: AssignedFreshness | null | undefined, assigned: number): boolean {
  if (!f) return false
  return assigned > 0 || f.state !== 'current'
}
const assignedNote = computed(() => showAssignedNote(data.value?.team.assigned_freshness, assignedUsd.value))
const reportsAssignedNote = computed(() =>
  showAssignedNote(
    reportsData.value?.contribution.assigned_freshness,
    Number(reportsData.value?.contribution.assigned_usd ?? 0),
  ),
)
const memberIngestOnlyUsd = computed(() =>
  Number(data.value?.lane_coverage.member_ingest_only_usd ?? 0),
)
const memberIngestOnlyTools = computed(
  () => data.value?.lane_coverage.member_ingest_only_tools ?? [],
)
</script>

<template>
  <div v-if="session" ref="dashboardEl" tabindex="-1" class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20 outline-none" data-testid="project-dashboard">
    <template v-if="payload">
      <UiPageHead
        eyebrow="My projects"
        :title="payload.project.display_name ?? payload.project.code"
        :sub="`${payload.project.code} · ${payload.project.type}${payload.project.wbs_code ? ` · WBS ${payload.project.wbs_code}` : ''}${payload.project.ended ? ' · ended' : payload.project.end_date ? ` · ends ${payload.project.end_date.slice(0, 10)}` : ''}`"
        :crumbs="['My projects', payload.project.code]"
      >
        <template #actions>
          <div id="manage" class="flex items-center gap-3 flex-wrap print:[&_button]:hidden print:[&_a]:hidden">
            <UiBadge v-if="data?.velocity.is_flagged" kind="rag-amber" data-testid="velocity-flag">
              last 7 settled days {{ Math.round((data.velocity.delta_pct ?? 0) * 100) }}% above the 4-week average
            </UiBadge>
            <UiButton
              v-if="canRequestBudget"
              kind="secondary"
              aria-haspopup="dialog"
              data-testid="project-request-budget"
              @click="requestOpen = true"
            >
              {{ requestButtonLabel }}
            </UiButton>
            <UiButton
              v-if="canManage"
              ref="manageBtn"
              kind="primary"
              aria-haspopup="dialog"
              data-testid="project-manage-open"
              @click="openManage()"
            >
              Manage
              <span
                v-if="waitingForManager > 0"
                class="ml-1.5 inline-flex items-center justify-center min-w-5 h-5 px-1.5 rounded-full bg-white text-brand-harmony text-[11px] font-bold"
                data-testid="project-manage-count"
              >{{ waitingForManager }}<span class="sr-only"> budget request{{ waitingForManager === 1 ? '' : 's' }} waiting</span></span>
            </UiButton>
          </div>
        </template>
      </UiPageHead>
      <ReportPrintHeader :facts="printFacts" :as-of="serverClock?.now ?? null" />

      <div class="space-y-5" data-close-out-scope>
        <ProjectCloseOut v-if="payload?.project.ended" ref="closeOutRef" :code="code" @window="closeOutWindow = $event" @failed="closeOutFailed = $event" />
        <div v-if="payload?.project.ended" class="print:hidden" data-testid="ended-month-toggle-row">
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
          <span class="ml-2 text-[12px] text-carbon-3">The close-out above covers the project's whole life; a month view shows one month inside it.</span>
        </div>
        <p v-if="showMonth && !monthViewShown" class="text-sm text-carbon-3" role="status" data-testid="ended-month-loading">{{ monthViewWaitLine }}</p>
        <div v-if="monthViewShown" id="ended-month-view" class="space-y-5" data-testid="project-month-view">
        <div class="flex items-start gap-3 flex-wrap print:hidden">
          <DateRangeControl :bounds="usableBounds" />
          <LaneToggle v-model="shownLane" :captions="PROJECT_LENS_CAPTIONS" />
          <div class="ml-auto"><PrintButton /></div>
        </div>

        <div v-if="data" class="flex items-center gap-2 flex-wrap">
          <UiBadge kind="neutral" data-testid="proj-lane-pill">Attributed usage</UiBadge>
          <InfoDot label="About this page's lane">
            Attributed usage. Every figure follows the selected window and is live off
            attributed usage; the velocity flag alone comes from the cron-refreshed
            rollup<template v-if="aggregateAge">, last refreshed {{ aggregateAge }} ago</template>.
            Switch to Chargeback for this project's share of the bill.
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
          </InfoDot>
          <CcHeaderNotes
            :provider-states="data.providerStates"
            :coverage="data.coverage"
            lane="usage"
          />
        </div>
        <div v-else class="flex items-center gap-2 flex-wrap">
          <UiBadge kind="neutral" data-testid="proj-lane-pill">Chargeback</UiBadge>
          <InfoDot label="About this page's lane">
            {{ PROJECT_LENS_COPY.chargeback.caption }} Budgets and allocations still read
            attributed usage.
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
          </InfoDot>
        </div>

        <ProjectChargebackView
          v-if="cbData"
          :block="cbData.chargeback"
          :window="cbData.window"
          :window-word="windowWord"
        >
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
          @retry="refreshOutlook?.()"
          @changed="onManaged"
        />
        <ProjectAgents v-if="hasAgents && agentSection && !agentsError" :agents="agentSection" />
        <ProjectWorkItems :report="workItems" :base="workItemsBase" :failed="!!workItemsError" :window-query="workItemsQuery" @retry="refreshWorkItems()" />
        <section data-testid="project-hero-band">
          <div class="flex items-baseline gap-3 flex-wrap border-b border-calm-2 pb-3 mb-4">
            <span class="text-[17px] font-extrabold text-carbon">{{ windowWord }}</span>
            <span
              class="text-[22px] font-extrabold text-carbon tracking-[-0.02em]"
              style="font-variant-numeric: tabular-nums"
              data-testid="project-hero-total"
            >{{ spendText }}</span>
            <span
              v-if="data.budget.dollars_incomplete"
              class="text-[12px] font-semibold text-rag-amber"
              data-testid="project-hero-incomplete"
            >{{ data.budget.dollars_incomplete }}</span>
            <span class="text-[12.5px] text-carbon-2">
              {{ PROJECT_LENS_COPY.usage.basis }}<template v-if="data.window.is_month">
                · day {{ data.window.days_elapsed }} of {{ data.window.days_in_window }}</template>
            </span>
            <AssignedFreshnessNote
              v-if="assignedNote"
              :freshness="data.team.assigned_freshness ?? null"
              what="total"
              data-testid="project-hero-assigned-freshness"
            />
          </div>
          <div v-if="data.m365_sessions?.length" class="mb-4 max-w-[560px]" data-testid="project-m365-sessions">
            <div class="flex items-center gap-2 text-[12px] font-semibold text-carbon-2 mb-1">
              <span class="inline-block w-2 h-2 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
              Top Microsoft 365 Copilot sessions
            </div>
            <ul class="text-[12.5px] text-carbon-2 tabular-nums space-y-0.5">
              <li v-for="(s, i) in data.m365_sessions" :key="i" :data-testid="`project-m365-session-${i}`">
                {{ s.day }} ·
                <template v-if="s.firstAt">{{ s.firstAt.slice(11, 16) }}<template v-if="s.lastAt"> to {{ s.lastAt.slice(11, 16) }}</template> UTC</template>
                <template v-else>time not reported</template>
                · {{ Math.round(s.credits).toLocaleString('en-US') }} credits
                · <template v-if="s.usd !== null">{{ fmtUsd(s.usd) }} (estimated)</template><template v-else>dollars not priced</template>
              </li>
            </ul>
          </div>
          <div v-if="assignedUsd > 0" class="mb-4 max-w-[560px]" data-testid="project-placed-by">
            <BrokenDownBar
              :segments="placedBy"
              :total="spendUsd"
              :label="`${data.project.display_name}: who placed this usage`"
            />
          </div>

          <div class="kpi-row">
            <ScopeKpiTile
              label="Spend vs budget"
              :value="spendText"
              :sub="leadSub"
              :delta-label="spendDelta.label"
              :delta-trend="spendDelta.trend"
              :delta-basis="spendDelta.label ? deltaBasis : undefined"
              :delta-empty="spendDelta.empty"
              :spark="dailyTotals.data"
              :spark-span="sparkSpan"
              :spark-partial="dailyTotals.partial"
              emphasis
              data-testid="tile-spend-vs-budget"
            >
              <template #sub-badge>
                <UiBadge v-if="pace" :kind="budgetPaceKind(pace)" data-testid="proj-pace-pill">
                  {{ budgetPaceLabel(pace) }}
                </UiBadge>
              </template>
              <template #footer>
                <p
                  v-if="reconciledUsd > 0"
                  class="text-[11px] text-carbon-3"
                  data-testid="proj-reconciled-share"
                  title="Reconciled from provider usage rather than emitted telemetry. Counted in full; its measured model split is in the model rows."
                >
                  incl. {{ fmtUsd(data.lane_coverage.reconciled_usd) }} reconciled from provider usage
                </p>
                <p
                  v-if="assignedUsd > 0"
                  class="text-[11px] text-carbon-3"
                  data-testid="proj-assigned-share"
                >
                  incl. {{ fmtUsd(data.lane_coverage.assigned_usd) }} assigned usage from
                  {{ peopleCount(data.lane_coverage.assigned_people) }}
                </p>
                <p v-if="assignedNote" data-testid="proj-assigned-freshness">
                  <AssignedFreshnessNote :freshness="data.team.assigned_freshness ?? null" what="total" />
                </p>
              </template>
            </ScopeKpiTile>

            <ScopeKpiTile
              label="Burn / day"
              :value="codexUsdText(burnPerDay, lowerBound)"
              :sub="`mean over ${data.window.days_elapsed} elapsed day${data.window.days_elapsed === 1 ? '' : 's'}`"
              :delta-empty="BURN_DELTA_WITHHELD"
              :spark="dailyTotals.data"
              :spark-span="sparkSpan"
              :spark-partial="dailyTotals.partial"
              data-testid="tile-burn-per-day"
            />

            <ScopeKpiTile
              label="Active members"
              :value="String(data.hero.active_members)"
              :sub="`of ${data.hero.assigned_members} members emitted ${windowNoun}`"
              :delta-label="membersDelta.label"
              :delta-trend="membersDelta.trend"
              :delta-basis="membersDelta.label ? paceBasis : undefined"
              :delta-empty="membersDelta.empty"
              data-testid="tile-active-members"
            />

            <ScopeKpiTile
              label="Untagged pressure"
              :value="fmtUsd(data.untagged_pressure.cost_usd)"
              :sub="`${data.untagged_pressure.conversations} session${data.untagged_pressure.conversations === 1 ? '' : 's'} by members may belong here`"
              :delta-label="untaggedDelta.label"
              :delta-trend="untaggedDelta.trend"
              :delta-basis="untaggedDelta.label ? paceBasis : undefined"
              :delta-empty="untaggedDelta.empty"
              data-testid="tile-untagged-pressure"
            />
          </div>
        </section>

        <UiCard data-testid="burn-card">
          <div class="flex items-center justify-between mb-2">
            <UiEyebrow>
              Daily burn · stacked by model · trailing {{ stackWindowDays }}d
              <InfoDot label="About the daily burn window">
                Rolls with the days, whatever month is chosen above.
                <NuxtLink to="/help#utc-days" class="underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
              </InfoDot>
            </UiEyebrow>
            <UsageWindowToggle v-model="burnWindowDays" />
          </div>
          <ChartsStackedBars
            v-if="stackEndDay"
            :rows="stackedRows"
            :key-order="modelKeyOrder"
            :label-for="(k) => modelDisplay(k).label"
            :window-days="stackWindowDays"
            :end-day="stackEndDay"
            :partial-day="partialDay"
            :remainder-keys="burnRemainderKeys"
            :height="150"
            offer-table
          />
          <p
            v-if="burnAdvisoryUsd != null && burnAdvisoryUsd > 0"
            class="text-[10px] text-carbon-3 mt-1 text-right"
            data-testid="burn-advisory"
            :title="burnAdvisoryNote ?? undefined"
          >
            <template v-if="burnAdvisoryUncoveredDays > 0">
              {{ fmtUsd(burnAdvisoryUsd) }} counted as indicative, but not across the whole of the
              last {{ stackWindowDays }} days: the rollup has no row for
              {{ burnAdvisoryUncoveredDays }} spending
              {{ burnAdvisoryUncoveredDays === 1 ? 'day' : 'days' }} in this window
            </template>
            <template v-else>
              {{ advisorySentence(fmtUsd(burnAdvisoryUsd), `the last ${stackWindowDays} days`) }}
              <InfoDot label="About indicative usage">{{ ADVISORY_INFO }} <NuxtLink to="/help#estimated-figures" class="underline" data-testid="help-link-estimated">How estimated figures work</NuxtLink></InfoDot>
            </template>
          </p>
          <p
            v-else-if="burnAdvisoryUnavailable"
            class="text-[10px] text-carbon-3 italic mt-1 text-right"
            data-testid="burn-advisory-unavailable"
          >
            Advisory (telemetry-only) spend isn't available for this window: the summary has
            no row for it yet. Not zero: unmeasured.
          </p>
        </UiCard>

        <UiCard data-testid="proj-top-models">
          <div class="flex items-center justify-between mb-1">
            <UiEyebrow>Top models</UiEyebrow>
            <span class="text-[11px] text-carbon-3">ranked by attributed cost · this window</span>
          </div>
          <ModelSplitPanel :rows="panelRows" :denominator-usd="mixTotalUsd" :top-n="10" :denominator-word="modelBaseWord" />
        </UiCard>

        <UiCard v-if="activitySegments.length" data-testid="proj-activity-strip">
          <UiEyebrow>Activity mix</UiEyebrow>
          <div class="flex h-[14px] rounded overflow-hidden bg-calm-2 mt-3" aria-hidden="true">
            <span
              v-for="s in activitySegments"
              :key="s.label"
              class="block h-full"
              :style="{ width: `${(s.pct * 100).toFixed(1)}%`, background: s.color }"
              :title="`${s.label}: ${fmtUsd(s.usd)}`"
            />
          </div>
          <div class="flex flex-wrap gap-x-4 gap-y-1 mt-2">
            <button
              v-for="s in activitySegments"
              :key="s.label"
              type="button"
              class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2 hover:underline"
              :class="spendActivity === (s.label === 'untagged' ? 'No activity' : s.label) ? 'font-bold underline' : ''"
              :aria-pressed="spendActivity === (s.label === 'untagged' ? 'No activity' : s.label)"
              :data-testid="`activity-seg-${s.label}`"
              @click="pickActivity(s.label === 'untagged' ? 'No activity' : s.label)"
            >
              <span class="inline-block w-2 h-2 rounded-sm" :style="{ background: s.color }" aria-hidden="true" />
              {{ s.label }} · {{ fmtUsd(s.usd) }} · {{ Math.round(s.pct * 100) }}%
            </button>
          </div>
        </UiCard>

        <ProjectSpendLines
          v-model:activity="spendActivity"
          :base="`/api/v1/me/projects/${encodeURIComponent(code)}`"
          :window-query="windowQuery"
          viewer="self"
        />

        <UseInRepo
          v-if="data.viewer.access === 'member' && !data.project.ended"
          :code="data.project.code"
          :name="data.project.display_name"
        />

        <UiCard data-testid="team-card">
          <div class="flex items-center justify-between mb-1 gap-3">
            <UiEyebrow>Team contribution ({{ windowWord }})</UiEyebrow>
            <div class="flex items-center gap-3">
              <span v-if="concentrationPct != null && data.team.members.length > 2" class="text-[11px] text-carbon-3">
                top 2 contributors = {{ concentrationPct }}% of spend
              </span>
              <ExportCsvButton
                v-if="data.viewer.access === 'member'"
                :endpoint="`/api/v1/me/projects/${encodeURIComponent(code)}/team/export`"
                :params="windowQuery"
                :filename="exportFilename"
              />
            </div>
          </div>
          <p class="text-[11px] text-carbon-3 mb-3">
            Contribution only
            <InfoDot label="About the team table">
              Contribution only. Usage-pattern insights stay on each member's own My usage page.
            </InfoDot>
          </p>
          <p v-if="data.team.change?.mover_sentence" class="text-sm text-carbon mb-3" data-testid="team-mover-sentence">{{ data.team.change.mover_sentence }}</p>
          <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead class="text-[11px] text-carbon-3 uppercase tracking-[1.2px]">
                <tr>
                  <th scope="col" class="text-left font-bold py-2 pr-4">Member</th>
                  <th scope="col" class="text-right font-bold py-2 px-4">Cost</th>
                  <th scope="col" class="text-right font-bold py-2 px-4">Tokens</th>
                  <th scope="col" class="text-right font-bold py-2 px-4">Active days</th>
                  <th scope="col" class="text-right font-bold py-2 px-4">$/active day</th>
                  <th scope="col" class="text-right font-bold py-2 px-4">Share</th>
                  <th
                    v-if="data.team.change && !data.team.change.empty_reason"
                    scope="col"
                    class="text-right font-bold py-2 px-4"
                    :aria-sort="teamSort === 'change' ? 'descending' : 'none'"
                  >
                    <button type="button" class="font-bold uppercase tracking-[1.2px] underline-offset-2 hover:underline" data-testid="team-sort-change" @click="teamSort = teamSort === 'change' ? 'cost' : 'change'">
                      {{ data.team.change.label }}
                    </button>
                    <InfoDot label="What the change compares" data-testid="team-change-basis">
                      {{ settledDaysWords(data.team.change.days) ? `The ${settledDaysWords(data.team.change.days)}: today is still filling, so it is on neither side.` : 'The settled days of each month.' }}
                    </InfoDot>
                  </th>
                  <th scope="col" class="text-right font-bold py-2 pl-4">Last activity</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-calm-2">
                <tr v-for="m in sortedMembers" :key="m.teammate_id" :data-testid="`member-${m.email}`">
                  <td class="py-2 pr-4 text-carbon">{{ m.display_name ?? m.email }}</td>
                  <td class="py-2 px-4 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ fmtUsd(m.cost_usd) }}</td>
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums">{{ fmtTokens(m.tokens) }}</td>
                  <td class="py-2 px-4 text-right text-carbon-2">{{ m.active_days }}</td>
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums">{{ fmtUsd(m.cost_per_active_day) }}</td>
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums" :data-testid="`member-share-${m.email}`">
                    {{ memberSharePct(m) }}%
                    <span class="inline-block w-[58px] h-[9px] rounded bg-calm-2 overflow-hidden align-middle ml-2" aria-hidden="true">
                      <span
                        class="block h-full bg-brand-harmony"
                        :style="{ width: `${Math.min(memberSharePct(m), 100)}%` }"
                      />
                    </span>
                  </td>
                  <td v-if="data.team.change && !data.team.change.empty_reason" class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums" :data-testid="`member-change-${m.email}`">
                    {{ changeWords(m) }}
                    <AskAboutChange
                      v-if="data.team.change.can_ask && data.team.change.mover_teammate_id === m.teammate_id"
                      class="block mt-1"
                      :code="code"
                      :teammate-id="m.teammate_id"
                      :name="m.display_name ?? m.email"
                      :window="{ month: rs.month.value ?? undefined, from: rs.from.value ?? undefined, to: rs.to.value ?? undefined }"
                    />
                  </td>
                  <td class="py-2 pl-4 text-right text-carbon-3 text-[12px]">{{ fmtTimeAgo(m.last_event) }}</td>
                </tr>
                <tr
                  v-for="a in data.team.assigned"
                  :key="a.assignment_id"
                  class="bg-calm-1/40"
                  data-testid="team-assigned-line"
                >
                  <td class="py-2 pr-4 text-carbon">
                    <UiBadge kind="harmony" class="mr-1.5 align-middle">Assigned</UiBadge>
                    {{ assignmentWho(a.units, a.named_count) }}
                    <span class="block text-[11px] text-carbon-3">
                      {{ peopleCount(a.people) }} with usage · {{ assignmentDays(a) }}
                    </span>
                  </td>
                  <td class="py-2 px-4 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                    <template v-if="a.cost_usd != null">{{ fmtUsd(a.cost_usd) }}</template>
                    <span v-else class="font-normal text-carbon-3 text-[12px]" data-testid="team-assigned-withheld">
                      Not shown
                      <InfoDot label="Why this amount is not shown">
                        An assignment on this project covers fewer than {{ SMALL_GROUP_MIN }} people. So that its
                        amount cannot be worked out, this amount is shown only to someone who may already see
                        each of those people's usage. It is counted in the subtotal below.
                      </InfoDot>
                    </span>
                  </td>
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums">
                    <template v-if="a.cost_usd != null">{{ sharePctOf(Number(a.cost_usd)) }}%</template>
                  </td>
                  <td class="py-2 pl-4" />
                </tr>
                <tr v-if="data.team.assigned_other" class="bg-calm-1/40" data-testid="team-assigned-other">
                  <td class="py-2 pr-4 text-carbon">
                    Other assignments
                    <span class="block text-[11px] text-carbon-3">
                      The {{ data.team.assigned_other.assignments.toLocaleString('en-US') }} above with no amount of
                      their own, together
                    </span>
                  </td>
                  <td class="py-2 px-4 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                    {{ fmtUsd(data.team.assigned_other.cost_usd) }}
                  </td>
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums">
                    {{ sharePctOf(Number(data.team.assigned_other.cost_usd)) }}%
                  </td>
                  <td class="py-2 pl-4" />
                </tr>
                <tr
                  v-if="data.team.assigned.length || assignedNote"
                  class="bg-calm-1/40"
                  data-testid="team-assigned-subtotal"
                >
                  <td class="py-2 pr-4 text-carbon-2">
                    Assigned usage<template v-if="data.team.assigned_people > 0">
                      ({{ peopleCount(data.team.assigned_people) }})</template>
                    <span class="block">
                      <AssignedFreshnessNote :freshness="data.team.assigned_freshness ?? null" what="assigned" />
                    </span>
                  </td>
                  <td class="py-2 px-4 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                    {{ fmtUsd(data.team.assigned_usd) }}
                  </td>
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4" />
                  <td class="py-2 px-4 text-right text-carbon-2" style="font-variant-numeric: tabular-nums">
                    {{ sharePctOf(Number(data.team.assigned_usd)) }}%
                  </td>
                  <td class="py-2 pl-4" />
                </tr>
              </tbody>
            </table>
          </div>
          <p
            v-if="!data.team.members.length && data.viewer.access !== 'member'"
            class="text-sm text-carbon-3 italic py-4"
            data-testid="team-owner-aggregate-note"
          >
            {{ data.team.member_count }} member{{ data.team.member_count === 1 ? '' : 's' }}.
            The per-person breakdown is visible to the project team, not observers.
          </p>
          <p
            v-else-if="!data.team.members.length && !data.team.assigned.length"
            class="text-sm text-carbon-3 italic py-4"
          >No spend in this window yet.</p>
        </UiCard>

        <ProjectAssignmentsCard :key="data.project.id" :project-id="data.project.id" :early="assignmentsEarly" />

        <UiCard v-if="memberIngestOnlyUsd > 0" data-testid="lane-excluded-bucket">
          <UiEyebrow>Not attributable to any project</UiEyebrow>
          <p class="text-sm text-carbon mt-2">
            This project's members also consumed
            <strong>{{ fmtUsd(data.lane_coverage.member_ingest_only_usd) }}</strong>
            {{ windowNoun }} on surfaces that carry no project tag<template v-if="memberIngestOnlyTools.length">
              ({{ memberIngestOnlyTools.join(', ') }})</template>.
          </p>
          <p class="text-[11px] text-carbon-3 mt-1">
            Real spend, counted in company and Business Unit totals, but it cannot be tagged at
            source, so no project budget on any view includes it. It is not missing, and it is
            not zero.
          </p>
          <p class="text-[11px] text-carbon-3 mt-1" data-testid="lane-excluded-non-additive">
            This is each member's own total, not this project's share. The same spend appears
            in full on every project they're on, so don't add it up across projects.
          </p>
        </UiCard>

        <UiCard v-if="data.copilot_surfaces?.length" data-testid="copilot-surfaces">
          <UiEyebrow>Copilot by surface</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-1">Part of the Copilot spend already in this project's total, split by where it was used.</p>
          <ul class="mt-2 divide-y divide-calm-2 text-sm">
            <li v-for="s in data.copilot_surfaces" :key="s.surface" class="flex justify-between py-1.5" :data-testid="`copilot-surface-${s.surface}`">
              <span class="text-carbon">{{ s.label }}</span>
              <span class="font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ fmtUsd(s.cost_usd) }}</span>
            </li>
          </ul>
        </UiCard>

        <UiCard v-if="data.copilot_by_repository?.bound_repositories" data-testid="copilot-by-repository">
          <UiEyebrow>By repository</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-1" data-testid="copilot-by-repository-note">
            The same money is already counted on people's days; this shows where it was spent.
          </p>
          <div v-if="data.copilot_by_repository.lines.length" class="overflow-x-auto mt-2">
            <table class="w-full text-sm">
              <caption class="sr-only">Copilot spend by repository bound to this project</caption>
              <thead class="text-[11px] text-carbon-3 uppercase tracking-[1.2px]">
                <tr>
                  <th scope="col" class="text-left py-2 pr-4 font-normal">Month</th>
                  <th scope="col" class="text-left py-2 px-4 font-normal">Repository</th>
                  <th scope="col" class="text-right py-2 pl-4 font-normal">Copilot</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-calm-2">
                <tr v-for="l in data.copilot_by_repository.lines" :key="`${l.month}|${l.repository}`" data-testid="copilot-by-repository-line">
                  <td class="py-2 pr-4 text-carbon-3">{{ monthLabel(l.month.slice(0, 7)) }}</td>
                  <td class="py-2 px-4 text-carbon">{{ l.repository }}</td>
                  <td class="py-2 pl-4 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ fmtUsd(l.cost_usd) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="text-sm text-carbon-3 mt-2" data-testid="copilot-by-repository-empty">
            GitHub has not named these repositories on any Copilot billing item yet.
          </p>
        </UiCard>

        <UiCard v-if="data.untagged_pressure.conversations > 0" accent="zeal" data-testid="untagged-pressure">
          <UiEyebrow>
            Untagged pressure
            <InfoDot label="About untagged pressure">
              Members' unallocated sessions that may belong here. Everyone re-tags their own
              from their worklist. Nudge, don't chase.
            </InfoDot>
          </UiEyebrow>
          <p class="text-sm text-carbon mt-2">
            Team members have <strong>{{ data.untagged_pressure.conversations }}</strong> unallocated
            conversation{{ data.untagged_pressure.conversations === 1 ? '' : 's' }}
            ({{ fmtUsd(data.untagged_pressure.cost_usd) }}) {{ windowNoun }} that may belong here.
          </p>
          <p class="text-[11px] text-carbon-3 mt-1">
            A nudge in standup beats a chase: everyone can re-tag their own sessions from the dashboard.
          </p>
        </UiCard>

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
        from Reports · {{ reportsPayload.scope.src }} · {{ reportsWindowWord }}
        <InfoDot label="What the drill carried">
          The entry scope and window ride the link and this page echoes them, so going back restores
          the report you came from exactly, even after a refresh or on a shared link.
        </InfoDot>
      </p>

      <UiPageHead
        eyebrow="Reports"
        :title="reportsPayload.project.display_name ?? reportsPayload.project.code"
        :sub="`${reportsPayload.project.code} · You are not a member: you can see this through your report access.`"
      />
      <ReportPrintHeader :facts="printFacts" :as-of="serverClock?.now ?? null" />

      <div class="space-y-5">
        <div class="flex items-start gap-3 flex-wrap print:hidden">
          <DateRangeControl />
          <LaneToggle v-model="shownLane" :captions="PROJECT_LENS_CAPTIONS" />
          <div class="ml-auto"><PrintButton /></div>
        </div>
        <div v-if="reportsCb" class="flex items-center gap-2 flex-wrap">
          <UiBadge kind="neutral" data-testid="proj-reports-lane-pill">Chargeback</UiBadge>
          <InfoDot label="About this page's lane">
            {{ PROJECT_LENS_COPY.chargeback.caption }} Budgets and allocations still read
            attributed usage.
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
          </InfoDot>
        </div>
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
          @retry="refreshOutlook?.()"
          @changed="onManaged"
        />
        <ProjectAgents v-if="hasAgents && agentSection && !agentsError" :agents="agentSection" />
        <ProjectWorkItems :report="workItems" :base="workItemsBase" :failed="!!workItemsError" :window-query="workItemsQuery" @retry="refreshWorkItems()" />
        <div class="flex items-center gap-2 flex-wrap">
          <UiBadge kind="neutral" data-testid="proj-reports-lane-pill">Attributed usage</UiBadge>
          <InfoDot label="About this page's lane">
            Attributed usage for the whole project. Switch to Chargeback for its share of
            the bill.
            <NuxtLink to="/help#not-the-providers-number" class="underline" data-testid="help-link-not-providers">Why is my number not the provider's?</NuxtLink>
          </InfoDot>
          <CcHeaderNotes
            :provider-states="reportsData.meta.providerStates"
            :coverage="reportsData.meta.coverage ?? undefined"
            placement-note
            lane="usage"
          />
        </div>

        <section class="flex items-baseline gap-4 flex-wrap" data-testid="project-reports-band">
          <span class="text-[13px] font-semibold text-carbon-2">{{ reportsWindowWord }}</span>
          <span class="text-[26px] font-bold text-carbon-1 tabular-nums">
            {{ codexUsdText(Number(reportsData.budget.window_cost_usd), reportsData.budget.lower_bound === true) }}
          </span>
          <span
            v-if="reportsData.budget.dollars_incomplete"
            class="text-[12px] font-semibold text-rag-amber"
            data-testid="project-reports-incomplete"
          >{{ reportsData.budget.dollars_incomplete }}</span>
          <span class="text-[12px] text-carbon-3">attributed usage · whole project · all members</span>
          <AssignedFreshnessNote
            v-if="reportsAssignedNote"
            :freshness="reportsData.contribution.assigned_freshness ?? null"
            what="total"
            data-testid="project-reports-band-assigned-freshness"
          />
        </section>

        <div class="grid grid-cols-1 gap-5 md:grid-cols-2">
          <UiCard data-testid="project-reports-allocation">
            <UiEyebrow>Total vs allocation</UiEyebrow>
            <p class="text-[11px] text-carbon-3 mt-1">
              The budget belongs to the project, so this figure is the one that governs
              review-and-extend.
            </p>
            <p class="text-[13px] text-carbon-2 mt-2 tabular-nums">
              {{ codexUsdText(Number(reportsData.budget.window_cost_usd), reportsData.budget.lower_bound === true) }}
              <template v-if="Number(reportsData.budget.allocation_usd) > 0">
                of {{ fmtUsd(Number(reportsData.budget.allocation_usd)) }}
              </template>
              <template v-else> · no budget set</template>
              <UiBadge
                v-if="reportsPace"
                data-testid="project-reports-pace"
                :kind="budgetPaceKind(reportsPace)"
                class="ml-2 align-middle"
              >{{ budgetPaceLabel(reportsPace) }}</UiBadge>
            </p>
            <p v-if="reportsAssignedNote" class="mt-1">
              <AssignedFreshnessNote
                :freshness="reportsData.contribution.assigned_freshness ?? null"
                what="total"
              />
            </p>
            <div
              v-if="Number(reportsData.contribution.assigned_usd) > 0"
              class="mt-3"
              data-testid="project-reports-placed-by"
            >
              <BrokenDownBar
                :segments="reportsPlacedBy"
                :total="Number(reportsData.budget.window_cost_usd)"
                :label="`${reportsData.project.display_name}: who placed this usage`"
              />
            </div>
          </UiCard>
          <UiCard data-testid="project-reports-burn">
            <UiEyebrow>Burn / day</UiEyebrow>
            <p
              v-if="reportsData.budget.burn_per_day_usd === null"
              class="text-[13px] font-semibold text-rag-amber mt-2"
              data-testid="project-reports-burn-incomplete"
            >{{ reportsData.budget.dollars_incomplete }}</p>
            <p v-else class="text-[22px] font-bold text-carbon-1 tabular-nums mt-2">
              {{ codexUsdText(Number(reportsData.budget.burn_per_day_usd), reportsData.budget.lower_bound === true) }}
            </p>
            <p class="text-[11px] text-carbon-3">
              mean over {{ reportsData.window.days_elapsed }} elapsed
              day{{ reportsData.window.days_elapsed === 1 ? '' : 's' }}
            </p>
          </UiCard>
        </div>

        <UiCard data-testid="project-reports-models">
          <UiEyebrow>Top models</UiEyebrow>
          <ModelSplitPanel :rows="reportsPanelRows" :denominator-usd="reportsMixTotalUsd" :top-n="10" :denominator-word="modelBaseWord" />
        </UiCard>

        <UiCard data-testid="project-reports-contribution">
          <UiEyebrow>Your members' contribution</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-1">
            Your people named · rest aggregated
            <InfoDot label="Why some rows are aggregated">
              Named where the subject is in your people-scope; everyone else folds into ONE
              remainder row so the table still foots to the project total over ALL members (C3).
            </InfoDot>
          </p>
          <ul class="mt-3 divide-y divide-calm-1">
            <li
              v-for="r in reportsData.contribution.named"
              :key="r.teammate_id"
              class="flex items-center gap-3 py-2"
              data-testid="project-reports-named-row"
            >
              <span class="w-[180px] shrink-0 truncate text-sm">
                <DrillName :target="contributorTarget(r)" :label="r.display_name" />
              </span>
              <span class="flex-1 h-2 rounded-full bg-calm-1 overflow-hidden">
                <span
                  class="block h-full rounded-full bg-brand-harmony"
                  :style="{ width: reportsBarWidth(Number(r.cost_usd)) }"
                />
              </span>
              <span class="w-[90px] text-right tabular-nums text-sm">{{ fmtUsd(Number(r.cost_usd)) }}</span>
            </li>
            <li
              v-if="reportsData.contribution.remainder.members > 0"
              class="flex items-center gap-3 py-2"
              data-testid="project-reports-remainder"
            >
              <span class="w-[180px] shrink-0 truncate text-sm text-carbon-3">
                {{ reportsData.contribution.remainder.label }}
              </span>
              <span class="flex-1 h-2 rounded-full bg-calm-1 overflow-hidden">
                <span
                  class="block h-full rounded-full bg-calm-2"
                  :style="{ width: reportsBarWidth(Number(reportsData.contribution.remainder.cost_usd)) }"
                />
              </span>
              <span class="w-[90px] text-right tabular-nums text-sm text-carbon-3">
                {{ fmtUsd(Number(reportsData.contribution.remainder.cost_usd)) }}
              </span>
            </li>
            <li
              v-if="reportsData.contribution.assigned_people > 0"
              class="flex items-center gap-3 py-2"
              data-testid="project-reports-assigned"
            >
              <span class="w-[180px] shrink-0 truncate text-sm text-carbon-3">
                Assigned usage ({{ peopleCount(reportsData.contribution.assigned_people) }})
              </span>
              <span class="flex-1 h-2 rounded-full bg-calm-1 overflow-hidden">
                <span
                  class="block h-full rounded-full bg-calm-2"
                  :style="{ width: reportsBarWidth(Number(reportsData.contribution.assigned_usd)) }"
                />
              </span>
              <span class="w-[90px] text-right tabular-nums text-sm text-carbon-3">
                {{ fmtUsd(Number(reportsData.contribution.assigned_usd)) }}
              </span>
            </li>
            <li
              v-if="reportsAssignedNote"
              class="py-1"
              data-testid="project-reports-assigned-freshness"
            >
              <AssignedFreshnessNote :freshness="reportsData.contribution.assigned_freshness ?? null" what="assigned" />
            </li>
          </ul>
          <p class="text-[11px] text-carbon-3 mt-2" data-testid="project-reports-foot">
            Total = {{ fmtUsd(Number(reportsData.contribution.rows_total_usd)) }}
            <template v-if="reportsAssignedNote">
              (<AssignedFreshnessNote :freshness="reportsData.contribution.assigned_freshness ?? null" what="total" />)
            </template>
            <InfoDot label="What this sum is">
              A project headline adds up over all members, not only the ones shown here.
            </InfoDot>
          </p>
        </UiCard>
        <ProjectSpendLines
          v-model:activity="spendActivity"
          :base="`/api/v1/reports/project/${encodeURIComponent(code)}`"
          :window-query="windowQuery"
          viewer="manager"
        />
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
