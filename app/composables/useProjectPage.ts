import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import { computed, onMounted, ref, watch } from 'vue'
import { provideReportStateKeys, WINDOW_STATE_KEYS } from './useReportState'
import { useDrillGrants } from './useDrillContract'
import { entryReportRoute } from '../components/reporting/drill-contract'
import type { BudgetRequestListResponse } from '#shared/schemas/project-budget'
import type { ProjectSetupResponse } from '#shared/projects/setup'
import type { ProjectAgentsResponse } from '#shared/agent-cost/project-section'
import type { WorkItemsResponse } from '#shared/work/report'
import type { SpendLens } from '#shared/usage/lens'
import type { ProjectChargebackResp, ProjectResp } from '../components/projects/page/team'
import type { ProjectReportsChargebackResp, ProjectReportsResp } from '../components/projects/page/reports'

// why(perf): at most two reads hold the page back (the project and its outlook); the rest are made after it, when opened or in view.
export function useProjectPage() {
  const route = useRoute()
  const code = computed(() => String(route.params.code ?? ''))

  const lane = usePersonalLens()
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
  const loaded = useFetch<ProjectResp | ProjectChargebackResp>(
    () => `/api/v1/me/projects/${encodeURIComponent(code.value)}`,
    { query: windowQuery, lazy: true },
  )
  const { data: payload, error, pending, refresh: refreshProject } = loaded
  const { clock: serverClock } = useServerClock()
  const todayIso = computed<string | null>(() => serverClock.value?.today ?? null)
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
  } = useFetch<BudgetRequestListResponse>(
    () => `/api/v1/projects/${payload.value?.project.id ?? ''}/budget-requests`,
    { lazy: true, immediate: false },
  )
  // why(perf): requests and setup are read once the page is up, so only the project and its outlook hold the page back.
  watch(
    () => (budgetRequestsEligible.value ? payload.value?.project.id : null),
    (id) => {
      if (id && import.meta.client) refreshBudgetRequests?.()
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
  } = useFetch<ProjectOutlookResponse>(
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
  const { data: agentSection, error: agentsError, refresh: refreshAgents } = useFetch<ProjectAgentsResponse>(
    () =>
      data.value
        ? `/api/v1/me/projects/${encodeURIComponent(code.value)}/agents`
        : `/api/v1/reports/project/${encodeURIComponent(code.value)}/agents`,
    { query: { month: computed(() => rs.month.value ?? undefined) }, lazy: true, immediate: false, watch: false },
  )
  // why(perf): the agents and work items sit below the first screen, so they are read when it comes near view.
  const belowSeen = ref(false)
  // why(invariant): the agent section is read in the browser only: the server render does not wait for a read a watch starts, so its answer could reach the payload after the HTML was drawn.
  watch(() => hasAgents.value && belowSeen.value, (on) => { if (on && import.meta.client) void refreshAgents() }, { immediate: true })
  // why(invariant): the every-agent panel is read again when the page's month changes, so it never shows another month than the page.
  watch(() => rs.month.value, () => { if (hasAgents.value && belowSeen.value) void refreshAgents() })
  const canManage = computed(() => payload.value?.viewer.can_manage === true)
  const canRequestBudget = computed(() => payload.value?.viewer.access === 'member' && !canManage.value)
  // why(rbac): only a manager asks for the setup route (the server refuses anyone else); a failed read hides the two panels rather than the page.
  const { data: setup, refresh: refreshSetup } = useFetch<ProjectSetupResponse>(
    () => `/api/v1/me/projects/${encodeURIComponent(code.value)}/setup`,
    { lazy: true, immediate: false, watch: false },
  )
  onMounted(() =>
    watch(
      () => (canManage.value && data.value ? payload.value?.project.id : null),
      (id) => {
        if (id) void refreshSetup?.()
      },
      { immediate: true },
    ),
  )
  const waitingForManager = computed(() =>
    budgetRequestsState.value === 'ready' ? pendingBudgetRequests.value.length : 0,
  )
  const mineWaiting = computed(() =>
    budgetRequestsState.value === 'ready' ? myBudgetRequests.value.filter((r) => r.status === 'pending').length : 0,
  )
  const requestButtonLabel = computed(() =>
    mineWaiting.value === 0
      ? 'Ask for budget'
      : `${mineWaiting.value} request${mineWaiting.value === 1 ? '' : 's'} waiting`,
  )

  const notFound = computed(() => (error.value as { statusCode?: number } | null)?.statusCode === 404)

  // why(security): the reports-depth fetch runs only for a caller whose /reports/meta holds the grant; a non-member without one still sees a 404
  const drillGrants = useDrillGrants()
  const reportsDepthEligible = computed(
    () =>
      notFound.value &&
      (drillGrants.value.project === 'member-in-scope' || drillGrants.value.project === 'region-wide'),
  )

  const {
    data: reportsPayload,
    pending: reportsPending,
    refresh: refreshReports,
  } = useFetch<ProjectReportsResp | ProjectReportsChargebackResp>(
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

  const reportsFrame = computed(() => ({
    src: rs.src.value,
    month: rs.month.value,
    from: rs.from.value,
    to: rs.to.value,
    today: todayIso.value,
  }))
  const reportsBackRoute = computed(() => entryReportRoute(reportsFrame.value))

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
  const { data: workItems, error: workItemsError, refresh: refreshWorkItems } = useFetch<WorkItemsResponse>(
    () => `${workItemsBase.value}/work-items`,
    { query: workItemsQuery, lazy: true, immediate: false, watch: false },
  )
  watch(
    [() => belowSeen.value && (data.value !== null || reportsData.value !== null), workItemsBase, workItemsQuery],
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


  return {
    loaded, serverClock, todayIso, reportsFrame, reportsBackRoute, route, code, rs, windowQuery, outlookQuery, payload, error, pending, data, cbData, refreshProject,
    budgetRequests, refreshBudgetRequests, myBudgetRequests, pendingBudgetRequests, budgetRequestsState, retryBudgetRequests,
    outlook, outlookState, refreshOutlook, hasAgents, agentSection, agentsError, refreshAgents, belowSeen,
    canManage, canRequestBudget, setup, refreshSetup, waitingForManager, mineWaiting, requestButtonLabel,
    notFound, drillGrants, reportsDepthEligible, reportsPayload, reportsPending, reportsData, reportsCb, refreshReports,
    workItems, workItemsError, workItemsQuery, workItemsBase, refreshWorkItems, echoedLane, shownLane,
  }
}
