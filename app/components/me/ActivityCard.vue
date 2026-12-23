<script setup lang="ts">
import { CODEX_LABEL, CODEX_PRICING_LABEL, CODEX_TOOL } from '#shared/usage/openai-surface'
import { computed, onMounted, ref, watch } from 'vue'
import { ACTIVITY_PAGE_SIZE, useActivityFirstPage } from '../../composables/useActivityFirstPage'
import {
  ACTIVITY_EXPORT_DEFAULT,
  isRealUtcDay,
  type ActivityFilters,
  type ActivityListResponse,
  type ActivityM365SessionRow,
  type ActivityRow,
  type ActivitySessionRow,
} from '#shared/schemas/activity'
import { deviceLabel } from '#shared/schemas/device-name'
import { countsTowardsFrozenReason, isOwnNoProject } from '#shared/usage/counts-towards'
import { daySurfaceParts } from '#shared/usage/copilot-surface'
import { TOOL_BADGE, reportsNoTokens } from '#shared/usage/provider-capabilities'
import CountsTowardsParts from '../usage/CountsTowards.vue'
import { formatCredits } from '../m365/types'
import { clientMeta, fmtProviderDayAmount, fmtSessionSpan, fmtUtcDay } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { useM365 } from '../../composables/useM365'
import { useMyProjects } from '../../composables/useMyProjects'

const { timeZone: activityZone, isLocal: activityZoneIsLocal } = useViewerZone()

export interface ActivityRetagTarget {
  session_id: string
  instance_id: string | null
  tool: string
  cost_usd: string | number
  tokens: number | null
  first_event?: string
  last_event: string
  device_name?: string | null
  project_id: string | null
  no_project?: boolean
  activity: string | null
  by_model?: { model: string; tokens: number; cost_usd: string }[]
  assign_url?: string
  subject_kind?: 'session' | 'day'
  subject_label?: string
  credits?: string
  openai_credits?: string
}

const props = defineProps<{
  quarantined?: { session_id: string; instance_id: string; cost_usd: string }[]
}>()

const emit = defineEmits<{
  'open-session': [id: string]
  'open-provider-day': [id: string]
  retag: [target: ActivityRetagTarget]
}>()

const m365Read = useM365<{ coverage?: string }>('/api/v1/me/m365', undefined, 'm365:activity-tenant')
const m365On = computed(() => m365Read.ready.value && m365Read.data.value?.coverage !== 'none' && m365Read.data.value?.coverage != null)

const collapsed = ref(false)

const kind = ref<ActivityFilters['kind']>('all')
const tagged = ref<ActivityFilters['tagged']>('all')
const tool = ref<string>('')

const route = useRoute()
const router = useRouter()
const qs = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const project = ref<string>(qs('activity_project'))
const fromDay = ref<string>(qs('activity_from'))
const toDay = ref<string>(qs('activity_to'))
const { today: serverToday } = useServerClock()

function dayLabel(day: string): string {
  const year = serverToday.value?.slice(0, 4)
  return fmtUtcDay(day, { year: !year || day.slice(0, 4) !== year })
}

const dayError = computed<string | null>(() => {
  if (fromDay.value && !isRealUtcDay(fromDay.value)) return 'From is not a real date.'
  if (toDay.value && !isRealUtcDay(toDay.value)) return 'To is not a real date.'
  if (fromDay.value && toDay.value && fromDay.value > toDay.value) return 'From is after To.'
  return null
})

const { data: projData, error: projError, refresh: refreshProjects } = useMyProjects()
const projectOptions = computed(() => {
  const list = projData.value?.projects ?? []
  if (project.value && !list.some((p) => p.code === project.value)) {
    return [...list, { id: `addr-${project.value}`, code: project.value, display_name: '' }]
  }
  return list
})

const filtersActive = computed(
  () => kind.value !== 'all' || tagged.value !== 'all' || !!tool.value || !!project.value || !!fromDay.value || !!toDay.value,
)

function clearFilters() {
  kind.value = 'all'
  tagged.value = 'all'
  tool.value = ''
  project.value = ''
  fromDay.value = ''
  toDay.value = ''
}

const activeFilters = computed(() => {
  const q: Record<string, string> = {}
  if (kind.value !== 'all') q.kind = kind.value
  if (tagged.value !== 'all') q.tagged = tagged.value
  if (tool.value) q.tool = tool.value
  if (project.value) q.project = project.value
  if (!dayError.value) {
    if (fromDay.value) q.from = fromDay.value
    if (toDay.value) q.to = toDay.value
  }
  return q
})

function sessionSpan(r: ActivitySessionRow): string {
  return fmtSessionSpan(r.ts_first, r.ts_last, activityZone.value, { utcLabel: !activityZoneIsLocal.value })
}

const filterSummary = computed<string | null>(() => {
  if (!project.value && !fromDay.value && !toDay.value) return null
  const who = project.value ? `Sessions and days that touched ${project.value}` : 'Sessions and days'
  let when = ''
  if (fromDay.value && toDay.value) when = ` from ${fmtUtcDay(fromDay.value, { year: true })} to ${fmtUtcDay(toDay.value, { year: true })} (UTC days)`
  else if (fromDay.value) when = ` from ${fmtUtcDay(fromDay.value, { year: true })} (UTC day)`
  else if (toDay.value) when = ` up to ${fmtUtcDay(toDay.value, { year: true })} (UTC day)`
  return `${who}${when}. A session that touched several projects can show another one here. Export CSV uses these same filters, up to the newest ${ACTIVITY_EXPORT_DEFAULT.toLocaleString('en-US')} rows.`
})

const OWN_QUERY = new Set(['activity_project', 'activity_from', 'activity_to'])
watch([project, fromDay, toDay], ([p, f, t]) => {
  if (p === qs('activity_project') && f === qs('activity_from') && t === qs('activity_to')) return
  const rest = Object.fromEntries(Object.entries(route.query).filter(([k]) => !OWN_QUERY.has(k)))
  void router.replace({
    query: {
      ...rest,
      ...(p ? { activity_project: p } : {}),
      ...(f ? { activity_from: f } : {}),
      ...(t ? { activity_to: t } : {}),
    },
  })
})
watch(
  () => [qs('activity_project'), qs('activity_from'), qs('activity_to')] as const,
  ([p, f, t]) => {
    if (project.value !== p) project.value = p
    if (fromDay.value !== f) fromDay.value = f
    if (toDay.value !== t) toDay.value = t
  },
)
const exportHref = computed(() => {
  const q = new URLSearchParams(activeFilters.value)
  const qs = q.toString()
  return `/api/v1/me/activity/export${qs ? `?${qs}` : ''}`
})

function exportCsv() {
  if (import.meta.client) window.location.href = exportHref.value
}

const PAGE_SIZE = ACTIVITY_PAGE_SIZE
const firstPage = useActivityFirstPage({ join: true })
const owned = ref(false)
const ownRows = ref<ActivityRow[]>([])
const ownCursor = ref<string | null>(null)
const ownHasMore = ref(false)
const ownPending = ref(false)
const ownError = ref(false)
const rows = computed(() => (owned.value ? ownRows.value : (firstPage.data.value?.rows ?? [])))
const nextCursor = computed(() => (owned.value ? ownCursor.value : (firstPage.data.value?.next_cursor ?? null)))
const hasMore = computed(() => (owned.value ? ownHasMore.value : (firstPage.data.value?.has_more ?? false)))
const pending = computed(() =>
  owned.value ? ownPending.value : firstPage.status.value === 'pending' || firstPage.status.value === 'idle',
)
const loadError = computed(() => (owned.value ? ownError.value : firstPage.status.value === 'error'))

function takeOver() {
  if (owned.value) return
  ownRows.value = rows.value
  ownCursor.value = nextCursor.value
  ownHasMore.value = hasMore.value
  ownError.value = loadError.value
  owned.value = true
}

let requestSeq = 0

async function load(opts: { append: boolean }) {
  takeOver()
  const seq = ++requestSeq
  ownPending.value = true
  if (!opts.append) ownError.value = false
  try {
    const res = await $fetch<ActivityListResponse>('/api/v1/me/activity', {
      query: {
        ...activeFilters.value,
        limit: PAGE_SIZE,
        ...(opts.append && nextCursor.value ? { cursor: nextCursor.value } : {}),
      },
    })
    if (seq !== requestSeq) return
    ownRows.value = opts.append ? [...ownRows.value, ...res.rows] : res.rows
    ownCursor.value = res.next_cursor
    ownHasMore.value = res.has_more
  } catch {
    if (seq !== requestSeq) return
    ownError.value = true
    if (!opts.append) ownRows.value = []
  } finally {
    if (seq === requestSeq) ownPending.value = false
  }
}

async function refresh() {
  await load({ append: false })
}

defineExpose({ refresh })

watch(() => JSON.stringify(activeFilters.value), () => void refresh())

const mounted = ref(false)
onMounted(() => {
  mounted.value = true
  if (!owned.value && firstPage.status.value === 'idle') void refresh()
})
function utcDayOf(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(t) ? dayLabel(new Date(t).toISOString().slice(0, 10)) : '—'
}

const quarantinedKeys = computed(
  () => new Set((props.quarantined ?? []).map((q) => `${q.session_id}|${q.instance_id}`)),
)
function isQuarantined(r: ActivityRow): boolean {
  return (
    r.kind === 'session' &&
    r.instance_id != null &&
    quarantinedKeys.value.has(`${r.id}|${r.instance_id}`)
  )
}

function tokensMissing(r: ActivityRow): boolean {
  return r.tokens == null || (Number(r.tokens) === 0 && reportsNoTokens(r.tool))
}

function rowDevice(r: ActivityRow): string | null {
  if (r.kind !== 'session' || !r.instance_id) return null
  return deviceLabel({ instance_id: r.instance_id, tool: r.tool, display_name: r.device_name })
}

function openDetail(r: ActivityRow) {
  if (r.kind === 'm365-session') return
  if (r.kind === 'session') emit('open-session', r.id)
  else emit('open-provider-day', r.id)
}

function m365When(r: ActivityM365SessionRow): string {
  if (!r.ts_first && !r.ts_last) return `${dayLabel(r.day)} · time not reported`
  const at = (r.ts_last ?? r.ts_first)!
  return mounted.value ? fmtTimeAgo(at) : utcDayOf(at)
}

const showsCountsTowards = computed(() => rows.value.some((r) => r.counts_towards))
const frozenReason = (r: ActivityRow) => countsTowardsFrozenReason(r.counts_towards)

function retag(r: ActivityRow) {
  if (r.kind === 'session') {
    emit('retag', {
      session_id: r.id,
      instance_id: r.instance_id,
      tool: r.tool,
      cost_usd: r.cost_usd,
      tokens: r.tokens,
      first_event: r.ts_first,
      last_event: r.ts_last,
      device_name: r.device_name,
      project_id: r.project_id,
      no_project: isOwnNoProject(r.counts_towards),
      activity: r.activity,
      by_model: r.by_model,
      subject_kind: 'session',
    })
  } else if (r.kind === 'm365-session') {
    emit('retag', {
      session_id: r.id,
      instance_id: null,
      tool: r.tool,
      cost_usd: r.cost_usd,
      tokens: null,
      ...(r.ts_first ? { first_event: r.ts_first } : {}),
      last_event: r.ts_last ?? r.ts_first ?? r.day,
      project_id: r.project_id,
      no_project: isOwnNoProject(r.counts_towards),
      activity: r.activity,
      assign_url: `/api/v1/me/m365/sessions/${r.id}/assign`,
      subject_kind: 'session',
      subject_label: r.day,
      credits: r.credits,
    })
  } else {
    emit('retag', {
      session_id: r.id,
      instance_id: null,
      tool: r.tool,
      cost_usd: r.cost_usd,
      tokens: r.tokens,
      last_event: r.day,
      project_id: r.project_id,
      no_project: isOwnNoProject(r.counts_towards),
      activity: r.activity,
      assign_url: `/api/v1/me/unaccounted/${r.id}/assign`,
      subject_kind: 'day',
      openai_credits: r.openai_credits,
      subject_label: r.day,
    })
  }
}
</script>

<template>
  <UiCard flush data-testid="activity-card">
    <div class="px-6 pt-6 pb-4 border-b border-calm-2">
      <div class="flex items-center justify-between gap-4">
        <button
          class="flex items-center gap-2.5 text-left group"
          data-testid="activity-toggle"
          :aria-expanded="!collapsed"
          @click="collapsed = !collapsed"
        >
          <Icon
            name="tabler:chevron-down"
            class="text-lg text-carbon-3 transition-transform group-hover:text-carbon"
            :class="collapsed ? '-rotate-90' : ''"
          />
          <div>
            <div class="text-lg font-bold text-carbon group-hover:text-brand-harmony transition-colors">Activity</div>
            <div class="text-xs text-carbon-3 mt-0.5">
              Your sessions and your provider-recorded days, newest first. A record of what
              happened, decided or not.
            </div>
          </div>
        </button>
        <UiButton v-if="!collapsed" kind="ghost" size="sm" data-testid="export-csv" @click="exportCsv">
          Export CSV
        </UiButton>
      </div>
      <div v-if="!collapsed" class="flex flex-wrap items-center gap-2 mt-3" data-testid="activity-filters">
        <select
          v-model="kind"
          class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white"
          aria-label="Filter by record kind"
          data-testid="activity-filter-kind"
        >
          <option value="all">All records</option>
          <option value="session">Sessions</option>
          <option value="provider-day">Provider-recorded days</option>
          <option v-if="m365On || kind === 'm365-session'" value="m365-session">Microsoft 365 Copilot sessions</option>
        </select>
        <select
          v-model="tagged"
          class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white"
          aria-label="Filter by budget state"
          data-testid="activity-filter-tagged"
        >
          <option value="all">On or off a budget</option>
          <option value="tagged">On a budget</option>
          <option value="untagged">Not on a budget</option>
        </select>
        <select
          v-model="tool"
          class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white"
          aria-label="Filter by client"
          data-testid="activity-filter-tool"
        >
          <option value="">Every client</option>
          <option value="claude-code">Claude Code</option>
          <option value="copilot-cli">Copilot CLI</option>
          <option :value="CODEX_TOOL">{{ CODEX_LABEL }}</option>
        </select>
        <span class="inline-flex flex-col">
          <select
            v-model="project"
            class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white max-w-[16rem]"
            aria-label="Filter by project"
            data-testid="activity-filter-project"
          >
            <option value="">Any project</option>
            <option v-for="p in projectOptions" :key="p.id" :value="p.code">
              {{ p.display_name ? `${p.code} · ${p.display_name}` : p.code }}
            </option>
          </select>
          <UiAuxFetchError :error="projError" label="your projects" testid="activity-projects-error" @retry="refreshProjects" />
        </span>
        <label class="inline-flex items-center gap-1 text-[11px] text-carbon-3">
          From
          <input
            v-model="fromDay"
            type="date"
            class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white"
            :max="toDay || serverToday || undefined"
            :aria-invalid="dayError ? 'true' : undefined"
            aria-describedby="activity-day-help"
            data-testid="activity-filter-from"
          >
        </label>
        <label class="inline-flex items-center gap-1 text-[11px] text-carbon-3">
          To
          <input
            v-model="toDay"
            type="date"
            class="text-[11px] border border-calm-2 rounded px-2 py-1 text-carbon-2 bg-white"
            :min="fromDay || undefined"
            :max="serverToday || undefined"
            :aria-invalid="dayError ? 'true' : undefined"
            aria-describedby="activity-day-help"
            data-testid="activity-filter-to"
          >
        </label>
        <span id="activity-day-help" class="text-[11px] text-carbon-3">UTC days</span>
        <button
          v-if="filtersActive"
          type="button"
          class="text-[11px] font-semibold text-brand-harmony underline-offset-2 hover:underline"
          data-testid="activity-clear-filters"
          @click="clearFilters"
        >Clear filters</button>
      </div>
      <p v-if="!collapsed && dayError" role="alert" class="text-[11px] font-semibold text-brand-hunger mt-1" data-testid="activity-day-error">
        {{ dayError }} The list still shows the other filters.
      </p>
    </div>

    <UiEmptyState
      v-if="!collapsed && loadError"
      headline="Couldn't load your activity"
      sub="Something went wrong fetching this list. Change a filter or refresh to try again."
      data-testid="activity-error"
    />
    <UiEmptyState
      v-else-if="!collapsed && !rows.length && !pending && filtersActive"
      headline="Nothing matches these filters"
      data-testid="activity-empty-filtered"
    >
      <UiButton kind="secondary" size="sm" data-testid="activity-empty-clear" @click="clearFilters">
        Clear filters
      </UiButton>
    </UiEmptyState>
    <UiEmptyState
      v-else-if="!collapsed && !rows.length && !pending"
      headline="No activity yet"
      sub="Connect Claude Code or Copilot on this computer; sessions appear here a few minutes after you use them."
      data-testid="activity-empty-none"
    >
      <NuxtLink
        to="/account#connect-a-tool"
        class="inline-flex items-center px-3 py-1.5 rounded-md bg-brand-harmony text-white text-sm font-semibold hover:opacity-90"
        data-testid="activity-empty-connect"
      >Connect a tool</NuxtLink>
    </UiEmptyState>
    <p
      v-else-if="!collapsed && !rows.length && pending"
      class="px-6 py-6 text-sm text-carbon-3"
      role="status"
      data-testid="activity-loading"
    >Loading…</p>
    <div v-else-if="!collapsed" class="relative overflow-x-auto">
      <table class="w-full text-sm">
        <thead class="text-[11px] text-carbon-3 uppercase tracking-[1.2px]">
          <tr class="bg-brand-harmony-sheer/40">
            <th scope="col" class="text-left font-bold px-6 py-3">Record</th>
            <th scope="col" class="text-left font-bold px-6 py-3">Device</th>
            <th scope="col" class="text-left font-bold px-6 py-3" data-testid="activity-project-head">{{ showsCountsTowards ? 'Counts towards' : 'Project' }}</th>
            <th scope="col" class="text-left font-bold px-6 py-3">Tool</th>
            <th scope="col" class="text-left font-bold px-6 py-3">When</th>
            <th scope="col" class="text-right font-bold px-6 py-3">Tokens</th>
            <th scope="col" class="text-right font-bold px-6 py-3">Cost</th>
            <th scope="col" class="px-6 py-3"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <tr v-for="r in rows" :key="r.kind + '|' + r.id" :data-testid="`activity-row-${r.id}`">
            <td class="px-6 py-3">
              <button
                v-if="r.kind !== 'm365-session'"
                type="button"
                class="text-carbon hover:text-brand-harmony hover:underline underline-offset-2 transition-colors text-[12px] font-semibold text-left"
                :data-testid="`activity-open-${r.id}`"
                :title="r.kind === 'session' ? `Session ${r.id}` : `View what the provider counted on ${r.day}`"
                @click="openDetail(r)"
              >
                <template v-if="r.kind === 'session'">{{ sessionSpan(r) }}</template>
                <template v-else>Provider-recorded day</template>
              </button>
              <span
                v-else
                class="text-carbon text-[12px] font-semibold"
                :data-testid="`activity-label-${r.id}`"
              >Microsoft 365 Copilot session</span>
              <span
                class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded"
                :class="r.kind === 'session' ? 'bg-brand-harmony-sheer text-carbon-2' : 'bg-brand-vision/15 text-carbon-2'"
                :data-testid="`activity-kind-${r.id}`"
              >{{ r.kind === 'session' ? 'session' : r.kind === 'm365-session' ? 'Microsoft session' : 'provider day' }}</span>
            </td>
            <td
              class="px-6 py-3 text-[12px]"
              :class="r.kind === 'session' && r.device_name ? 'text-carbon-2' : 'font-mono text-[11px] text-carbon-3'"
              :title="(r.kind === 'session' && r.instance_id) || ''"
              :data-testid="`activity-device-${r.id}`"
            >
              {{ rowDevice(r) ?? '—' }}
            </td>
            <td class="px-6 py-3">
              <CountsTowardsParts
                v-if="r.counts_towards"
                :value="r.counts_towards"
                :data-testid="`activity-counts-${r.id}`"
              />
              <template v-else>
                <span v-if="r.project_code" class="block font-semibold text-carbon" :data-testid="`activity-project-name-${r.id}`">{{ r.project_display_name ?? r.project_code }}</span>
                <span v-if="r.project_code && r.project_display_name" class="block text-[11px] text-carbon-3 font-mono">{{ r.project_code }}</span>
                <span v-if="!r.project_code" class="font-semibold text-carbon">—</span>
                <span
                  v-if="!r.attributed"
                  class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm/50 text-carbon-3"
                  title="No budget, so unallocated. Tag it to assign it."
                >unallocated</span>
              </template>
              <span
                v-if="(r.kind === 'provider-day' || r.kind === 'm365-session') && r.dismissed"
                class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm-2 text-carbon-2"
                title="You decided to leave this unallocated. The spend is untouched, and the decision is reversible."
                data-testid="activity-dismissed-badge"
              >dismissed</span>
              <span
                v-if="r.kind === 'session' && r.partly_ended"
                class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm-2 text-carbon-2"
                :title="`Part of this conversation ran on ${r.ended_project_code ?? 'an ended project'} (now ended). Re-tagging moves only the spilled portion.`"
                data-testid="partly-ended-badge"
              >partly on ended {{ r.ended_project_code ?? 'project' }}</span>
              <span
                v-if="r.kind === 'session' && r.backfilled"
                class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm-2 text-carbon-2"
                title="Imported from this device's earlier history, not reported live. Its cost is advisory."
                data-testid="backfilled-badge"
              >backfilled</span>
              <span
                v-if="r.activity"
                class="ml-2 text-[10px] font-medium px-1.5 py-0.5 rounded bg-brand-zeal-lite/60 text-carbon-2"
                :title="`Activity: ${r.activity}`"
              >{{ r.activity }}</span>
              <span
                v-if="isQuarantined(r)"
                class="ml-2 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-rag-amber/10 text-rag-amber"
                title="Unverified spend: this session claims an instance with no covering emit heartbeat. It's pending reconciliation (which confirms or removes it). Nothing is revoked or deleted; this is an early heads-up, not an enforcement action."
                data-testid="quarantined-badge"
              >unverified</span>
            </td>
            <td class="px-6 py-3">
              <span class="inline-flex items-center gap-1.5">
                <UiToolPill v-if="TOOL_BADGE[r.tool]" :tool="TOOL_BADGE[r.tool]!" />
                <span v-else class="text-[11px] font-semibold text-carbon-2" :data-testid="`activity-tool-${r.id}`">{{ clientMeta(r.tool).name }}</span>
                <span v-if="r.kind === 'provider-day' && daySurfaceParts(r).title" class="text-[11px] text-carbon-2" :data-testid="`activity-surface-${r.id}`">{{ daySurfaceParts(r).title }}</span>
                <span v-if="r.kind === 'provider-day' && daySurfaceParts(r).used" class="text-[11px] text-carbon-3" :data-testid="`activity-surfaces-used-${r.id}`">{{ daySurfaceParts(r).used }}</span>
                <UsageModelBadge v-if="r.kind === 'session'" :by-model="r.by_model" />
              </span>
            </td>
            <td class="px-6 py-3 text-carbon-2 text-[12px]" :data-testid="`activity-when-${r.id}`">
              <template v-if="r.kind === 'session'">{{ mounted ? fmtTimeAgo(r.ts_last) : utcDayOf(r.ts_last) }}</template>
              <template v-else-if="r.kind === 'm365-session'">{{ m365When(r) }}</template>
              <template v-else>{{ dayLabel(r.day) }}</template>
            </td>
            <td
              class="px-6 py-3 text-right text-carbon-2"
              style="font-variant-numeric: tabular-nums"
              :class="tokensMissing(r) ? 'italic text-carbon-3' : ''"
              :title="tokensMissing(r) ? (r.kind === 'm365-session' ? 'Microsoft meters credits and reports no tokens: the credits are real, the token count was never measured.' : 'This provider reports no token quantity for a recorded day: the cost is real, the token count was never measured.') : undefined"
              :data-testid="`activity-tokens-${r.id}`"
            >
              {{ tokensMissing(r) ? 'not reported' : fmtTokens(r.tokens) }}
            </td>
            <td class="px-6 py-3 text-right font-bold text-carbon" style="font-variant-numeric: tabular-nums">
              <span v-if="r.kind === 'provider-day' && r.openai_credits !== undefined" :data-testid="`activity-openai-credits-${r.id}`">
                {{ fmtProviderDayAmount(r.cost_usd, r.openai_credits) }}
              </span>
              <span
                v-else-if="('dollars_incomplete' in r && r.dollars_incomplete) || (r.kind === 'session' && r.codex_pricing === 'rate-unavailable')"
                class="font-normal text-carbon-3"
                :title="'dollars_incomplete' in r ? r.dollars_incomplete : 'Cost unavailable'"
                :data-testid="`activity-unpriced-${r.id}`"
              >not priced yet</span>
              <template v-else>{{ fmtUsd(r.cost_usd) }}</template>
              <span
                v-if="r.kind === 'session' && r.codex_pricing && r.codex_pricing !== 'rate-unavailable'"
                class="block text-[11px] font-normal text-carbon-3"
              >{{ CODEX_PRICING_LABEL[r.codex_pricing] }}</span>
              <span
                v-if="r.kind === 'm365-session'"
                class="block text-[11px] font-normal text-carbon-3"
                :data-testid="`activity-credits-${r.id}`"
              >{{ formatCredits(Number(r.credits)) }}</span>
            </td>
            <td class="px-6 py-3 text-right whitespace-nowrap">
              <UiButton v-if="r.kind !== 'm365-session'" kind="ghost" size="sm" :data-testid="`details-${r.id}`" @click="openDetail(r)">
                Details
              </UiButton>
              <UiButton
                v-if="!frozenReason(r)"
                kind="ghost"
                size="sm"
                :data-testid="`retag-${r.id}`"
                @click="retag(r)"
              >
                {{ r.counts_towards ? 'Change' : r.attributed ? 'Re-tag' : 'Tag' }}
              </UiButton>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="hasMore" class="px-6 py-4 border-t border-calm-2 text-center">
        <UiButton kind="ghost" size="sm" :disabled="pending" data-testid="activity-load-more" @click="load({ append: true })">
          {{ pending ? 'Loading…' : 'Load more' }}
        </UiButton>
      </div>
      <p v-if="filterSummary" class="px-6 py-3 border-t border-calm-2 text-[11px] text-carbon-3" data-testid="activity-filter-summary">
        {{ filterSummary }}
      </p>
    </div>
  </UiCard>
</template>
