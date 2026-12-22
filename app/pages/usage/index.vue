<script setup lang="ts">
import { CODEX_PRICING_LABEL, type CodexPricing, type CodexProviderRemainder } from '#shared/usage/openai-surface'
import { computed, ref } from 'vue'
import UsageDayPanel from '../../components/usage/DayPanel.vue'
import { useDayPanel } from '../../composables/useDayPanel'
import type { TagTarget as DialogTagTarget } from '../../components/home/TagSessionDialog.vue'
import { useActivityFirstPage } from '../../composables/useActivityFirstPage'
import { useProjectSuggestions } from '../../composables/useProjectSuggestions'
import { useMyProjects } from '../../composables/useMyProjects'
import { provideReportStateKeys, WINDOW_STATE_KEYS } from '../../composables/useReportState'
import { fmtProviderDayAmount, fmtTokens } from '../../composables/useFormat'
import { modelDisplay } from '../../composables/useModelDisplay'
import { projectedMonthEnd } from '../../composables/useRagState'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import ModelSplitPanel from '../../components/reporting/ModelSplitPanel.vue'
import BudgetStateCell from '../../components/reporting/BudgetStateCell.vue'
import DateRangeControl from '../../components/reporting/DateRangeControl.vue'
import CcHeaderNotes from '../../components/reporting/cost-centre/CcHeaderNotes.vue'
import { ADVISORY_INFO, advisorySentence } from '#shared/usage/advisory-copy'
import InfoDot from '../../components/ui/InfoDot.vue'
import InsightTrials from '../../components/usage/InsightTrials.vue'
import type { InsightTrial } from '#shared/usage/insight-trial'
import MeHeroTiles from '../../components/me/MeHeroTiles.vue'
import ActivityCard from '../../components/me/ActivityCard.vue'
import M365MyUsageCard from '../../components/m365/MyUsageCard.vue'
import MyAiCards from '../../components/ai-budget/MyAiCards.vue'
import ReportingLineCard from '../../components/reporting/ReportingLineCard.vue'
import { useMyAiBudget } from '../../composables/useMyAiBudget'
import { AI_TOOL_LABEL, type AiToolClass, type MyAiProjectRow } from '#shared/usage/me-ai-budget'
import { rowAmountText, splitHasUnpriced, toolAmountText } from '../../components/ai-budget/view-state'
import type { MeHeroTileWire, MeHeroWindowWire } from '../../components/me/MeHeroTiles.vue'
import type { LensDisclosureData } from '../../components/me/LensDisclosure.vue'
import type { WorklistDay, WorklistM365Session, WorklistResponse, WorklistSession } from '#shared/schemas/worklist'
import type { TagSaveResult } from '#shared/usage/counts-towards'
import { personalLensCopy, type SpendLens } from '#shared/usage/lens'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import { ECON_MIN_SESSIONS } from '#shared/usage/session-economics'
import AssignedFreshnessNote from '../../components/projects/AssignedFreshnessNote.vue'
import TotalsFreshnessChip from '../../components/projects/TotalsFreshnessChip.vue'
import type { DriverRow, ProviderState, ReportCoverageMeta } from '#shared/reports/types'
import type {
  DaySpend,
  Finding,
  ModelDaySpend,
  ModelSpend,
  RunRate,
  TokenTypeSpend,
} from '#shared/schemas/usage'

type QuotaProjection =
  | { state: 'no-quota' }
  | { state: 'no-spend' }
  | { state: 'exhausted'; over_usd: string }
  | { state: 'projected'; date: string }
  | { state: 'not-at-this-pace' }
  | { state: 'shared' }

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
    projection: QuotaProjection
    counted?: { usd: string; assigned_usd: string; run_rate: RunRate }
    basis?: 'claude'
  } | null
}

interface ContextResidencyLeg {
  window: { from: string; to: string }
  segments: { band: string; costUsd: number }[]
  remainder: { costUsd: number; reason: string; label: string } | null
  totalUsd: number | null
  detailNote?: string | null
}

interface SessionEconomicsLeg {
  sessions: number
  medianUsd: number | null
  p90Usd: number | null
  topShare: { n: number; pct: number | null }
  arm: 'otel'
}

interface ModelMixLeg {
  rows: { key: string; label: string; cost_usd: string; tokens: number; gap_reason: string | null }[]
  total_usd: string
}

interface WhereItWentRow {
  project_id: string
  code: string
  display_name: string
  mine_usd: string
  project_total_usd?: string
  project_total_lower_bound?: true
  is_member: boolean
  allocation_usd?: string | null
  totals_freshness?: AssignedFreshness
  assigned?: true
}

interface ClaudeEngagementLeg {
  sessions: number
  active_days: number
  web_searches: number | null
  web_searches_note?: string | null
  surfaces: { tool: string; usd: string }[]
}
interface CopilotEngagementLeg {
  interactions: number | null
  locKept: number | null
  locSuggested: number | null
  locDeleted: number | null
  locSuggestedToDelete: number | null
  keptPct: number | null
  generationActivity: number | null
  acceptanceActivity: number | null
  languages: { language: string; sharePct: number }[] | null
  models: { model: string; sharePct: number }[] | null
  harnesses: { harness: string; sharePct: number }[] | null
  ideActivityExcluded: boolean
  surfaces?:
    | { mode: 'money'; items: { surface: string; label: string; usd: string }[] }
    | { mode: 'labels'; items: { surface: string; label: string }[] }
    | null
}

interface ConsumptionResp {
  codex?: {
    tokens: number
    estimated_usd: string | null
    attributed_usd?: string | null
    openai_credit_estimate?: string | null
    pricing?: CodexPricing
  }
  codex_provider?: CodexProviderRemainder
  headline: Headline
  disclosure: LensDisclosureData
  month: {
    spend_usd: string
    tokens: number
    quota_usd: string
    base_allowance_usd: string
    allocation_usd: string
    quota_is_guide?: boolean
    run_rate: RunRate
  }
  window_days: number
  series: DaySpend[]
  series_by_model: ModelDaySpend[]
  mix: {
    by_model: ModelSpend[]
    by_token_type: TokenTypeSpend[]
    buckets: { project_code: string; display_name: string; cost_usd: string }[]
    tagged_spend: { activity: string; cost_usd: string }[]
    unallocated: {
      total_cost_usd: string
      untagged_cost_usd: string
      needs_tagging_count: number
      needs_tagging_sessions?: number
      needs_tagging_days?: number
    }
  }
  fidelity: { window_cost_usd: string; advisory_cost_usd: string }
  insights: Finding[]
  trials?: InsightTrial[]
  finops_sees_insights?: boolean
  freshness_minutes_ago: number | null
  aggregate_refreshed_minutes_ago: number | null
  hero_tiles?: { window: MeHeroWindowWire; tiles: MeHeroTileWire[] }
  provider_truth: { month: string; mtd_usd: string; run_rate: RunRate }
  page_freshness: {
    telemetry_minutes_ago: number | null
    aggregate_minutes_ago: number | null
    provider_feed_minutes_ago: number | null
    worst_minutes_ago: number | null
  }
  attribution_stall?: { since: string } | null
  providerStates?: ProviderState[]
  coverage?: ReportCoverageMeta | null
  context_residency?: ContextResidencyLeg
  session_economics?: SessionEconomicsLeg
  model_mix?: ModelMixLeg
  where_it_went?: {
    total_usd: string
    untagged_usd: string
    totals_freshness?: AssignedFreshness | null
    no_project?: {
      worklist_usd: string
      activity_tagged_usd: string
      dismissed_usd: string
      untaggable_usd: string
      frozen_usd?: string
    }
    rows: WhereItWentRow[]
  }
  engagement?: { claude: ClaudeEngagementLeg | null; copilot: CopilotEngagementLeg | null; codex?: { sessions: number; active_days: number } | null }
}

const { session, ensure } = useSession()
await ensure()

const windowDays = ref<30 | 90>(30)
const stackByModel = ref(false)
const { openDay, chartEl: trendChartEl, open: openDayPanel, close: closeDay } = useDayPanel()

const lane = usePersonalLens()

//
provideReportStateKeys(WINDOW_STATE_KEYS)
const rs = useReportState()

const usageFetch = useFetch<ConsumptionResp>(
  '/api/v1/me/usage',
  {
    query: computed(() => ({
      window: windowDays.value,
      lane: lane.value,
      month: rs.month.value ?? undefined,
      from: rs.from.value ?? undefined,
      to: rs.to.value ?? undefined,
    })),
    lazy: true,
  },
)
const { data, refresh, pending, error } = usageFetch

const ai = useMyAiBudget(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
}))
const refreshUsage = () => Promise.all([refresh(), ai.on.value ? ai.read() : Promise.resolve()])

useRefreshOnVisible(refreshUsage)
const aiQuota = computed(() => {
  const m = data.value?.month
  return m ? { total_usd: m.quota_usd, base_allowance_usd: m.base_allowance_usd, allocation_usd: m.allocation_usd, quota_is_guide: m.quota_is_guide } : null
})
const AI_COLOUR: Record<AiToolClass, string> = {
  codex: 'var(--lane-openai)',
  claude: 'var(--lane-claude)',
  'github-copilot': 'var(--lane-copilot)',
  'm365-copilot': 'var(--lane-m365)',
  other: 'var(--lane-claude-other)',
}
const aiRows = computed(() => {
  const out = new Map<string, MyAiProjectRow>()
  for (const r of ai.data.value?.where_it_went ?? []) out.set(r.project_id ?? '', r)
  return out
})
const splitFor = (projectId: string | null) => (ai.on.value ? (aiRows.value.get(projectId ?? '')?.by_tool ?? []) : [])
const splitTotalFor = (projectId: string | null) => (ai.on.value ? (aiRows.value.get(projectId ?? '')?.total_usd ?? null) : null)
const rowUnpriced = (projectId: string | null) => splitHasUnpriced(splitFor(projectId))
// why(invariant): the project total is a lower bound when anyone's usage in it has no price (the server's flag), or the viewer's own split says theirs has none.
const rowLowerBound = (r: WhereItWentRow) => r.project_total_lower_bound === true || rowUnpriced(r.project_id)

const headline = computed(() => data.value?.headline ?? null)
const quota = computed(() => headline.value?.quota ?? null)
const runRate = computed(() => headline.value?.run_rate ?? null)
const resolvedLane = computed<SpendLens>(() => headline.value?.lane ?? lane.value)
const laneSwitching = computed(() => lane.value !== resolvedLane.value)
const shownLane = computed<SpendLens>({
  get: () => resolvedLane.value,
  set: (v: SpendLens) => {
    lane.value = v
  },
})
const windowIsMonth = computed(() => data.value?.hero_tiles?.window?.is_month ?? true)
const lensCopy = computed(() => personalLensCopy(resolvedLane.value, windowIsMonth.value))
const LENS_CAPTIONS = computed<Record<SpendLens, string>>(() => ({
  usage: personalLensCopy('usage', windowIsMonth.value).caption,
  chargeback: personalLensCopy('chargeback', windowIsMonth.value).caption,
}))

const heroTiles = computed<MeHeroTileWire[]>(() => data.value?.hero_tiles?.tiles ?? [])
const tilesWindow = computed<MeHeroWindowWire | null>(() => data.value?.hero_tiles?.window ?? null)
const bandTotalUsd = computed(
  () => heroTiles.value[0]?.value_usd ?? headline.value?.mtd_usd ?? '0',
)

function monthWord(m: string | null | undefined): string {
  if (!m) return ''
  const [y, mm] = m.split('-')
  if (!y || !mm) return m
  return new Date(Date.UTC(Number(y), Number(mm) - 1, 1)).toLocaleString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}
const windowLabel = computed(() => {
  const w = tilesWindow.value
  if (!w) return monthWord(headline.value?.month)
  if (w.is_month) return monthWord(w.month)
  return `${w.from} → ${w.to}`
})
const windowDayLine = computed(() => {
  const w = tilesWindow.value
  if (!w?.is_month || w.days_elapsed == null || w.days_in_month == null) return null
  return w.days_elapsed < w.days_in_month || headline.value?.run_rate.is_projection
    ? `day ${w.days_elapsed} of ${w.days_in_month}`
    : `day ${w.days_elapsed} of ${w.days_in_month}`
})
const monthEndLabel = computed(() => {
  const w = tilesWindow.value
  if (!w?.is_month || !w.month || !(w.days_in_month ?? 0)) return null
  const [y, mm] = w.month.split('-')
  if (!y || !mm) return null
  return new Date(Date.UTC(Number(y), Number(mm) - 1, w.days_in_month!)).toLocaleString('en-GB', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
})

const { settledThrough: chartEndDay, today: chartPartialDay } = useServerClock()
const modelKeyOrder = computed(() => data.value?.mix.by_model.map((m) => m.model) ?? [])
const stackedRows = computed(() =>
  (data.value?.series_by_model ?? []).map((r) => ({ day: r.day, key: r.model, value: Number(r.cost_usd) })),
)
const advisory = computed(() => Number(data.value?.fidelity.advisory_cost_usd ?? 0))
const copilotCoverageUnknown = computed(() => {
  const c = data.value?.coverage
  return c?.applicable === true && (c.denominator == null || c.connected < c.denominator)
})

const residency = computed(() => data.value?.context_residency ?? null)
const RESIDENCY_COLOURS = ['bg-brand-harmony', 'bg-rag-amber', 'bg-brand-zeal', 'bg-calm-2']
const residencySegments = computed(() => {
  const r = residency.value
  if (!r || r.totalUsd === null || r.totalUsd <= 0) return []
  const total = r.totalUsd
  return r.segments.map((s, i) => ({
    ...s,
    pct: (s.costUsd / total) * 100,
    colour: RESIDENCY_COLOURS[i % RESIDENCY_COLOURS.length],
  }))
})
const residencyRemainderPct = computed(() => {
  const r = residency.value
  if (!r?.remainder || r.totalUsd === null || r.totalUsd <= 0) return 0
  return (r.remainder.costUsd / r.totalUsd) * 100
})
const residencyPremium = computed(() => {
  const segs = residencySegments.value
  if (segs.length < 2) return null
  const usd = segs.slice(1).reduce((a, s) => a + s.costUsd, 0)
  const pct = segs.slice(1).reduce((a, s) => a + s.pct, 0)
  return { usd, pct, bands: segs.slice(1).map((s) => s.band).join(' + ') }
})

const econ = computed(() => data.value?.session_economics ?? null)
const econOtherShare = computed(() => {
  const pct = econ.value?.topShare.pct
  return pct == null ? null : Math.max(0, 100 - pct)
})

const modelDenominator = computed(() => Number(data.value?.model_mix?.total_usd ?? 0))
const modelRows = computed<DriverRow[] | null>(() => {
  const mm = data.value?.model_mix
  if (!mm) return null
  const denom = modelDenominator.value
  return mm.rows.map((r) => ({
    key: r.key,
    label: r.label,
    usd: Number(r.cost_usd),
    sharePct: denom > 0 ? Number(r.cost_usd) / denom : 0,
    spendClass: 'indicative' as const,
    ...(r.gap_reason ? { gap_reason: r.gap_reason } : {}),
  }))
})

const whereItWent = computed(() => data.value?.where_it_went ?? null)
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
  const w = tilesWindow.value
  if (!w?.is_month || w.days_elapsed == null || w.days_in_month == null) return null
  if (!('allocation_usd' in r) || r.allocation_usd == null) return null
  return projectedMonthEnd(Number(r.project_total_usd), w.days_elapsed, w.days_in_month)
}
const hasAssignedRow = computed(() => (whereItWent.value?.rows ?? []).some((r) => r.assigned === true))
function rowBudgetUsd(r: WhereItWentRow): number | null | undefined {
  if (!('allocation_usd' in r)) return undefined
  return r.allocation_usd == null ? null : Number(r.allocation_usd)
}

const claudeEng = computed(() => data.value?.engagement?.claude ?? null)
const copilotEng = computed(() => data.value?.engagement?.copilot ?? null)
const codexEng = computed(() => data.value?.engagement?.codex ?? null)
const SURFACE_COLOURS = ['bg-brand-hunger', 'bg-lane-claude-ai', 'bg-brand-zeal', 'bg-calm-2']
const claudeSurfaces = computed(() => {
  const c = claudeEng.value
  if (!c?.surfaces.length) return []
  const total = c.surfaces.reduce((a, s) => a + Number(s.usd), 0)
  if (total <= 0) return []
  return c.surfaces.map((s, i) => ({
    tool: s.tool,
    pct: (Number(s.usd) / total) * 100,
    colour: SURFACE_COLOURS[i % SURFACE_COLOURS.length],
  }))
})
const LANG_COLOURS = ['bg-brand-vision', 'bg-brand-harmony', 'bg-brand-zeal', 'bg-calm-2']
const copilotLanguages = computed(() =>
  (copilotEng.value?.languages ?? []).map((l, i) => ({
    ...l,
    colour: LANG_COLOURS[i % LANG_COLOURS.length],
  })),
)
const HARNESS_COLOURS = ['bg-brand-zeal', 'bg-calm-2']
const copilotHarnesses = computed(() =>
  (copilotEng.value?.harnesses ?? []).map((h, i) => ({
    ...h,
    colour: HARNESS_COLOURS[i % HARNESS_COLOURS.length],
  })),
)
const copilotHasDetail = computed(() => {
  const c = copilotEng.value
  if (!c) return false
  return (
    c.interactions != null ||
    (c.locKept != null && c.locSuggested != null) ||
    (c.locDeleted != null && c.locSuggestedToDelete != null) ||
    copilotLanguages.value.length > 0 ||
    copilotHarnesses.value.length > 0 ||
    c.ideActivityExcluded ||
    (c.surfaces?.items.length ?? 0) > 0
  )
})
const copilotNoSuggestions = computed(() => {
  const c = copilotEng.value
  return c != null && c.locSuggested === 0 && (c.locSuggestedToDelete == null || c.locSuggestedToDelete === 0)
})
function fmtLines(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

const GROUP_LABEL: Record<string, string> = {
  'tool-mastery': 'Tool mastery',
  'context-management': 'Context management',
  'session-hygiene': 'Session hygiene',
}
const trying = ref<string | null>(null)
async function startTrial(id: string) {
  trying.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/try`, { method: 'POST' })
    await refresh()
  } finally {
    trying.value = null
  }
}
async function stopTrial(id: string) {
  trying.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/try`, { method: 'DELETE' })
    await refresh()
  } finally {
    trying.value = null
  }
}
const dismissing = ref<string | null>(null)
async function dismiss(id: string) {
  dismissing.value = id
  try {
    await $fetch(`/api/v1/me/insights/${id}/ack`, { method: 'POST' })
    await refresh()
  } finally {
    dismissing.value = null
  }
}

const taggedByActivity = computed(() =>
  (data.value?.mix.tagged_spend ?? []).filter((t) => t.activity && Number(t.cost_usd) > 0),
)
const activityDetailName = ref<string | null>(null)
const sessionDetailId = ref<string | null>(null)
function openActivityDetail(activity: string) {
  activityDetailName.value = activity
}
function openSessionDetail(sessionId: string) {
  sessionDetailId.value = sessionId
}

const { data: untagged, refresh: refreshUntagged, error: untaggedError } = useFetch<WorklistResponse>(
  '/api/v1/me/sessions/untagged',
  { default: () => ({ sessions: [], unaccounted: [], dismissed: { sessions: [], unaccounted: [] } }), lazy: true },
)
const { suggestions, refreshSuggestions } = useProjectSuggestions()
const unaccounted = computed(() => untagged.value?.unaccounted ?? [])
const dismissedItems = computed(
  () => untagged.value?.dismissed ?? { sessions: [], unaccounted: [] },
)
const needsTaggingSessions = computed(() => (untagged.value?.sessions ?? []).filter((s) => !s.activity))
const worklistSummary = computed(() => ({
  untagged_cost_usd: data.value?.mix.unallocated?.untagged_cost_usd ?? '0.00',
  needs_tagging_count: data.value?.mix.unallocated?.needs_tagging_count ?? 0,
  needs_tagging_sessions: data.value?.mix.unallocated?.needs_tagging_sessions ?? 0,
  needs_tagging_days: data.value?.mix.unallocated?.needs_tagging_days ?? 0,
}))

const activityCard = ref<{ refresh: () => Promise<void> } | null>(null)
const m365Card = ref<{ refresh: () => Promise<void> } | null>(null)
interface QuarantinedRow {
  session_id: string
  instance_id: string
  cost_usd: string
}
const { data: quarantined } = useFetch<{ sessions: QuarantinedRow[] }>(
  '/api/v1/me/quarantined-spend',
  { default: () => ({ sessions: [] }), lazy: true },
)
const { data: myProjects } = useMyProjects()
const { data: activityTypes } = useFetch<{ activity_types: { label: string; is_standard: boolean; is_mine: boolean }[] }>(
  '/api/v1/me/activity-types',
  { default: () => ({ activity_types: [] }), lazy: true },
)
useActivityFirstPage()
await usageFetch

type TagTarget = DialogTagTarget
const tagSession = ref<TagTarget | null>(null)
const providerDayDetailId = ref<string | null>(null)
function openTag(t: TagTarget) {
  tagSession.value = t
}
function openProviderDayDetail(u: WorklistDay) {
  providerDayDetailId.value = u.id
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
const tagSavedNote = ref<string | null>(null)
async function onTagSaved(result?: TagSaveResult) {
  tagSession.value = null
  tagSavedNote.value = result?.note ?? null
  await Promise.all([refreshUntagged(), refreshUsage(), refreshSuggestions(), activityCard.value?.refresh() ?? Promise.resolve(), m365Card.value?.refresh() ?? Promise.resolve()])
}
async function onWorklistChanged() {
  await Promise.all([refreshUntagged(), refreshUsage(), refreshSuggestions()])
}
async function onAssignmentsChanged() {
  await Promise.all([refreshUntagged(), refreshUsage(), activityCard.value?.refresh() ?? Promise.resolve()])
}
</script>

<template>
  <div v-if="session" class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="my-consumption">
    <UiPageHead
      title="My usage"
      sub="What you spent, where it went, and what you could change."
      :crumbs="['My usage']"
    >
      <template #actions>
        <NuxtLink to="/usage/playbook">
          <UiButton kind="ghost" size="sm" data-testid="playbook-link">Optimisation playbook</UiButton>
        </NuxtLink>
      </template>
    </UiPageHead>

    <div v-if="data" class="space-y-5">
      <UiAttributionStallBanner :stall="data.attribution_stall" />

      <MeAssignmentNotice with-default @changed="onAssignmentsChanged" />

      <div class="flex items-start justify-between gap-3 flex-wrap">
        <div class="flex items-start gap-3 flex-wrap">
          <ReportingLaneToggle v-model="shownLane" :captions="LENS_CAPTIONS" />
          <span class="mt-1.5">
            <MeLensDisclosure :disclosure="data.disclosure" />
          </span>
          <span
            v-if="laneSwitching"
            class="inline-flex items-center gap-1.5 mt-1.5 text-[11px] font-semibold text-carbon-3"
            data-testid="lens-switching"
            role="status"
          >
            <span
              class="inline-block h-1.5 w-1.5 rounded-full bg-brand-harmony animate-pulse"
              aria-hidden="true"
            />
            Switching lens…
          </span>
        </div>
        <DateRangeControl />
      </div>

      <div class="flex items-center gap-2 flex-wrap" data-testid="me-chip-row">
        <CcHeaderNotes
          :provider-states="data.providerStates ?? []"
          :coverage="null"
          :lane="resolvedLane"
        />
        <UiBadge
          v-if="copilotCoverageUnknown"
          kind="outline"
          title="TokenScope cannot confirm it sees every GitHub organisation, so some of your Copilot usage may be missing. An admin can fix this."
          data-testid="me-copilot-coverage"
        >Copilot usage may be incomplete</UiBadge>
      </div>

      <p v-if="data.codex && resolvedLane === 'usage'" class="text-xs text-carbon-3" data-testid="my-codex-usage">
        OpenAI Codex · {{ fmtTokens(data.codex.tokens) }} tokens ·
        <template v-if="(data.codex.attributed_usd ?? data.codex.estimated_usd) !== null">
          {{ fmtUsd(data.codex.attributed_usd ?? data.codex.estimated_usd) }} ·
        </template>
        {{ CODEX_PRICING_LABEL[data.codex.pricing ?? 'rate-unavailable'] }}.
        <template v-if="data.codex.openai_credit_estimate != null">
          Estimated {{ fmtProviderDayAmount(0, data.codex.openai_credit_estimate) }}.
        </template>
        Provider reconciliation pending.
      </p>
      <p v-if="data.codex_provider && resolvedLane === 'usage'" class="text-xs text-carbon-3" data-testid="my-codex-provider">
        OpenAI Codex · Provider-recorded remainder
        <template v-if="data.codex_provider.cost_usd !== null || data.codex_provider.credits !== null">
          · {{ fmtProviderDayAmount(data.codex_provider.cost_usd ?? 0, data.codex_provider.credits ?? undefined) }}
        </template>
        <template v-if="data.codex_provider.tokens !== null"> · {{ fmtTokens(data.codex_provider.tokens) }} tokens</template>
      </p>

      <MyAiCards
        v-if="ai.on.value"
        :data="ai.data.value"
        :error="ai.error.value"
        :failed="ai.failed.value"
        :loading="ai.loading.value"
        :m365-on="ai.m365On.value"
        :quota="aiQuota"
        @retry="ai.read()"
      />

      <ReportingLineCard
        :usage-only="resolvedLane !== 'usage'"
        endpoint="/api/v1/me/reporting-lines"
        :params="{ month: rs.month.value, from: rs.from.value, to: rs.to.value }"
        wrapped
        title="My team"
        testid="me-reporting-line"
      />

      <UiCard accent="harmony" data-testid="month-band">
        <div
          :class="laneSwitching ? 'opacity-50' : ''"
          :aria-busy="laneSwitching ? 'true' : 'false'"
          data-testid="month-band-figures"
        >
          <div class="flex items-baseline gap-3 flex-wrap mb-4">
            <UiEyebrow>{{ windowLabel }}</UiEyebrow>
            <span
              class="text-[26px] font-bold text-carbon leading-none"
              style="font-variant-numeric: tabular-nums"
              data-testid="mtd-scalar"
              :data-mtd-scalar="resolvedLane"
            >{{ fmtUsd(bandTotalUsd) }}</span>
            <span class="text-xs text-carbon-3" data-testid="mtd-basis">
              {{ lensCopy.basis }}<template v-if="windowDayLine"> · {{ windowDayLine }}</template>
            </span>
          </div>
          <MeHeroTiles
            :tiles="heroTiles"
            :window="tilesWindow"
            :lane="resolvedLane"
            :quota="quota"
            :run-rate="runRate"
            :mtd-usd="headline?.mtd_usd ?? null"
          />
        </div>
      </UiCard>

      <UiCard data-testid="trend-card">
        <div class="flex items-center justify-between mb-2">
          <UiEyebrow>
            Daily spend · attributed · last {{ windowDays }}d
            <InfoDot label="About the daily spend window">
              Rolls with the days, independent of the month presets above.
              <NuxtLink to="/help#utc-days" class="underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
            </InfoDot>
          </UiEyebrow>
          <UsageWindowToggle v-model="windowDays">
            <button
              class="text-[11px] px-2 py-0.5 rounded border"
              :class="stackByModel ? 'border-brand-harmony text-brand-harmony font-bold' : 'border-calm-2 text-carbon-3'"
              :aria-pressed="stackByModel"
              data-testid="stack-toggle"
              @click="stackByModel = !stackByModel"
            >by model</button>
          </UsageWindowToggle>
        </div>
        <div ref="trendChartEl">
          <ChartsStackedBars
            v-if="stackByModel && chartEndDay"
            :rows="stackedRows"
            :key-order="modelKeyOrder"
            :label-for="(k) => modelDisplay(k).label"
            :window-days="windowDays"
            :end-day="chartEndDay"
            :partial-day="chartPartialDay"
            :open-day="openDay"
            offer-table
            selectable
            @select-day="openDayPanel"
          />
          <ChartsTrendArea
            v-else-if="chartEndDay"
            :series="data.series"
            :window-days="windowDays"
            :end-day="chartEndDay"
            :partial-day="chartPartialDay"
            :open-day="openDay"
            offer-table
            selectable
            empty-label="No attributed spend in this window."
            @select-day="openDayPanel"
          />
        </div>
        <UsageDayPanel
          v-if="openDay"
          :day="openDay"
          :still-filling="openDay === chartPartialDay"
          @close="closeDay"
        />
        <p v-if="advisory > 0" class="text-[10px] text-carbon-3 mt-1 text-right">
          {{ advisorySentence(fmtUsd(advisory), `the last ${windowDays} days`) }}
          <InfoDot label="About indicative usage">{{ ADVISORY_INFO }} <NuxtLink to="/help#estimated-figures" class="underline" data-testid="help-link-estimated">How estimated figures work</NuxtLink></InfoDot>
        </p>
      </UiCard>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <UiCard data-testid="context-residency-card">
          <UiEyebrow>Where your context lived</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-0.5">
            Spend by context-window band
            <InfoDot label="About context-window residency">
              The provider reports the dimension itself: <code>context_window</code> rides every
              Anthropic row. The larger band bills premium input rates; a fresh session resets the
              window.
            </InfoDot>
          </p>
          <template v-if="residency && residency.totalUsd !== null && residency.totalUsd > 0">
            <div class="flex h-[22px] rounded overflow-hidden mt-3" aria-hidden="true">
              <div
                v-for="s in residencySegments"
                :key="s.band"
                :class="s.colour"
                :style="{ width: `${s.pct}%` }"
                :title="`${s.band} · ${fmtUsd(s.costUsd)}`"
              />
              <div
                v-if="residencyRemainderPct > 0"
                class="bg-calm"
                :style="{ width: `${residencyRemainderPct}%` }"
                :title="residency.remainder?.label"
              />
            </div>
            <div class="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[11px] text-carbon-2">
              <span v-for="s in residencySegments" :key="s.band" :data-testid="`residency-band-${s.band}`">
                <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="s.colour" />
                {{ s.band }} · {{ fmtUsd(s.costUsd) }} · {{ Math.round(s.pct) }}%
              </span>
            </div>
            <p class="text-[11px] text-carbon-3 mt-3 pt-2 border-t border-calm-2" data-testid="residency-footer">
              <template v-if="residencyPremium && residencyPremium.usd > 0">
                <b class="text-carbon-2">{{ Math.round(residencyPremium.pct) }}% in {{ residencyPremium.bands }}</b>
                : the premium band<template v-if="residency.remainder"> · </template>
              </template>
              <template v-else-if="!residency.remainder">nearly all in the standard window</template>
              <span v-if="residency.remainder" data-testid="residency-remainder">
                {{ fmtUsd(residency.remainder.costUsd) }} {{ residency.remainder.label }}
              </span>
            </p>
          </template>
          <!-- why(provider): this card reads only the Anthropic API-billing lane; OTel-only Claude usage never appears in it, so an empty lane is not no Claude spend -->
          <p v-else class="text-xs text-carbon-3 italic py-6 text-center" data-testid="residency-empty">
            <template v-if="residency?.detailNote">{{ residency.detailNote }}</template>
            <template v-else-if="residency?.remainder">
              Context-window bands aren't available for this window: your Anthropic
              spend is counted, it just isn't split by band yet.
            </template>
            <template v-else-if="Number(data?.month?.spend_usd ?? 0) > 0">
              Context-window bands come from Anthropic's billing feed, and none of
              your spend in this window reached us through it. Your spend is
              counted in full elsewhere on this page.
            </template>
            <template v-else>No usage in this window.</template>
          </p>
          <p v-if="residency?.detailNote && residency.segments.length > 0" class="text-[11px] text-carbon-3 mt-2" data-testid="residency-detail-note">{{ residency.detailNote }}</p>
        </UiCard>

        <UiCard data-testid="session-economics-card">
          <UiEyebrow>Session economics</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-0.5">
            OTel-observed sessions
            <InfoDot label="About session economics">
              A provider-recorded day is not a conversation: api-reconciled days carry no session
              behind them and are not blended in. This card reads your OTel-observed conversations
              only.
            </InfoDot>
          </p>
          <template v-if="econ && econ.sessions >= ECON_MIN_SESSIONS">
            <div class="flex gap-8 mt-3" data-testid="session-economics-stats">
              <div>
                <UiEyebrow>median</UiEyebrow>
                <div class="text-xl font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                  {{ econ.medianUsd != null ? fmtUsd(econ.medianUsd) : '—' }}
                </div>
              </div>
              <div>
                <UiEyebrow>p90</UiEyebrow>
                <div class="text-xl font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                  {{ econ.p90Usd != null ? fmtUsd(econ.p90Usd) : '—' }}
                </div>
                <div v-if="econ.medianUsd && econ.p90Usd && econ.medianUsd > 0" class="text-[11px] text-carbon-3">
                  {{ Math.round(econ.p90Usd / econ.medianUsd) }}× median
                </div>
              </div>
              <div>
                <UiEyebrow>top {{ econ.topShare.n }} sessions</UiEyebrow>
                <div class="text-xl font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                  {{ econ.topShare.pct != null ? `${Math.round(econ.topShare.pct)}%` : '—' }}
                </div>
                <div class="text-[11px] text-carbon-3">of session spend</div>
              </div>
            </div>
            <template v-if="econ.topShare.pct != null && econOtherShare != null">
              <div class="flex h-[16px] rounded overflow-hidden mt-3" aria-hidden="true">
                <div class="bg-brand-harmony" :style="{ width: `${econ.topShare.pct}%` }" />
                <div class="bg-calm" :style="{ width: `${econOtherShare}%` }" />
              </div>
              <div class="flex gap-4 mt-1.5 text-[11px] text-carbon-2">
                <span><span class="inline-block w-2 h-2 rounded-full align-middle mr-1 bg-brand-harmony" />top {{ econ.topShare.n }} · {{ Math.round(econ.topShare.pct) }}%</span>
                <span><span class="inline-block w-2 h-2 rounded-full align-middle mr-1 bg-calm" />{{ econ.sessions - econ.topShare.n }} others · {{ Math.round(econOtherShare) }}%</span>
              </div>
            </template>
          </template>
          <p
            v-else-if="econ && econ.sessions > 0"
            class="text-xs text-carbon-3 italic py-6 text-center"
            data-testid="session-economics-early"
          >
            {{ econ.sessions }} session{{ econ.sessions === 1 ? '' : 's' }} so far: a distribution
            needs a few days
          </p>
          <p v-else class="text-xs text-carbon-3 italic py-6 text-center" data-testid="session-economics-empty">
            No sessions in this window.
          </p>
        </UiCard>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
        <UiCard data-testid="top-models-card">
          <UiEyebrow>Top models</UiEyebrow>
          <p class="text-[11px] text-carbon-3 mt-0.5 mb-3">Ranked by attributed cost · this window</p>
          <ModelSplitPanel
            :rows="modelRows"
            :denominator-usd="modelDenominator"
            lane="attributed"
            :top-n="8"
          />
        </UiCard>

        <div class="space-y-4">
          <InsightTrials v-if="data.trials?.length" :trials="data.trials" :stopping="trying" @stop="stopTrial" />
          <UsageMyCampaigns />
          <p
            v-if="data.finops_sees_insights"
            class="text-[12px] text-carbon-2 bg-brand-vision-sheer border border-brand-vision/30 rounded-md px-3 py-2"
            data-testid="finops-sees-insights"
          >
            Your organisation's FinOps team can see your practice insights.
          </p>
          <UiCard v-if="data.insights.length" accent="vision" data-testid="insights-card">
            <UiEyebrow>Observed in your usage</UiEyebrow>
            <p class="text-[11px] text-carbon-3 mt-1 mb-3">
              Patterns from your own last 28 days
              <InfoDot label="About these insights">
                <template v-if="data.finops_sees_insights">
                  Entirely optional and dismissible. Your organisation's FinOps team can see your practice
                  insights, and each time they open them it is recorded; managers never see them.
                </template>
                <template v-else>
                  Entirely optional and dismissible, and never visible to anyone else. Insights stay
                  self-visible; manager depth never sees behavioural findings.
                </template>
              </InfoDot>
            </p>
            <div class="space-y-3">
              <div
                v-for="f in data.insights"
                :key="f.id"
                class="rounded-lg border border-calm-2 bg-white/70 px-4 py-3"
                :data-testid="`insight-${f.id}`"
              >
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2">
                      <span
                        class="inline-block w-2 h-2 rounded-full shrink-0"
                        :class="f.severity === 'medium' ? 'bg-rag-amber' : 'bg-cloud'"
                        aria-hidden="true"
                      />
                      <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">
                        {{ GROUP_LABEL[f.group] ?? f.group }}
                      </span>
                      <UiBadge v-if="f.estimated_monthly_savings_usd" kind="zeal">
                        ~{{ fmtUsd(f.estimated_monthly_savings_usd) }}/mo if changed
                      </UiBadge>
                    </div>
                    <p class="text-sm text-carbon mt-1.5">{{ f.headline }}</p>
                    <p class="text-[11px] text-carbon-3 mt-1">
                      Levers:
                      <NuxtLink
                        v-for="lever in f.related_levers"
                        :key="lever"
                        :to="`/usage/playbook#${lever}`"
                        class="underline mr-1.5"
                      >{{ lever }}</NuxtLink>
                    </p>
                  </div>
                  <div class="flex flex-col items-end gap-1 shrink-0">
                    <UiButton
                      kind="secondary"
                      size="sm"
                      :disabled="trying === f.id"
                      :data-testid="`try-${f.id}`"
                      @click="startTrial(f.id)"
                    >
                      I'm trying this
                    </UiButton>
                    <UiButton
                      kind="ghost"
                      size="sm"
                      :disabled="dismissing === f.id"
                      :data-testid="`dismiss-${f.id}`"
                      @click="dismiss(f.id)"
                    >
                      Dismiss
                    </UiButton>
                  </div>
                </div>
              </div>
            </div>
          </UiCard>
          <UiCard v-else data-testid="insights-empty">
            <UiEyebrow>Observed in your usage</UiEyebrow>
            <p class="text-sm text-carbon-2 mt-2">
              <template v-if="data.trials?.length">Nothing else to flag in your last 28 days.</template>
              <template v-else>Nothing to flag in your last 28 days: your usage patterns look healthy.</template> The
              <NuxtLink to="/usage/playbook" class="underline">playbook</NuxtLink> is there if you're curious.
            </p>
          </UiCard>
        </div>
      </div>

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
        <p v-if="ai.on.value" class="text-[11px] text-carbon-3 mt-0.5 mb-3" data-testid="where-by-tool-caption">Your spend by project, split by tool · this window</p>
        <p v-else class="text-[11px] text-carbon-3 mt-0.5 mb-3">Your spend by budget destination · this window</p>
        <p v-if="whereItWent.totals_freshness" class="-mt-2 mb-3" data-testid="where-totals-freshness">
          <AssignedFreshnessNote :freshness="whereItWent.totals_freshness" what="project-total" />
        </p>
        <div class="hidden sm:flex items-center gap-3 text-[10px] font-bold uppercase tracking-wide text-carbon-3 mb-1.5">
          <span class="flex-none w-[220px]">Project</span>
          <span class="flex-1">share of your spend</span>
          <span class="flex-none w-[90px] text-right">this window</span>
          <span class="flex-none w-[170px] text-right">against budget</span>
        </div>
        <div class="space-y-1.5">
          <div
            v-for="r in whereItWent.rows"
            :key="r.project_id"
            class="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1"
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
              {{ rowAmountText(r.mine_usd, splitFor(r.project_id), splitTotalFor(r.project_id)) }}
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
          <div class="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1" data-testid="where-row-untagged">
            <span class="flex-none w-full sm:w-[220px] text-[13px] font-semibold text-carbon">
              {{ ai.on.value ? 'Not on a project' : 'No project' }}
              <a
                v-if="noProjectWorklistUsd > 0"
                href="#worklist"
                class="ml-1.5 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-rag-amber/10 text-rag-amber hover:underline"
                data-testid="where-untagged-worklist-pill"
              >{{ fmtUsd(noProjectWorklistUsd) }} → worklist</a>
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
                  :title="`${fmtUsd(s.usd)} ${s.label}`"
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
              {{ rowAmountText(whereItWent.untagged_usd, splitFor(null), splitTotalFor(null)) }}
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
        </div>
      </UiCard>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <UiCard data-testid="engagement-claude">
          <UiEyebrow>Claude: what the spend was</UiEyebrow>
          <template v-if="claudeEng">
            <p class="text-sm text-carbon-2 mt-2" data-testid="engagement-claude-lede">
              <template v-if="claudeEng.sessions > 0">
                {{ claudeEng.sessions }} session{{ claudeEng.sessions === 1 ? '' : 's' }} ·
                {{ claudeEng.active_days }} active day{{ claudeEng.active_days === 1 ? '' : 's' }} ·
                <template v-if="claudeEng.web_searches === null">web searches not kept</template>
                <template v-else>{{ claudeEng.web_searches }} web search{{ claudeEng.web_searches === 1 ? '' : 'es' }}</template>
              </template>
              <span v-else-if="claudeSurfaces.length" data-testid="engagement-claude-no-sessions">
                No sessions behind this spend: it arrived as provider-recorded days,
                which carry no session to count.
              </span>
              <span v-else data-testid="engagement-claude-no-spend">
                No sessions and no spend recorded in this window.
              </span>
            </p>
            <!-- why(invariant): the retention note shows whatever the session count, so a range with no sessions still says the web-search count is not kept. -->
            <p v-if="claudeEng.web_searches_note" class="text-[11px] text-carbon-3 mt-1" data-testid="engagement-web-searches-note">
              Web searches not kept. {{ claudeEng.web_searches_note }}
            </p>
            <template v-if="claudeSurfaces.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Surface</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden">
                  <span
                    v-for="s in claudeSurfaces"
                    :key="s.tool"
                    :class="s.colour"
                    :style="{ width: `${s.pct}%` }"
                    :title="clientMeta(s.tool).name"
                  />
                </span>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2">
                <span v-for="s in claudeSurfaces" :key="s.tool">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="s.colour" />
                  {{ clientMeta(s.tool).name }} {{ Math.round(s.pct) }}%
                </span>
              </div>
            </template>
          </template>
          <p v-else class="text-xs text-carbon-3 italic py-6 text-center" data-testid="engagement-claude-empty">
            No Claude usage in this window.
          </p>
        </UiCard>

        <UiCard data-testid="engagement-copilot">
          <UiEyebrow>Copilot: what you got for it</UiEyebrow>
          <template v-if="copilotEng && copilotHasDetail">
            <p class="text-sm text-carbon-2 mt-2" data-testid="engagement-copilot-lede">
              <template v-if="copilotEng.interactions != null">{{ copilotEng.interactions }} {{ copilotEng.interactions === 1 ? 'interaction' : 'interactions' }}</template>
              <template v-if="copilotNoSuggestions">
                <template v-if="copilotEng.interactions != null"> · </template>
                No code suggestions were recorded in this period
              </template>
              <template v-else-if="copilotEng.locKept != null && copilotEng.locSuggested != null">
                <template v-if="copilotEng.interactions != null"> · </template>
                <b>{{ fmtLines(copilotEng.locKept) }} lines kept</b> of
                {{ fmtLines(copilotEng.locSuggested) }} suggested<template v-if="copilotEng.keptPct != null"> ({{ Math.round(copilotEng.keptPct) }}%)</template>
              </template>
            </p>
            <p
              v-if="!copilotNoSuggestions && copilotEng.locDeleted != null && copilotEng.locSuggestedToDelete != null"
              class="text-[11px] text-carbon-3 mt-1"
              data-testid="engagement-copilot-deleted"
            >
              {{ fmtLines(copilotEng.locDeleted) }} lines deleted of
              {{ fmtLines(copilotEng.locSuggestedToDelete) }} suggested deletions
            </p>
            <template v-if="copilotHarnesses.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Harness</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden" data-testid="engagement-copilot-harness-bar">
                  <span
                    v-for="h in copilotHarnesses"
                    :key="h.harness"
                    :class="h.colour"
                    :style="{ width: `${h.sharePct}%` }"
                    :title="`${h.harness} ${Math.round(h.sharePct)}% of requests`"
                  />
                </span>
                <span class="text-[10px] text-carbon-3 whitespace-nowrap">by requests</span>
              </div>
              <div
                class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2"
                data-testid="engagement-copilot-harness-legend"
              >
                <span v-for="h in copilotHarnesses" :key="h.harness">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="h.colour" />
                  {{ h.harness }} {{ Math.round(h.sharePct) }}%
                </span>
              </div>
            </template>
            <p
              v-if="copilotEng.ideActivityExcluded"
              class="text-[11px] text-carbon-3 mt-1"
              :class="copilotHarnesses.length ? 'ml-[72px]' : 'mt-3'"
              data-testid="engagement-copilot-harness-ide-note"
            >
              IDE activity reported on a different measure
            </p>
            <p
              v-if="copilotEng.surfaces?.mode === 'money'"
              class="text-[11px] text-carbon-2 mt-3"
              data-testid="engagement-copilot-surfaces"
            >
              <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mr-2">Where it was spent</span>
              <span v-for="(s, i) in copilotEng.surfaces.items" :key="s.surface" :data-testid="`engagement-copilot-surface-${s.surface}`">
                <template v-if="i > 0"> · </template>{{ s.label }} {{ fmtUsd(s.usd) }}
              </span>
            </p>
            <p
              v-else-if="copilotEng.surfaces?.mode === 'labels'"
              class="text-[11px] text-carbon-2 mt-3"
              data-testid="engagement-copilot-surfaces"
            >
              <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mr-2">Used</span>
              {{ copilotEng.surfaces.items.map((s) => s.label).join(', ') }}
              <span class="text-carbon-3">(GitHub prices the person, not each surface)</span>
            </p>
            <template v-if="copilotLanguages.length">
              <div class="flex items-center gap-2 mt-3">
                <span class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 w-[64px]">Languages</span>
                <span class="flex-1 flex h-[12px] rounded overflow-hidden">
                  <span
                    v-for="l in copilotLanguages"
                    :key="l.language"
                    :class="l.colour"
                    :style="{ width: `${l.sharePct}%` }"
                    :title="l.language"
                  />
                </span>
              </div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 ml-[72px] text-[11px] text-carbon-2">
                <span v-for="l in copilotLanguages" :key="l.language">
                  <span class="inline-block w-2 h-2 rounded-full align-middle mr-1" :class="l.colour" />
                  {{ l.language }} {{ Math.round(l.sharePct) }}%
                </span>
              </div>
            </template>
          </template>
          <p
            v-else-if="copilotEng"
            class="text-xs text-carbon-3 italic py-6 text-center"
            data-testid="engagement-copilot-nodetail"
          >
            No Copilot engagement detail in this window.
          </p>
          <p v-else class="text-xs text-carbon-3 italic py-6 text-center" data-testid="engagement-copilot-empty">
            No Copilot activity in this window.
          </p>
        </UiCard>

        <UiCard v-if="codexEng" data-testid="engagement-codex">
          <UiEyebrow>Codex: what the spend was</UiEyebrow>
          <p class="text-sm text-carbon-2 mt-2" data-testid="engagement-codex-lede">
            {{ codexEng.sessions }} session{{ codexEng.sessions === 1 ? '' : 's' }} ·
            {{ codexEng.active_days }} active day{{ codexEng.active_days === 1 ? '' : 's' }}
          </p>
        </UiCard>
      </div>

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
            @click="openActivityDetail(a.activity)"
          >
            {{ a.activity }}
            <span class="font-semibold text-carbon" style="font-variant-numeric: tabular-nums">{{ fmtUsd(a.cost_usd) }}</span>
          </button>
        </div>
      </UiCard>

      <div id="worklist">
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
        />
      </div>

      <M365MyUsageCard
        ref="m365Card"
        :month="rs.month.value"
        :from="rs.from.value"
        :to="rs.to.value"
        @retag="openTag"
      />

      <ActivityCard
        ref="activityCard"
        :quarantined="quarantined?.sessions ?? []"
        @open-session="openSessionDetail"
        @open-provider-day="providerDayDetailId = $event"
        @retag="openTag"
      />
    </div>
    <UiEmptyState
      v-else-if="error"
      headline="Couldn't load your usage"
      sub="Something went wrong fetching this page. Refresh to try again."
      data-testid="my-consumption-error"
    />
    <ReportSkeleton v-else-if="pending" :kpis="4" :rows="6" />

    <ActivityDetailDrawer
      :activity="activityDetailName"
      @close="activityDetailName = null"
      @open-session="openSessionDetail"
    />
    <SessionDetailDrawer :session-id="sessionDetailId" @close="sessionDetailId = null" />

    <HomeTagSessionDialog
      :target="tagSession"
      :projects="myProjects?.projects ?? []"
      :activity-types="activityTypes?.activity_types ?? []"
      @close="tagSession = null"
      @saved="onTagSaved"
    />
    <HomeTagSavedNote :note="tagSavedNote" @dismiss="tagSavedNote = null" />
    <ProviderDayDetailDrawer
      :record-id="providerDayDetailId"
      @close="providerDayDetailId = null"
    />
  </div>
</template>
