<script setup lang="ts">
import M365HomeLine from '../components/m365/HomeLine.vue'
import { computed, ref, watch } from 'vue'
import type { ConnectGuideKind } from '#shared/connect'
import type { WorklistDay, WorklistM365Session, WorklistResponse, WorklistSession } from '#shared/schemas/worklist'
import type { TagSaveResult } from '#shared/usage/counts-towards'
import type { RunRate } from '#shared/schemas/usage'
import type { SpendLens } from '#shared/usage/lens'
import type { LensDisclosureData } from '../components/me/LensDisclosure.vue'
import ActivityCard from '../components/me/ActivityCard.vue'
import HomeToolStatusStrip from '../components/home/ToolStatusStrip.vue'
import type { TagTarget as DialogTagTarget } from '../components/home/TagSessionDialog.vue'
import type { HandedOnFlag } from '../components/home/FlagsHandedOn.vue'
import { useActivityFirstPage } from '../composables/useActivityFirstPage'
import { budgetPace, budgetPaceKind, budgetPaceLabel, projectedMonthEnd, type BudgetPace } from '../composables/useRagState'
import { useConnectConfig } from '../composables/useConnectConfig'
import { useProjectSuggestions } from '../composables/useProjectSuggestions'
import { useMyProjects } from '../composables/useMyProjects'
import { RECENT_SPEND_DEFAULT_WINDOW, useRecentSpend } from '../composables/useRecentSpend'
import { fmtUtcDay } from '../composables/useFormat'
import { useMyAssignmentsRead } from '../composables/useMyAssignments'
import type { MonthRecapShown } from '../components/home/RecapCard.vue'
import { recapForm } from '#shared/usage/month-review'
import type { MyDefaultsResponse } from '../components/me/assignment-notice-copy'
import type { CopilotDefaultProject, RepoGroup } from '#shared/projects/repo-group'

interface Bucket {
  project_code: string
  display_name: string
  cost_usd: string
  tokens: number
  allocation_total_usd: string
  budget_share?: 'set' | 'even' | 'unset' | 'no-budget'
  is_active_now: boolean
  source: 'assigned' | 'contributed' | 'both'
  assigned_only?: true
  ended: boolean
  tools: string[]
}

interface TaggedSpendRow {
  activity: string
  cost_usd: string
  tokens: number
  sessions: number
  tools: string[]
}
interface UnallocatedSummary {
  total_cost_usd: string
  total_tokens: number
  tagged_cost_usd: string
  untagged_cost_usd: string
  needs_tagging_count: number
  needs_tagging_sessions: number
  needs_tagging_days: number
  dismissed_cost_usd: string
  dismissed_count: number
  untaggable_cost_usd: string
  untaggable_count: number
  frozen_cost_usd?: string
  frozen_count?: number
  soft_cap_usd: string
  over_soft_cap: boolean
}
interface SurfaceRow {
  tool: string
  label: string
  mtd_usd: string
  days: { day: string; usd: string }[]
}
interface Headline {
  lane: SpendLens
  month: string
  mtd_usd: string
  run_rate: RunRate
  quota: {
    total_usd: string
    base_allowance_usd: string
    allocation_usd: string
    quota_is_guide?: true
    projection:
      | { state: 'no-quota' }
      | { state: 'no-spend' }
      | { state: 'exhausted'; over_usd: string }
      | { state: 'projected'; date: string }
      | { state: 'not-at-this-pace' }
      | { state: 'shared' }
  } | null
}

interface UsageResponse {
  month_to_date: string
  total_cost_usd: string
  total_tokens: number
  total_allocation_usd: string
  quota_is_guide?: boolean
  base_allowance_usd: string
  total_quota_usd: string
  buckets: Bucket[]
  unallocated: UnallocatedSummary
  tagged_spend: TaggedSpendRow[]
  surfaces: SurfaceRow[]
  freshness_minutes_ago: number | null
  note: string
  headline: Headline
  disclosure: LensDisclosureData
  has_ever_emitted?: boolean
  attribution_stall?: { since: string } | null
}


const { session, ensure } = useSession()
await ensure()

//
const homeFetch = useFetch<UsageResponse>(
  '/api/v1/me/home',
  {
    default: () => ({
      month_to_date: '',
      total_cost_usd: '0.00',
      total_tokens: 0,
      total_allocation_usd: '0.00',
      base_allowance_usd: '0.00',
      total_quota_usd: '0.00',
      buckets: [],
      unallocated: {
        total_cost_usd: '0.00',
        total_tokens: 0,
        tagged_cost_usd: '0.00',
        untagged_cost_usd: '0.00',
        needs_tagging_count: 0,
        needs_tagging_sessions: 0,
        needs_tagging_days: 0,
        dismissed_cost_usd: '0.00',
        dismissed_count: 0,
        untaggable_cost_usd: '0.00',
        untaggable_count: 0,
        soft_cap_usd: '0.00',
        over_soft_cap: false,
      },
      tagged_spend: [],
      surfaces: [],
      freshness_minutes_ago: null,
      note: '',
      headline: {
        lane: 'usage' as SpendLens,
        month: '',
        mtd_usd: '0.00',
        run_rate: {
          projected_month_end_usd: '0.00',
          days_elapsed: 0,
          days_in_month: 0,
          method: 'linear-mtd' as const,
          is_projection: false,
        },
        quota: null,
      },
      disclosure: {
        attributed_usage_usd: '0.00',
        provider_reported_usd: '0.00',
        chargeable_usd: '0.00',
        declared_personal: [],
        declared_personal_usage_usd: '0.00',
        tool_gaps: [],
        cost_centre: null,
        billing_states: [],
      },
    }),
  },
)
const { data: usage, refresh: refreshUsage, error: usageError } = homeFetch

useRefreshOnVisible(refreshUsage)

const activityCard = ref<{ refresh: () => Promise<void> } | null>(null)

const isEmptyAccount = computed(() => usage.value?.has_ever_emitted === false)
const seenViaProviderOnly = computed(
  () => isEmptyAccount.value && Number(usage.value?.total_cost_usd ?? 0) > 0,
)

async function refreshActivityViews() {
  await (activityCard.value?.refresh() ?? Promise.resolve())
}

interface QuarantinedRow {
  session_id: string
  instance_id: string
  cost_usd: string
}
const { data: quarantined, refresh: refreshQuarantined, error: quarantinedError } = useFetch<{ sessions: QuarantinedRow[] }>(
  '/api/v1/me/quarantined-spend',
  { default: () => ({ sessions: [] }), lazy: true },
)

const { data: untagged, refresh: refreshUntagged, error: untaggedError } = useFetch<WorklistResponse>(
  '/api/v1/me/sessions/untagged',
  { default: () => ({ sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }), lazy: true },
)
const { suggestions, refreshSuggestions } = useProjectSuggestions()
const unaccounted = computed(() => untagged.value?.unaccounted ?? [])
const dismissedItems = computed(
  () => untagged.value?.dismissed ?? { sessions: [], unaccounted: [] },
)

interface OverEmissionSession {
  conversation_id: string
  cost_usd: string
  tokens: number
  first_event: string
  last_event: string
}
interface OverEmissionFlag {
  id: string
  day: string
  tool: string
  otel_usd: string
  api_usd: string
  over_usd: string
  sessions: OverEmissionSession[]
}
const { data: overEmission, refresh: refreshOverEmission, error: overEmissionError } = useFetch<{ flags: OverEmissionFlag[]; handed_on?: HandedOnFlag[] }>(
  '/api/v1/me/over-emission',
  { default: () => ({ flags: [], handed_on: [] }), lazy: true },
)
const overEmissionFlags = computed(() => overEmission.value?.flags ?? [])
const flagsHandedOn = computed(() => overEmission.value?.handed_on ?? [])
const { today: serverToday } = useServerClock()
function flagDay(day: string): string {
  const year = serverToday.value?.slice(0, 4)
  return fmtUtcDay(day, { year: !year || day.slice(0, 4) !== year })
}
const { data: myProjects, refresh: refreshMyProjects, error: myProjectsError } = useMyProjects()
const { data: activityTypes, refresh: refreshActivityTypes, error: activityTypesError } = useFetch<{ activity_types: { label: string; is_standard: boolean; is_mine: boolean }[] }>(
  '/api/v1/me/activity-types',
  { default: () => ({ activity_types: [] }), lazy: true },
)
type MonthRecap = MonthRecapShown | { show: false; month: string; reason: string }
const { data: recap, refresh: refreshRecap, error: recapError } = useFetch<MonthRecap>('/api/v1/me/recap', {
  default: () => ({ show: false as const, month: '', reason: 'loading' }),
  lazy: true,
})
const shownRecap = computed(() => (recap.value?.show === true ? recap.value : null))
// why(invariant): the server decides the form (full on the first Home visit of the month, else one line); recapForm keeps it for the whole visit.
const recapFirstView = ref<boolean | null>(null)
const recapExpanded = ref(false)
let recapSeenSent = false
watch(
  shownRecap,
  (r) => {
    if (!r) return
    if (recapFirstView.value === null) recapFirstView.value = r.first_view
    if (!import.meta.server && r.first_view && !recapSeenSent) {
      recapSeenSent = true
      $fetch('/api/v1/me/recap/seen', { method: 'POST', body: { month: r.month } }).catch(() => {
        // why(invariant): a lost "seen" only means the next visit shows the review in full once more.
        recapSeenSent = false
      })
    }
  },
  { immediate: true },
)
const recapFull = computed(() => recapForm(recapFirstView.value, shownRecap.value?.first_view) === 'full')
const recapBusy = ref(false)
const recapFailure = ref<string | null>(null)
async function dismissRecap() {
  const month = shownRecap.value?.month
  if (recapBusy.value || !month) return
  recapBusy.value = true
  recapFailure.value = null
  try {
    await $fetch('/api/v1/me/recap/dismiss', { method: 'POST', body: { month } })
    await refreshRecap()
  } catch (e: unknown) {
    recapFailure.value = apiErrorDetail(e, 'Could not dismiss the recap')
  } finally {
    recapBusy.value = false
  }
}

// why(invariant): the empty-list offer needs two facts and shows only when it knows them: projects (none: the existing path to ask for one stays) and a default project (only where the feature is on: the read answers 404 or 403 where it is off). A tagged repo is not one of them: the repo tag is local and the server keeps no reliable record of it.
const myDefaultsRead = useMyAssignmentsRead<MyDefaultsResponse>('/api/v1/me/default-project')
const offerHasDefault = computed<boolean | null>(() =>
  myDefaultsRead.ready.value ? (myDefaultsRead.data.value?.defaults.length ?? 0) > 0 : null,
)
// why(invariant): repo groups and the default Copilot project are offered only when the read answered; an unknown answer offers nothing, and the groups come from the worklist response as the server built them.
const repoGroups = computed<RepoGroup[]>(() => untagged.value?.repo_groups ?? [])
const { data: copilotDefault, refresh: refreshCopilotDefault } = useLazyFetch<CopilotDefaultProject | null>('/api/v1/me/copilot-default-project', {
  server: false,
  default: () => null,
})
const copilotDaysWaiting = computed(() => unaccounted.value.filter((d) => d.tool.startsWith('copilot')).length)
const offerProjectCount = computed(() => (isEmptyAccount.value || myProjectsError.value ? 0 : (myProjects.value?.projects.length ?? 0)))

useActivityFirstPage()
void useRecentSpend(ref(RECENT_SPEND_DEFAULT_WINDOW))
await homeFetch
type TagTarget = DialogTagTarget
const tagSession = ref<TagTarget | null>(null)
const sessionDetailId = ref<string | null>(null)
const connectGuide = ref<ConnectGuideKind | null>(null)
const { isEnabled: isClientEnabled } = useConnectConfig()
function openTag(t: TagTarget) {
  tagSession.value = t
}
function openSessionDetail(sessionId: string) {
  sessionDetailId.value = sessionId
}
const providerDayDetailId = ref<string | null>(null)
function openProviderDayDetail(u: WorklistDay) {
  providerDayDetailId.value = u.id
}
const activityDetailName = ref<string | null>(null)
function openActivityDetail(activity: string) {
  activityDetailName.value = activity
}
const tagSavedNote = ref<string | null>(null)
async function onTagSaved(result?: TagSaveResult) {
  tagSession.value = null
  tagSavedNote.value = result?.note ?? null
  await Promise.all([refreshUntagged(), refreshUsage(), refreshActivityViews(), refreshSuggestions()])
}
async function onAssignmentsChanged() {
  await Promise.all([refreshUntagged(), refreshUsage(), refreshActivityViews(), refreshSuggestions()])
}

function openTagSession(s: WorklistSession) {
  openTag({
    session_id: s.session_id,
    instance_id: s.instance_id,
    device_name: s.device_name,
    tool: s.tool,
    cost_usd: s.cost_usd,
    tokens: s.tokens,
    first_event: s.session_first,
    last_event: s.session_last,
    project_id: null,
    activity: s.activity,
    by_model: s.by_model,
  })
}

function openTagM365(m: WorklistM365Session) {
  tagSession.value = {
    session_id: m.id,
    instance_id: null,
    tool: m.tool,
    cost_usd: m.cost_usd,
    tokens: null,
    ...(m.first_at ? { first_event: m.first_at } : {}),
    last_event: m.last_at ?? m.first_at ?? m.day,
    project_id: null,
    activity: null,
    assign_url: m.assign_url,
    subject_kind: 'session',
    subject_label: m.day,
    credits: m.credits,
  }
}
function openTagBulk(sel: { sessions: string[]; unaccounted: string[]; m365_sessions: string[]; count: number; cost_usd: number; openai_credits?: number }) {
  tagSession.value = {
    session_id: '',
    instance_id: null,
    tool: 'claude-code',
    cost_usd: sel.cost_usd,
    openai_credits: sel.openai_credits,
    tokens: 0,
    last_event: '',
    project_id: null,
    activity: null,
    subject_kind: 'bulk',
    bulk: {
      sessions: sel.sessions,
      unaccounted: sel.unaccounted,
      ...(sel.m365_sessions.length ? { m365_sessions: sel.m365_sessions } : {}),
    },
  }
}

async function onWorklistChanged() {
  await Promise.all([refreshUntagged(), refreshUsage(), refreshSuggestions(), refreshCopilotDefault(), refreshMyProjects()])
}

function openTagUnaccounted(u: WorklistDay) {
  tagSession.value = {
    session_id: u.id,
    instance_id: null,
    tool: u.tool,
    cost_usd: u.cost_usd,
    tokens: u.tokens,
    last_event: u.day,
    project_id: null,
    activity: null,
    assign_url: `/api/v1/me/unaccounted/${u.id}/assign`,
    subject_kind: 'day',
    subject_label: u.day,
    openai_credits: u.openai_credits,
  }
}

const resolvingFlag = ref<string | null>(null)
const overEmissionResolveError = ref<string | null>(null)
async function resolveOverEmission(
  id: string,
  action: 'quarantine' | 'accept' | 'escalate',
  conversationId?: string,
) {
  if (resolvingFlag.value) return
  resolvingFlag.value = id
  overEmissionResolveError.value = null
  try {
    await $fetch(`/api/v1/me/over-emission/${id}/resolve`, {
      method: 'POST',
      body: { action, ...(conversationId ? { conversation_id: conversationId } : {}) },
    })
    await Promise.all([refreshOverEmission(), refreshUsage(), refreshUntagged(), refreshActivityViews()])
  } catch (e: unknown) {
    overEmissionResolveError.value = apiErrorDetail(e, 'Could not resolve this flag')
  } finally {
    resolvingFlag.value = null
  }
}

const firstName = computed(() => {
  const dn = session.value?.displayName ?? ''
  return dn.split(/[\s]+/)[0] ?? 'there'
})

const monthLabel = computed(() => {
  const m = usage.value?.headline?.month || usage.value?.month_to_date
  if (!m) return ''
  const [y, mm] = m.split('-')
  if (!y || !mm) return m
  const d = new Date(Date.UTC(Number(y), Number(mm) - 1, 1))
  return d.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
})

const monthEndLabel = computed(() => {
  const m = usage.value?.headline?.month || usage.value?.month_to_date
  if (!m || !(daysInMonth.value > 0)) return ''
  const [y, mm] = m.split('-')
  if (!y || !mm) return ''
  const d = new Date(Date.UTC(Number(y), Number(mm) - 1, daysInMonth.value))
  return d.toLocaleString('en-GB', { month: 'long', day: 'numeric', timeZone: 'UTC' })
})

const headline = computed(() => usage.value?.headline ?? null)
const daysElapsed = computed(() => headline.value?.run_rate?.days_elapsed ?? 0)
const daysInMonth = computed(() => headline.value?.run_rate?.days_in_month ?? 0)

const sortedBuckets = computed<Array<Bucket & { pct: number; pace: BudgetPace; paceProjection: number | null }>>(() => {
  const buckets = usage.value?.buckets ?? []
  return [...buckets]
    .map((b) => {
      const alloc = Number(b.allocation_total_usd)
      const used = Number(b.cost_usd)
      const pct = alloc > 0 ? used / alloc : 0
      const pace = budgetPace(used, alloc, daysElapsed.value, daysInMonth.value)
      const paceProjection =
        pace === 'pace-over' && b.budget_share !== 'even' ? projectedMonthEnd(used, daysElapsed.value, daysInMonth.value) : null
      return { ...b, pct, pace, paceProjection }
    })
    .sort(
      (a, b) =>
        Number(a.ended) - Number(b.ended) ||
        b.pct - a.pct ||
        Number(b.cost_usd) - Number(a.cost_usd),
    )
})

const hasShare = (b: Bucket): boolean =>
  Number(b.allocation_total_usd) > 0 || b.budget_share === 'set' || b.budget_share === 'even'

const bucketBudgetText = (b: Bucket): string => {
  if (hasShare(b)) return `/ ${fmtUsd(b.allocation_total_usd)}${b.budget_share === 'even' ? ' even share' : ''}`
  return b.budget_share === 'unset' ? 'no share set for you' : 'no budget'
}

const totals = computed(() => {
  const u = usage.value
  const projectSpend = Number(u?.total_cost_usd ?? 0)
  const allocations = Number(u?.total_allocation_usd ?? 0)
  const base = Number(u?.base_allowance_usd ?? 0)
  return { projectSpend, allocations, base }
})

const budgetedBuckets = computed(() =>
  (usage.value?.buckets ?? []).filter(hasShare),
)
const hasBudgets = computed(() => budgetedBuckets.value.length > 0)
const budgetedSpend = computed(() =>
  budgetedBuckets.value.reduce((acc, b) => acc + Number(b.cost_usd), 0),
)
const noBudgetSpend = computed(() =>
  (usage.value?.buckets ?? [])
    .filter((b) => !hasShare(b) && !b.assigned_only)
    .reduce((acc, b) => acc + Number(b.cost_usd), 0),
)
const assignedSpend = computed(() =>
  (usage.value?.buckets ?? [])
    .filter((b) => b.assigned_only === true)
    .reduce((acc, b) => acc + Number(b.cost_usd), 0),
)
const budgetedPct = computed(() =>
  totals.value.allocations > 0 ? budgetedSpend.value / totals.value.allocations : 0,
)

const monthEndProjection = computed<number | null>(() =>
  projectedMonthEnd(budgetedSpend.value, daysElapsed.value, daysInMonth.value),
)

const needsTaggingSessions = computed(() => (untagged.value?.sessions ?? []).filter((s) => !s.activity))
const unallocatedTotal = computed(() => Number(usage.value?.unallocated?.total_cost_usd ?? 0))
const spillTotal = computed(() => Number(usage.value?.unallocated?.tagged_cost_usd ?? 0))
const needsTaggingTotal = computed(() => Number(usage.value?.unallocated?.untagged_cost_usd ?? 0))
const needsTaggingCount = computed(() => usage.value?.unallocated?.needs_tagging_count ?? 0)
const dismissedTotal = computed(() => Number(usage.value?.unallocated?.dismissed_cost_usd ?? 0))
const untaggableTotal = computed(() => Number(usage.value?.unallocated?.untaggable_cost_usd ?? 0))
const frozenTotal = computed(() => Number(usage.value?.unallocated?.frozen_cost_usd ?? 0))
const worklistSummary = computed(() => ({
  untagged_cost_usd: usage.value?.unallocated?.untagged_cost_usd ?? '0.00',
  needs_tagging_count: needsTaggingCount.value,
  needs_tagging_sessions: usage.value?.unallocated?.needs_tagging_sessions ?? 0,
  needs_tagging_days: usage.value?.unallocated?.needs_tagging_days ?? 0,
}))
const spillByActivity = computed(() =>
  (usage.value?.tagged_spend ?? []).map((t) => ({
    activity: t.activity,
    total: Number(t.cost_usd),
    count: t.sessions,
    tools: t.tools?.length ? t.tools : ['claude-code'],
  })),
)

const monthTotal = computed(() => totals.value.projectSpend + unallocatedTotal.value)

const softCap = computed(() => Number(usage.value?.unallocated?.soft_cap_usd ?? 0))
type CapState = 'none' | 'no-allowance' | 'over' | 'within'
const capState = computed<CapState>(() => {
  if (!(unallocatedTotal.value > 0)) return 'none'
  if (!(softCap.value > 0)) return 'no-allowance'
  return unallocatedTotal.value > softCap.value ? 'over' : 'within'
})
const overSoftCap = computed(() => capState.value === 'over')
const unallocatedScale = computed(() => Math.max(unallocatedTotal.value, softCap.value))
const pctOfScale = (usd: number) =>
  unallocatedScale.value > 0 ? Math.min(100, (usd / unallocatedScale.value) * 100) : 0
const taggedWidthPct = computed(() => pctOfScale(spillTotal.value))
const untaggedWidthPct = computed(() => pctOfScale(needsTaggingTotal.value))
const softCapTickPct = computed(() =>
  unallocatedTotal.value > 0 ? (softCap.value / unallocatedTotal.value) * 100 : 0,
)

</script>

<template>
  <div class="max-w-[1440px] mx-auto px-4 sm:px-10 py-8 pb-20">
    <UiPageHead
      :title="`Hello ${firstName}.`"
      :sub="`Here's your token spend for ${monthLabel}.`"
    >
      <template #actions>
        <HomeToolStatusStrip
          :clients="[
            { tool: 'claude-code', enabled: isClientEnabled('claude-code') },
            { tool: 'copilot-cli', enabled: isClientEnabled('copilot-cli') },
            { tool: 'codex', enabled: isClientEnabled('codex') },
          ]"
          @connect="(k) => (connectGuide = k)"
        />
      </template>
    </UiPageHead>

    <UiFetchErrorBanner :error="usageError" label="your usage summary" @retry="refreshUsage" />
    <UiFetchErrorBanner :error="untaggedError" label="your untagged sessions" @retry="refreshUntagged" />
    <UiFetchErrorBanner :error="overEmissionError" label="uncorroborated-usage flags" @retry="refreshOverEmission" />
    <UiFetchErrorBanner :error="quarantinedError" label="unverified-spend flags" @retry="refreshQuarantined" />
    <UiFetchErrorBanner :error="myProjectsError" label="your assignable projects" @retry="refreshMyProjects" />
    <UiFetchErrorBanner :error="activityTypesError" label="the activity-tag vocabulary" @retry="refreshActivityTypes" />

    <UiCard v-if="isEmptyAccount" accent="harmony" class="mb-6 brand-wash" data-testid="onboarding-cta">
      <div class="flex flex-col md:flex-row md:items-center gap-5">
        <div class="flex-1">
          <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">Get started</div>
          <h2
            v-if="seenViaProviderOnly"
            class="text-xl font-bold text-carbon mt-1"
            data-testid="onboarding-headline-provider-only"
          >
            We can see your spend from your provider, but nothing is being emitted from your machine yet.
          </h2>
          <h2 v-else class="text-xl font-bold text-carbon mt-1" data-testid="onboarding-headline-new">
            No usage yet. Connect a tool to start tracking.
          </h2>
          <p v-if="seenViaProviderOnly" class="text-sm text-carbon-2 mt-1.5">
            Your provider reports {{ fmtUsd(usage?.total_cost_usd ?? 0) }} this period, so your spend is already
            counted. What is missing is the session detail (which project, which model, which conversation),
            and that only arrives once you connect a client on this machine. Full step-by-step guides live on
            your <NuxtLink to="/account" class="text-brand-harmony font-semibold hover:underline">account page</NuxtLink>.
          </p>
          <p v-else class="text-sm text-carbon-2 mt-1.5">
            Connect Claude Code, GitHub Copilot CLI or OpenAI Codex once per machine and your token spend lands here automatically,
            usually within a few minutes of your next session. Full step-by-step guides live on your
            <NuxtLink to="/account" class="text-brand-harmony font-semibold hover:underline">account page</NuxtLink>.
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2 shrink-0">
          <button
            v-if="isClientEnabled('claude-code')"
            type="button"
            class="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#D97757]/40 bg-[#D97757]/5 hover:bg-[#D97757]/12 transition-colors text-sm font-semibold text-carbon cursor-pointer"
            data-testid="onboarding-connect-desktop"
            @click="connectGuide = 'claude-desktop'"
          >
            <Icon name="logos:claude-icon" class="text-base" aria-hidden="true" />
            Connect Claude Desktop
          </button>
          <button
            v-if="isClientEnabled('claude-code')"
            type="button"
            class="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#D97757]/40 bg-[#D97757]/5 hover:bg-[#D97757]/12 transition-colors text-sm font-semibold text-carbon cursor-pointer"
            data-testid="onboarding-connect-claude"
            @click="connectGuide = 'claude-cli'"
          >
            <Icon name="logos:claude-icon" class="text-base" aria-hidden="true" />
            Connect Claude Code CLI
          </button>
          <button
            v-if="isClientEnabled('copilot-cli')"
            type="button"
            class="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-carbon/15 bg-carbon/5 hover:bg-carbon/10 transition-colors text-sm font-semibold text-carbon cursor-pointer"
            data-testid="onboarding-connect-copilot"
            @click="connectGuide = 'copilot-cli'"
          >
            <Icon name="logos:github-copilot" class="text-base" aria-hidden="true" />
            Connect Copilot
          </button>
          <button
            v-if="isClientEnabled('codex')"
            type="button"
            class="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-carbon/15 bg-carbon/5 hover:bg-carbon/10 transition-colors text-sm font-semibold text-carbon cursor-pointer"
            data-testid="onboarding-connect-codex"
            @click="connectGuide = 'codex'"
          >
            <Icon :name="clientMeta('codex').icon" class="text-base" aria-hidden="true" />
            Connect Codex
          </button>
        </div>
      </div>
    </UiCard>

    <UiAttributionStallBanner :stall="usage?.attribution_stall" class="mb-4" />

    <UiFetchErrorBanner :error="recapError" label="last month's recap" @retry="refreshRecap" />
    <HomeRecapCard
      v-if="shownRecap && recapFull"
      :recap="shownRecap"
      :first-name="firstName"
      :busy="recapBusy"
      :error="recapFailure"
      @dismiss="dismissRecap"
    />

    <div
      class="flex items-baseline flex-wrap gap-x-3 gap-y-1.5 pb-2 mb-4 border-b-2 border-brand-harmony/15"
      data-testid="month-band"
    >
      <span class="text-[18px] font-extrabold tracking-[-0.01em] text-carbon">{{ monthLabel || 'This month' }}</span>
      <span
        class="text-[22px] font-extrabold tracking-[-0.02em] text-carbon pl-3 border-l border-calm"
        style="font-variant-numeric: tabular-nums"
        data-testid="month-band-total"
      >{{ fmtUsd(monthTotal) }}</span>
      <span class="text-[12.5px] text-carbon-2" data-testid="month-band-basis">
        attributed usage · month to date · day {{ daysElapsed }} of {{ daysInMonth }}
      </span>
    </div>
    <M365HomeLine />
    <MeAssignmentNotice class="mb-5" @changed="onAssignmentsChanged" />

    <UiCard accent="harmony" class="mb-4 brand-wash" data-testid="hero-summary">
      <div data-testid="hero-figures">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div class="md:border-r md:border-brand-harmony/10 md:pr-6">
            <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">{{ hasBudgets ? 'Budgeted' : 'On projects' }} · {{ budgetedBuckets.length }} {{ budgetedBuckets.length === 1 ? 'budget' : 'budgets' }}</div>
            <div
              class="text-[40px] font-bold tracking-[-1.5px] text-carbon mt-1 leading-[1]"
              style="font-variant-numeric: tabular-nums"
              data-testid="hero-primary-figure"
              data-mtd-scalar="usage"
            >
              {{ fmtUsd(hasBudgets ? budgetedSpend : noBudgetSpend) }}
              <span v-if="hasBudgets" class="text-xl text-carbon-3 font-medium">/ {{ fmtUsd(totals.allocations) }}</span>
              <span v-else class="text-base text-carbon-3 font-medium align-middle"> · no budget allocated</span>
            </div>
            <UiPbar v-if="totals.allocations > 0" :pct="budgetedPct" :guide="usage?.quota_is_guide" size="lg" class="mt-3" />
            <div v-else class="h-2 mt-3 rounded-full bg-calm/40" :title="hasBudgets ? undefined : 'No allocation on these projects yet'" />
            <div class="text-[11px] text-carbon-3 mt-1.5" style="font-variant-numeric: tabular-nums" data-testid="hero-budgeted-share">
              <template v-if="totals.allocations > 0">{{ Math.round(budgetedPct * 100) }}% of {{ usage?.quota_is_guide ? 'your share' : 'allocated' }} · </template>day {{ daysElapsed }} of {{ daysInMonth }}
            </div>
            <div class="text-[11px] text-carbon-3 mt-1" style="font-variant-numeric: tabular-nums" data-testid="hero-projection">
              <template v-if="monthEndProjection !== null">≈{{ fmtUsd(monthEndProjection) }} by month end</template>
              <template v-else>too early to project</template>
            </div>
            <div
              v-if="noBudgetSpend > 0 && hasBudgets"
              class="text-[11px] text-carbon-3 mt-1"
              style="font-variant-numeric: tabular-nums"
              data-testid="hero-no-budget-spend"
            >
              plus {{ fmtUsd(noBudgetSpend) }} on projects with no budget set for you
            </div>
            <div
              v-if="assignedSpend > 0"
              class="text-[11px] text-carbon-3 mt-1"
              style="font-variant-numeric: tabular-nums"
              data-testid="hero-assigned-spend"
            >
              plus {{ fmtUsd(assignedSpend) }} on assigned projects
            </div>
          </div>

          <div>
            <div class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Unallocated · base allowance {{ fmtUsd(totals.base) }}</div>
            <div class="text-[40px] font-bold tracking-[-1.5px] text-carbon mt-1 leading-[1]" style="font-variant-numeric: tabular-nums">
              {{ fmtUsd(unallocatedTotal) }}
            </div>
            <div
              class="relative flex h-2.5 mt-3 rounded-full bg-calm-2 overflow-hidden"
              role="img"
              :aria-label="`Unallocated ${fmtUsd(unallocatedTotal)}: tagged ${fmtUsd(spillTotal)}, untagged ${fmtUsd(needsTaggingTotal)}, against a base allowance of ${fmtUsd(totals.base)}`"
              data-testid="unallocated-bar"
            >
              <div class="h-full bg-brand-harmony" :style="{ width: taggedWidthPct + '%' }" data-testid="unallocated-bar-tagged" />
              <div class="h-full bg-rag-amber" :style="{ width: untaggedWidthPct + '%' }" data-testid="unallocated-bar-untagged" />
              <span
                v-if="overSoftCap"
                class="absolute inset-y-0 w-0.5 rounded-sm bg-carbon/60"
                :style="{ left: softCapTickPct + '%' }"
                aria-hidden="true"
                data-testid="unallocated-soft-cap-tick"
              />
            </div>
            <div class="text-[12px] text-carbon-2 mt-1.5 flex flex-wrap gap-x-3" style="font-variant-numeric: tabular-nums">
              <span>tagged {{ fmtUsd(spillTotal) }}</span>
              <span>untagged {{ fmtUsd(needsTaggingTotal) }}</span>
              <span v-if="dismissedTotal > 0" class="text-carbon-3" data-testid="hero-dismissed">dismissed {{ fmtUsd(dismissedTotal) }}</span>
              <span
                v-if="untaggableTotal > 0"
                class="text-carbon-3"
                data-testid="hero-untaggable"
                title="Usage the providers reported with no session behind it: Claude Chat, the Copilot coding agent, and the other non-Code surfaces. It counts toward your unallocated total and your base allowance like every other dollar; there is just no session on it to tag, so it is not in the tagging list below."
              >no session {{ fmtUsd(untaggableTotal) }}</span>
              <span
                v-if="frozenTotal > 0"
                class="text-carbon-3"
                data-testid="hero-frozen"
                title="Left over on usage that partly counts towards a budget that has ended. Usage on an ended budget stays there, so these rows can't be changed and are not in your needs-tagging list."
              >can't be changed {{ fmtUsd(frozenTotal) }}</span>
            </div>
            <div class="text-[11px] text-carbon-3 mt-1" style="font-variant-numeric: tabular-nums" data-testid="hero-unallocated-state">
              <template v-if="capState === 'over'">Above the cap · {{ fmtUsd(needsTaggingTotal) }} undecided</template>
              <template v-else-if="capState === 'no-allowance'">No allowance configured</template>
              <template v-else-if="capState === 'within'">Within your allowance</template>
              <template v-else>Nothing outside a budget this month</template>
            </div>
          </div>
        </div>
      </div>

      <UiFreshness v-if="!isEmptyAccount" :minutes="usage?.freshness_minutes_ago" class="mt-4" />
    </UiCard>

    <template v-if="shownRecap && !recapFull">
      <HomeRecapCard
        v-if="recapExpanded"
        :recap="shownRecap"
        :first-name="firstName"
        :busy="recapBusy"
        :error="recapFailure"
        @dismiss="dismissRecap"
      />
      <HomeRecapLine
        v-else
        :recap="shownRecap"
        :busy="recapBusy"
        :error="recapFailure"
        @expand="recapExpanded = true"
        @dismiss="dismissRecap"
      />
    </template>

    <MeLensDisclosure
      variant="line"
      :disclosure="usage?.disclosure"
      class="mb-6"
    />

    <HomeRecentSpendStrip />

    <div class="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-6">
      <UiCard flush class="lg:col-span-2">
        <div class="px-6 pt-6 pb-4 border-b border-calm-2 flex items-end justify-between gap-4">
          <div>
            <div class="text-lg font-bold text-carbon">Your budgeted spend</div>
            <div class="text-xs text-carbon-3 mt-1">
              Attributed usage against your share of each budget, highest % first. An even share is a guide, not a limit.
            </div>
          </div>
          <NuxtLink to="/inbox" class="text-xs text-brand-harmony font-bold hover:underline shrink-0">
            Alerts →
          </NuxtLink>
        </div>
        <UiEmptyState
          v-if="sortedBuckets.length === 0"
          headline="No project assignments yet"
          sub="Ask your admin to assign you to a project; it'll show here."
        />
        <ul v-else class="divide-y divide-calm-2" data-testid="project-bucket-list">
          <li
            v-for="bucket in sortedBuckets"
            :key="bucket.project_code"
            class="px-6 py-4"
            :data-active="bucket.is_active_now ? 'true' : 'false'"
            :data-ended="bucket.ended ? 'true' : 'false'"
            :class="bucket.ended ? 'opacity-70' : ''"
            :data-testid="`usage-bucket-${bucket.project_code}`"
          >
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm font-bold text-carbon truncate">{{ bucket.display_name }}</span>
                  <span
                    v-if="bucket.ended"
                    class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold bg-calm-2 text-carbon-2"
                    title="This project has ended. Its pre-end spend is still counted; new spend spills to unallocated until re-tagged."
                    data-testid="ended-badge"
                  >
                    Ended
                  </span>
                  <span
                    v-if="bucket.tools.length"
                    class="inline-flex items-center gap-1 shrink-0"
                    :aria-label="bucket.tools.map((t) => clientMeta(t).name).join(', ') + ' contributed'"
                    data-testid="bucket-clients"
                  >
                    <Icon
                      v-for="t in bucket.tools"
                      :key="t"
                      :name="clientMeta(t).icon"
                      class="text-sm"
                      :title="clientMeta(t).name"
                    />
                  </span>
                  <span
                    v-if="bucket.is_active_now"
                    class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[10px] font-bold bg-brand-zeal-lite text-brand-zeal-ink"
                    data-testid="active-now-badge"
                  >
                    <span class="inline-block w-1.5 h-1.5 rounded-full bg-brand-zeal animate-pulse" aria-hidden="true" />
                    Active
                  </span>
                  <span
                    v-if="bucket.source === 'contributed' && !bucket.assigned_only"
                    class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold bg-brand-hunger-lite text-brand-heart"
                    title="You contributed spend to this project this month but aren't formally assigned to it."
                    data-testid="contributed-badge"
                  >
                    Contributed
                  </span>
                </div>
                <div class="text-[11px] text-carbon-3 font-mono mt-0.5">{{ bucket.project_code }}</div>
              </div>
              <div class="text-right shrink-0" style="font-variant-numeric: tabular-nums">
                <div class="text-sm font-bold text-carbon">{{ fmtUsd(bucket.cost_usd) }}</div>
                <div v-if="bucket.assigned_only" class="text-[11px] text-carbon-3" :data-testid="`bucket-assigned-${bucket.project_code}`">assigned</div>
                <div v-else class="text-[11px] text-carbon-3">{{ bucketBudgetText(bucket) }}</div>
              </div>
            </div>
            <div class="flex items-center gap-2 mt-2">
              <template v-if="bucket.pace !== 'no-budget'">
                <UiPbar :pct="bucket.pct" :guide="bucket.budget_share === 'even'" size="lg" class="flex-1" />
                <UiBadge v-if="bucket.budget_share !== 'even'" :kind="budgetPaceKind(bucket.pace)" :data-testid="`pace-${bucket.project_code}`">
                  {{ budgetPaceLabel(bucket.pace) }}
                </UiBadge>
              </template>
              <span v-else-if="!bucket.assigned_only && (!bucket.budget_share || bucket.budget_share === 'no-budget')" class="flex-1 text-right text-[11px] text-carbon-3">no budget set</span>
            </div>
            <div
              v-if="bucket.pace === 'pace-over' && bucket.paceProjection !== null"
              class="text-right text-[11px] text-carbon-3 mt-1"
              style="font-variant-numeric: tabular-nums"
              :data-testid="`pace-projection-${bucket.project_code}`"
            >on pace for ~{{ fmtUsd(bucket.paceProjection) }} by {{ monthEndLabel || 'month end' }}</div>
          </li>
        </ul>
      </UiCard>

      <UiCard flush data-testid="spill-card">
        <div class="px-6 pt-6 pb-4 border-b border-calm-2 flex items-end justify-between gap-4">
          <div>
            <div class="text-lg font-bold text-carbon">Tagged spend</div>
            <div class="text-xs text-carbon-3 mt-1">
              Attributed usage categorised with an activity, not on a budget.
            </div>
          </div>
          <span class="text-lg font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtUsd(spillTotal) }}</span>
        </div>
        <ul v-if="spillByActivity.length" class="divide-y divide-calm-2">
          <li v-for="row in spillByActivity" :key="row.activity">
            <button
              type="button"
              class="w-full px-6 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-brand-harmony-sheer/40 transition-colors"
              :data-testid="`tagged-${row.activity}`"
              :title="`See how ${row.activity} broke down: models, lanes, sessions`"
              @click="openActivityDetail(row.activity)"
            >
              <div class="min-w-0">
                <div class="text-sm font-semibold text-carbon capitalize truncate">{{ row.activity }}</div>
                <div class="flex items-center gap-1.5 mt-1">
                  <Icon
                    v-for="t in row.tools"
                    :key="t"
                    :name="clientMeta(t).icon"
                    class="text-sm"
                    :title="clientMeta(t).name"
                  />
                  <span class="text-[11px] text-carbon-3">{{ row.count }} {{ row.count === 1 ? 'session' : 'sessions' }}</span>
                </div>
              </div>
              <span class="text-sm font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtUsd(row.total) }}</span>
            </button>
          </li>
        </ul>
        <div v-else class="px-6 py-10 text-center text-xs text-carbon-2">
          Nothing tagged off-budget: your categorised spend is all on a budget.
        </div>
      </UiCard>
    </div>


    <HomeRepoGroupOffer
      :groups="repoGroups"
      :projects="myProjects?.projects ?? []"
      :sessions="untagged?.sessions ?? []"
      @changed="onWorklistChanged"
    />
    <HomeCopilotDefaultProjectOffer
      v-if="copilotDefault?.available !== false"
      :projects="myProjects?.projects ?? []"
      :current="copilotDefault"
      :copilot-days="copilotDaysWaiting"
      @changed="onWorklistChanged"
    />

    <HomeNeedsTaggingPanel
      :sessions="needsTaggingSessions"
      :unaccounted="unaccounted"
      :dismissed="dismissedItems"
      :m365-sessions="untagged?.m365_sessions ?? []"
      :summary="worklistSummary"
      :load-failed="!!untaggedError"
      :suggestions="suggestions"
      @tag-session="openTagSession"
      @tag-day="openTagUnaccounted"
      @tag-m365="openTagM365"
      @day-detail="openProviderDayDetail"
      @tag-bulk="openTagBulk"
      @changed="onWorklistChanged"
    >
      <template #empty-offer>
        <HomeWorklistOffer
          :project-count="offerProjectCount"
          :has-default-project="offerHasDefault"
        />
      </template>
    </HomeNeedsTaggingPanel>

    <UiCard v-if="overEmissionFlags.length" accent="harmony" data-testid="over-emission-section" class="mb-4">
      <UiEyebrow>Needs review · uncorroborated usage</UiEyebrow>
      <p class="text-xs text-carbon-2 mt-2">
        On these days your tools reported more than the provider's bill confirms. Review the sessions and either flag the one that's wrong, mark it correct, or escalate.
      </p>
      <p v-if="overEmissionResolveError" class="text-xs text-rag-red mt-2" role="alert" data-testid="over-emission-error">
        {{ overEmissionResolveError }}
      </p>

      <div class="mt-3 space-y-3">
        <div
          v-for="f in overEmissionFlags"
          :key="f.id"
          class="rounded-lg border border-rag-amber/30 bg-rag-amber/5 px-4 py-3"
          :data-testid="`over-emission-flag-${f.id}`"
        >
          <div class="flex items-start justify-between gap-3 flex-wrap">
            <div class="text-sm text-carbon">
              <Icon :name="clientMeta(f.tool).icon" class="text-base align-middle mr-1" :title="clientMeta(f.tool).name" />
              <span class="font-bold">{{ flagDay(f.day) }}</span>:
              your tools reported <span class="font-semibold">{{ fmtUsd(f.otel_usd) }}</span>
              and the provider bill is <span class="font-semibold">{{ fmtUsd(f.api_usd) }}</span>,
              so <span class="font-bold text-rag-amber">{{ fmtUsd(f.over_usd) }}</span> is uncorroborated.
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolvingFlag === f.id"
                :data-testid="`over-emission-accept-${f.id}`"
                @click="resolveOverEmission(f.id, 'accept')"
              >
                It's all correct
              </UiButton>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolvingFlag === f.id"
                :data-testid="`over-emission-escalate-${f.id}`"
                @click="resolveOverEmission(f.id, 'escalate')"
              >
                Escalate
              </UiButton>
            </div>
          </div>

          <ul v-if="f.sessions.length" class="mt-3 divide-y divide-rag-amber/15 rounded-md border border-rag-amber/15 bg-white/60">
            <li
              v-for="s in f.sessions"
              :key="s.conversation_id"
              class="flex items-center gap-3 px-3 py-2.5"
            >
              <div class="min-w-0 flex-1">
                <div class="text-xs text-carbon truncate">
                  <span class="font-mono text-carbon-2">{{ s.conversation_id.slice(0, 13) }}</span>
                  <span class="text-carbon-3"> · {{ fmtTokens(s.tokens) }} tokens</span>
                </div>
                <div class="text-[11px] text-carbon-3 mt-0.5">
                  {{ fmtTimeAgo(s.first_event) }} → {{ fmtTimeAgo(s.last_event) }}
                </div>
              </div>
              <span class="text-sm font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtUsd(s.cost_usd) }}</span>
              <UiButton
                kind="ghost"
                size="sm"
                :disabled="resolvingFlag === f.id"
                :data-testid="`over-emission-quarantine-${s.conversation_id}`"
                @click="resolveOverEmission(f.id, 'quarantine', s.conversation_id)"
              >
                Flag as wrong
              </UiButton>
            </li>
          </ul>
          <p v-else class="text-[11px] text-carbon-3 mt-2">
            No sessions on record for this day. Accept or escalate to resolve.
          </p>
        </div>
      </div>
    </UiCard>

    <HomeFlagsHandedOn :flags="flagsHandedOn" :day-label="flagDay" />

    <ActivityCard
      ref="activityCard"
      :quarantined="quarantined?.sessions ?? []"
      @open-session="openSessionDetail"
      @open-provider-day="providerDayDetailId = $event"
      @retag="openTag"
    />

    <HomeOtherSurfacesPanel
      v-if="usage?.surfaces?.length"
      :surfaces="usage.surfaces"
      :month-to-date="usage.month_to_date"
    />

    <HomeTagSessionDialog
      :target="tagSession"
      :projects="myProjects?.projects ?? []"
      :activity-types="activityTypes?.activity_types ?? []"
      @close="tagSession = null"
      @saved="onTagSaved"
    />
    <HomeTagSavedNote :note="tagSavedNote" @dismiss="tagSavedNote = null" />

    <SessionDetailDrawer :session-id="sessionDetailId" @close="sessionDetailId = null" />

    <ProviderDayDetailDrawer
      :record-id="providerDayDetailId"
      @close="providerDayDetailId = null"
    />

    <ActivityDetailDrawer
      :activity="activityDetailName"
      @close="activityDetailName = null"
      @open-session="openSessionDetail"
    />

    <ConnectClientDialog :kind="connectGuide" @close="connectGuide = null" />
  </div>
</template>

<style scoped>
.brand-wash {
  background:
    radial-gradient(ellipse 60% 80% at 100% 0%, rgba(212, 14, 140, 0.08), transparent 60%),
    radial-gradient(ellipse 70% 90% at 0% 100%, rgba(89, 144, 240, 0.06), transparent 60%),
    var(--white);
}
</style>
