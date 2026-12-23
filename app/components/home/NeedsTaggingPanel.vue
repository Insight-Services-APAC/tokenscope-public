<script setup lang="ts">
import { dateTimeFormat } from '#shared/format/date-time-format'
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { fmtUsd, fmtTokens, fmtSessionSpan, fmtUtcDay, clientMeta, parseInstantMs } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { apiErrorDetail } from '../../composables/useApiError'
import { keptOnEndedNote } from '#shared/usage/counts-towards'
import { formatCredits } from '../m365/types'
import { worklistAmount } from '../usage/tool-amount'
import {
  WORKLIST_LIST_LIMIT,
  WORKLIST_SMALL_ITEM_USD,
  type WorklistDay,
  type WorklistM365Session,
  type WorklistSession,
  type ProjectSuggestion,
  type SuggestionsResponse,
  WORKLIST_BULK_MAX_ITEMS,
} from '#shared/schemas/worklist'
import { suggestionReason } from '#shared/usage/project-suggestion'
import { daySurfaceParts } from '#shared/usage/copilot-surface'
import { groupSuggested, suggestionLookup } from '#shared/usage/suggestion-groups'

export interface WorklistSummary {
  untagged_cost_usd: string
  needs_tagging_count: number
  needs_tagging_sessions: number
  needs_tagging_days: number
  at_least?: boolean
}

const props = defineProps<{
  sessions: WorklistSession[]
  unaccounted: WorklistDay[]
  dismissed: { sessions: WorklistSession[]; unaccounted: WorklistDay[]; m365_sessions?: WorklistM365Session[] }
  m365Sessions?: WorklistM365Session[]
  summary: WorklistSummary
  loadFailed?: boolean
  loading?: boolean
  suggestions?: SuggestionsResponse | null
}>()

const emit = defineEmits<{
  tagSession: [WorklistSession]
  tagDay: [WorklistDay]
  dayDetail: [WorklistDay]
  tagM365: [WorklistM365Session]
  tagBulk: [{ sessions: string[]; unaccounted: string[]; m365_sessions: string[]; count: number; cost_usd: number; price_incomplete?: true; openai_credits?: number }]
  changed: []
}>()

const { timeZone, isLocal } = useViewerZone()
const sessionWhen = (s: WorklistSession) =>
  fmtSessionSpan(s.session_first, s.session_last, timeZone.value, { utcLabel: !isLocal.value })
const sessionDevice = (s: WorklistSession) => {
  if (!s.instance_id) return null
  const name = s.device_name?.trim()
  return name || null
}
const sessionDeviceId = (s: WorklistSession) => (s.instance_id && !s.device_name?.trim() ? s.instance_id.slice(0, 8) : null)

const sKey = (s: WorklistSession) => `s:${s.session_id}`
const dKey = (d: WorklistDay) => `d:${d.id}`
const mKey = (m: WorklistM365Session) => `m:${m.id}`
const selected = ref<Set<string>>(new Set())
const m365 = computed(() => props.m365Sessions ?? [])
const dismissedM365 = computed(() => props.dismissed.m365_sessions ?? [])
const costOf = (list: { cost_usd: string | number }[]) => list.reduce((a, x) => a + Number(x.cost_usd), 0)

const activeKeys = computed(() => [...props.sessions.map(sKey), ...props.unaccounted.map(dKey), ...m365.value.map(mKey)])

watch(activeKeys, (keys) => {
  const live = new Set(keys)
  const next = new Set([...selected.value].filter((k) => live.has(k)))
  if (next.size !== selected.value.size) selected.value = next
})

function toggle(key: string) {
  const next = new Set(selected.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selected.value = next
}
const isSelected = (key: string) => selected.value.has(key)

const selectedSessions = computed(() =>
  props.sessions.filter((s) => selected.value.has(sKey(s))),
)
const selectedDays = computed(() => props.unaccounted.filter((d) => selected.value.has(dKey(d))))
const selectedOpenaiCredits = computed(() => dayCreditsOf(selectedDays.value))
const selectedM365 = computed(() => m365.value.filter((m) => selected.value.has(mKey(m))))
const selectedCount = computed(() => selectedSessions.value.length + selectedDays.value.length + selectedM365.value.length)
// why(invariant): one item with no price makes every total that holds it a floor; an amount beside OpenAI credits already says what is left out.
interface Priced { dollars_incomplete?: string; price_incomplete?: true; openai_credits?: string }
const unpriced = (r: Priced) => r.price_incomplete === true || (r.dollars_incomplete !== undefined && r.openai_credits === undefined)
const unpricedIn = (...lists: Priced[][]) => lists.some((l) => l.some(unpriced))
const selectedUnpriced = computed(() => unpricedIn(selectedSessions.value, selectedDays.value, selectedM365.value))
const selectedCost = computed(
  () =>
    selectedSessions.value.reduce((a, s) => a + Number(s.cost_usd), 0) +
    selectedDays.value.reduce((a, d) => a + Number(d.cost_usd), 0) +
    costOf(selectedM365.value),
)

const allSelected = computed(
  () => activeKeys.value.length > 0 && selected.value.size === activeKeys.value.length,
)
const someSelected = computed(() => selected.value.size > 0 && !allSelected.value)

function toggleAll() {
  selected.value = allSelected.value ? new Set() : new Set(activeKeys.value)
}

const isSmall = (r: Priced & { cost_usd: string }) =>
  !unpriced(r) && !r.dollars_incomplete && r.openai_credits === undefined && Number(r.cost_usd) < WORKLIST_SMALL_ITEM_USD
const smallKeys = computed(() => [
  ...props.sessions.filter(isSmall).map(sKey),
  ...props.unaccounted.filter(isSmall).map(dKey),
  ...m365.value.filter(isSmall).map(mKey),
])
function selectSmall() {
  selected.value = new Set(smallKeys.value)
}
const { today: serverToday } = useServerClock()
const currentMonth = computed(() => serverToday.value?.slice(0, 7) ?? null)
function sessionMonth(s: WorklistSession): string | null {
  const ms = parseInstantMs(s.session_last)
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 7) : null
}
const isEarlierMonth = (month: string | null) => Boolean(month && currentMonth.value && month < currentMonth.value)
const earlierSessions = computed(() => props.sessions.filter((s) => isEarlierMonth(sessionMonth(s))))
const earlierDays = computed(() => props.unaccounted.filter((d) => isEarlierMonth(d.day.slice(0, 7))))
const earlierM365 = computed(() => m365.value.filter((m) => isEarlierMonth(m.day.slice(0, 7))))
function dayLabel(day: string): string {
  const year = serverToday.value?.slice(0, 4)
  return fmtUtcDay(day, { year: !year || day.slice(0, 4) !== year })
}
const earlierSet = computed(
  () => new Set([...earlierSessions.value.map(sKey), ...earlierDays.value.map(dKey), ...earlierM365.value.map(mKey)]),
)
const sessionsOpen = ref(false)
const daysOpen = ref(false)
const m365Open = ref(false)

const earlierKeys = computed(() => [...earlierSet.value])
function selectEarlier() {
  selected.value = new Set(earlierKeys.value)
}
const earlierLabel = computed(() => `Select the ${earlierKeys.value.length} from earlier months`)

const sessionsAtCap = computed(() => props.sessions.length >= WORKLIST_LIST_LIMIT)
const daysAtCap = computed(() => props.unaccounted.length >= WORKLIST_LIST_LIMIT)
const m365AtCap = computed(() => m365.value.length >= WORKLIST_LIST_LIMIT)
const monthLabel = (month: string) =>
  dateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.parse(`${month}-01T00:00:00Z`))
const foldLabel = (count: number, cost: number, atCap: boolean, openaiCredits?: number, atLeast = false) =>
  `Earlier months · ${count} ${count === 1 ? 'item' : 'items'}${atCap ? ' of those shown' : ''} · ${worklistAmount(cost, openaiCredits, atLeast)}`
type GroupItem<T> = { kind: 'row'; key: string; row: T } | { kind: 'fold'; key: string } | { kind: 'month'; key: string; label: string }

function groupItems<T>(
  all: T[],
  earlier: T[],
  open: boolean,
  key: (r: T) => string,
  month: (r: T) => string | null,
): GroupItem<T>[] {
  const old = new Set(earlier)
  const items: GroupItem<T>[] = all.filter((r) => !old.has(r)).map((row) => ({ kind: 'row', key: key(row), row }))
  if (!earlier.length) return items
  items.push({ kind: 'fold', key: 'fold' })
  if (!open) return items
  let current: string | null = null
  for (const row of earlier) {
    const m = month(row)
    if (m && m !== current) {
      current = m
      items.push({ kind: 'month', key: `month-${m}`, label: monthLabel(m) })
    }
    items.push({ kind: 'row', key: key(row), row })
  }
  return items
}
const sessionItems = computed(() => groupItems(props.sessions, earlierSessions.value, sessionsOpen.value, sKey, sessionMonth))
const dayItems = computed(() => groupItems(props.unaccounted, earlierDays.value, daysOpen.value, dKey, (d: WorklistDay) => d.day.slice(0, 7)))
const m365Items = computed(() =>
  groupItems(m365.value, earlierM365.value, m365Open.value, mKey, (m: WorklistM365Session) => m.day.slice(0, 7)),
)
const m365When = (m: WorklistM365Session) => {
  const first = m.first_at ?? m.last_at
  const last = m.last_at ?? m.first_at
  return first && last
    ? fmtSessionSpan(first, last, timeZone.value, { utcLabel: !isLocal.value })
    : `${dayLabel(m.day)} · time not reported`
}
const creditsLabel = (c: string) => formatCredits(Number(c))

const priceLabel = (r: Priced & { cost_usd: string }) => worklistAmount(r.cost_usd, r.openai_credits, unpriced(r))

function dismissTitle(r: Priced & { cost_usd: string }): string {
  const amount = unpriced(r) ? 'it' : priceLabel(r)
  return `Dismiss: leave ${amount} unallocated on your Business Unit`
}

const smallLabel = computed(() => `Select the ${smallKeys.value.length} under ${fmtUsd(WORKLIST_SMALL_ITEM_USD)}`)

const sessionsShownCost = computed(() => props.sessions.reduce((a, s) => a + Number(s.cost_usd), 0))
const daysShownCost = computed(() => props.unaccounted.reduce((a, d) => a + Number(d.cost_usd), 0))
function dayCreditsOf(days: WorklistDay[]): number | undefined {
  const creditedDays = days.filter((d) => d.openai_credits !== undefined)
  return creditedDays.length ? creditedDays.reduce((a, d) => a + Number(d.openai_credits), 0) : undefined
}
const daysShownOpenaiCredits = computed(() => dayCreditsOf(props.unaccounted))
const dismissedOpenaiCredits = computed(() => dayCreditsOf(props.dismissed.unaccounted))
const m365ShownCost = computed(() => costOf(m365.value))
const dismissedShown = computed(
  () => props.dismissed.sessions.length + props.dismissed.unaccounted.length + dismissedM365.value.length,
)
const dismissedShownCost = computed(
  () =>
    props.dismissed.sessions.reduce((a, s) => a + Number(s.cost_usd), 0) +
    props.dismissed.unaccounted.reduce((a, d) => a + Number(d.cost_usd), 0) +
    costOf(dismissedM365.value),
)
const dismissedAtCap = computed(
  () =>
    props.dismissed.sessions.length >= WORKLIST_LIST_LIMIT ||
    props.dismissed.unaccounted.length >= WORKLIST_LIST_LIMIT ||
    dismissedM365.value.length >= WORKLIST_LIST_LIMIT,
)

const moreSessions = computed(() =>
  Math.max(0, props.summary.needs_tagging_sessions - props.sessions.length),
)
const moreDays = computed(() =>
  Math.max(0, props.summary.needs_tagging_days - props.unaccounted.length),
)
const olderSessions = computed(() =>
  Math.max(0, props.sessions.length - props.summary.needs_tagging_sessions),
)
const olderDays = computed(() =>
  Math.max(0, props.unaccounted.length - props.summary.needs_tagging_days),
)
const olderCount = computed(() => olderSessions.value + olderDays.value + earlierM365.value.length)
const listedCount = computed(() => props.sessions.length + props.unaccounted.length + m365.value.length)
const monthCost = computed(() => Number(props.summary.untagged_cost_usd ?? 0))
const monthFloor = computed(() => props.summary.at_least === true && props.summary.needs_tagging_count > 0)
const listedFloor = computed(() => monthFloor.value || unpricedIn(props.sessions, props.unaccounted, m365.value))
const olderFloor = computed(() => unpricedIn(earlierSessions.value, earlierDays.value, earlierM365.value))
const monthSharePct = computed(() =>
  listedCost.value > 0 ? Math.min(100, (monthCost.value / listedCost.value) * 100) : 0,
)
const listedCost = computed(
  () =>
    props.sessions.reduce((a, s) => a + Number(s.cost_usd), 0) +
    props.unaccounted.reduce((a, d) => a + Number(d.cost_usd), 0) +
    m365ShownCost.value,
)
const olderCost = computed(() =>
  Math.max(0, listedCost.value - Number(props.summary.untagged_cost_usd ?? 0)),
)

const busy = ref<'dismiss' | 'restore' | 'accept' | null>(null)
const error = ref<string | null>(null)
const keptNote = ref<string | null>(null)

async function post(action: 'dismiss' | 'restore', sessions: string[], unaccounted: string[], m365Ids: string[] = []) {
  if (busy.value) return
  busy.value = action
  error.value = null
  keptNote.value = null
  try {
    const res = await $fetch<{ kept_on_ended?: number } | null>('/api/v1/me/worklist/bulk', {
      method: 'POST',
      body: { action, sessions, unaccounted, ...(m365Ids.length ? { m365_sessions: m365Ids } : {}) },
    })
    keptNote.value = keptOnEndedNote(res?.kept_on_ended ?? 0)
    selected.value = new Set()
    emit('changed')
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, `Could not ${action} those items`)
    emit('changed')
  } finally {
    busy.value = null
  }
}

const dismissSelected = () =>
  post(
    'dismiss',
    selectedSessions.value.map((s) => s.session_id),
    selectedDays.value.map((d) => d.id),
    selectedM365.value.map((m) => m.id),
  )
const dismissSession = (s: WorklistSession) => post('dismiss', [s.session_id], [])
const dismissDay = (d: WorklistDay) => post('dismiss', [], [d.id])
const dismissM365 = (m: WorklistM365Session) => post('dismiss', [], [], [m.id])
const restoreAll = () =>
  post(
    'restore',
    props.dismissed.sessions.map((s) => s.session_id),
    props.dismissed.unaccounted.map((d) => d.id),
    dismissedM365.value.map((m) => m.id),
  )
const restoreSession = (s: WorklistSession) => post('restore', [s.session_id], [])
const restoreDay = (d: WorklistDay) => post('restore', [], [d.id])
const restoreM365 = (m: WorklistM365Session) => post('restore', [], [], [m.id])

const lookup = computed(() => suggestionLookup(props.suggestions))
const sessionSuggestion = (s: WorklistSession): ProjectSuggestion | null => lookup.value.session(s)
const daySuggestion = (d: WorklistDay): ProjectSuggestion | null => lookup.value.day(d)
const suggestedSessions = computed(() => props.sessions.filter((s) => sessionSuggestion(s)))
const suggestedDays = computed(() => props.unaccounted.filter((d) => daySuggestion(d)))
const suggestedCount = computed(() => suggestedSessions.value.length + suggestedDays.value.length)
const suggestedCost = computed(() => costOf(suggestedSessions.value) + costOf(suggestedDays.value))
const suggestedOpenaiCredits = computed(() => dayCreditsOf(suggestedDays.value))
const suggestedKeys = computed(() => [...suggestedSessions.value.map(sKey), ...suggestedDays.value.map(dKey)])
const suggestedLabel = computed(() => `Select the ${suggestedKeys.value.length} with a suggestion`)
function selectSuggested() {
  selected.value = new Set(suggestedKeys.value)
}
const acceptReport = ref<{ code: string; name: string; tagged: number; failed: string | null }[] | null>(null)
const acceptSkipped = ref(0)

async function accept(sessions: WorklistSession[], days: WorklistDay[]) {
  if (busy.value) return
  const groups = groupSuggested(lookup.value, sessions, days)
  if (!groups.length) return
  busy.value = 'accept'
  error.value = null
  keptNote.value = null
  acceptReport.value = null
  acceptSkipped.value = 0
  const report: { code: string; name: string; tagged: number; failed: string | null }[] = []
  let kept = 0
  let skipped = 0
  try {
    for (const g of groups) {
      const ids = [...g.sessions.map((id) => ({ s: id })), ...g.unaccounted.map((id) => ({ d: id }))]
      let tagged = 0
      let failed: string | null = null
      for (let i = 0; i < ids.length; i += WORKLIST_BULK_MAX_ITEMS) {
        const chunk = ids.slice(i, i + WORKLIST_BULK_MAX_ITEMS)
        try {
          const res = await $fetch<{ total?: number; kept_on_ended?: number; skipped_decided?: number } | null>('/api/v1/me/worklist/bulk', {
            method: 'POST',
            body: {
              action: 'tag',
              project_id: g.project.project_id,
              sessions: chunk.flatMap((x) => ('s' in x ? [x.s] : [])),
              unaccounted: chunk.flatMap((x) => ('d' in x ? [x.d] : [])),
              only_undecided: true,
            },
          })
          tagged += res?.total ?? 0
          kept += res?.kept_on_ended ?? 0
          skipped += res?.skipped_decided ?? 0
        } catch (e: unknown) {
          failed = apiErrorDetail(e, 'Could not tag those items')
          break
        }
      }
      report.push({ code: g.project.project_code, name: g.project.project_name, tagged, failed })
    }
  } finally {
    acceptReport.value = report
    acceptSkipped.value = skipped
    keptNote.value = keptOnEndedNote(kept)
    selected.value = new Set()
    busy.value = null
    emit('changed')
  }
}
const acceptAll = () => accept(suggestedSessions.value, suggestedDays.value)
const acceptSession = (s: WorklistSession) => accept([s], [])
const acceptDay = (d: WorklistDay) => accept([], [d])

function tagSelected() {
  emit('tagBulk', {
    sessions: selectedSessions.value.map((s) => s.session_id),
    unaccounted: selectedDays.value.map((d) => d.id),
    m365_sessions: selectedM365.value.map((m) => m.id),
    count: selectedCount.value,
    cost_usd: selectedCost.value,
    ...(selectedUnpriced.value ? { price_incomplete: true as const } : {}),
    ...(selectedOpenaiCredits.value === undefined ? {} : { openai_credits: selectedOpenaiCredits.value }),
  })
}

const loadUnknown = computed(() => props.loadFailed === true)
const decisionRejected = computed(() => !loadUnknown.value && error.value !== null)
const settled = computed(() => !loadUnknown.value && !decisionRejected.value)

const showDismissed = ref(false)
</script>

<template>
  <UiCard id="worklist" accent="zeal" data-testid="untagged-card" class="mb-4">
    <div class="flex items-baseline gap-3 flex-wrap">
      <UiEyebrow>Still undecided</UiEyebrow>
      <span
        v-if="listedCount"
        class="text-2xl font-bold text-brand-zeal-ink"
        style="font-variant-numeric: tabular-nums"
        data-testid="undecided-total"
      >{{ worklistAmount(listedCost, daysShownOpenaiCredits, listedFloor) }}</span>
      <span v-if="listedCount" class="text-sm text-carbon-2">
        · {{ listedCount }} {{ listedCount === 1 ? 'item' : 'items' }}
      </span>
      <button
        v-if="dismissedShown"
        type="button"
        class="ml-auto text-[11px] text-carbon-3 hover:text-brand-harmony underline underline-offset-2"
        data-testid="dismissed-toggle"
        :aria-expanded="showDismissed"
        @click="showDismissed = !showDismissed"
      >
        {{ dismissedShown }} dismissed · {{ worklistAmount(dismissedShownCost, dismissedOpenaiCredits, unpricedIn(dismissed.sessions, dismissed.unaccounted, dismissedM365)) }}
        · {{ showDismissed ? 'hide' : 'show' }}
      </button>
    </div>

    <div v-if="listedCount && (daysShownOpenaiCredits === undefined || listedCost !== 0)" class="mt-3 max-w-[420px]" data-testid="undecided-split">
      <div
v-if="!listedFloor" class="flex h-1.5 rounded-full overflow-hidden bg-calm-2" role="img"
           :aria-label="`${worklistAmount(monthCost, undefined, monthFloor)} this month, ${worklistAmount(olderCost, undefined, olderFloor)} from earlier months`">
        <div class="h-full bg-brand-zeal" :style="{ width: `${monthSharePct}%` }" />
      </div>
      <div
class="flex flex-wrap gap-x-6 gap-y-1 mt-1.5 text-[12px]"
           style="font-variant-numeric: tabular-nums">
        <span class="text-carbon-2">
          <span class="inline-block w-2 h-2 rounded-full bg-brand-zeal align-middle mr-1.5" />
          This month <b class="text-carbon">{{ worklistAmount(monthCost, undefined, monthFloor) }}</b>
          · {{ summary.needs_tagging_count }}
        </span>
        <span v-if="olderCount" class="text-carbon-2" data-testid="undecided-older">
          <span class="inline-block w-2 h-2 rounded-full bg-calm align-middle mr-1.5" />
          Earlier months <b class="text-carbon">{{ worklistAmount(olderCost, undefined, olderFloor) }}</b>
          · {{ olderCount }}
        </span>
      </div>
    </div>

    <p v-if="error" class="text-xs text-rag-red mt-2" role="alert" data-testid="worklist-error">{{ error }}</p>
    <p v-if="keptNote" class="text-xs text-carbon-2 mt-2" role="status" data-testid="worklist-kept">
      {{ keptNote }}. Usage on an ended budget stays there.
    </p>

    <div
      v-if="suggestedCount"
      class="mt-3 flex items-center gap-3 flex-wrap rounded-lg bg-brand-harmony-sheer px-3 py-2 text-xs"
      data-testid="suggestions-banner"
    >
      <span class="text-carbon-2">
        <b class="text-carbon">{{ suggestedCount }}</b> {{ suggestedCount === 1 ? 'has' : 'have' }} a suggestion from your own earlier choices
        · <span style="font-variant-numeric: tabular-nums">{{ worklistAmount(suggestedCost, suggestedOpenaiCredits, unpricedIn(suggestedSessions, suggestedDays)) }}</span>
      </span>
      <UiButton
        kind="primary"
        size="sm"
        :disabled="busy !== null"
        data-testid="suggestions-accept-all"
        @click="acceptAll"
      >
        {{ busy === 'accept' ? 'Tagging…' : `Accept these ${suggestedCount} suggestions` }}
      </UiButton>
      <span class="text-carbon-3">
        {{ groupSuggested(lookup, suggestedSessions, suggestedDays).map((g) => `${g.project.project_code} ${g.sessions.length + g.unaccounted.length}`).join(' · ') }}
      </span>
    </div>
    <div v-if="acceptReport" class="mt-2 text-xs" role="status" data-testid="suggestions-report">
      <p
        v-for="r in acceptReport"
        :key="r.code"
        :class="r.failed ? 'text-rag-red' : 'text-carbon-2'"
        :data-testid="`suggestions-report-${r.code}`"
      >
        {{ r.failed ? `${r.code} ${r.name}: ${r.tagged} tagged, then it stopped: ${r.failed}` : `${r.tagged} tagged to ${r.code} ${r.name}` }}
      </p>
      <p v-if="acceptSkipped" class="text-carbon-2" data-testid="suggestions-report-skipped">
        {{ acceptSkipped }} {{ acceptSkipped === 1 ? 'was' : 'were' }} already decided elsewhere and {{ acceptSkipped === 1 ? 'was' : 'were' }} left as {{ acceptSkipped === 1 ? 'it is' : 'they are' }}.
      </p>
    </div>

    <div
      v-if="activeKeys.length"
      class="mt-3 flex items-center gap-3 flex-wrap text-xs"
      data-testid="worklist-toolbar"
    >
      <label class="flex items-center gap-2 text-carbon-2 cursor-pointer">
        <input
          type="checkbox"
          class="rounded border-calm-2"
          :checked="allSelected"
          :indeterminate="someSelected"
          data-testid="worklist-select-all"
          @change="toggleAll"
        >
        Select all
      </label>
      <button
        v-if="smallKeys.length"
        type="button"
        class="text-carbon-3 hover:text-brand-harmony underline underline-offset-2"
        data-testid="worklist-select-small"
        @click="selectSmall"
      >
        {{ smallLabel }}
      </button>
      <button
        v-if="suggestedKeys.length"
        type="button"
        class="text-carbon-3 hover:text-brand-harmony underline underline-offset-2"
        data-testid="worklist-select-suggested"
        @click="selectSuggested"
      >
        {{ suggestedLabel }}
      </button>
      <button
        v-if="earlierKeys.length"
        type="button"
        class="text-carbon-3 hover:text-brand-harmony underline underline-offset-2"
        data-testid="worklist-select-earlier"
        @click="selectEarlier"
      >
        {{ earlierLabel }}
      </button>

      <div
        v-if="selectedCount"
        class="ml-auto flex flex-wrap items-center gap-2 rounded-lg bg-brand-harmony-sheer px-3 py-1.5"
        data-testid="worklist-action-bar"
      >
        <span class="font-semibold text-carbon" style="font-variant-numeric: tabular-nums">
          {{ selectedCount }} selected · {{ worklistAmount(selectedCost, selectedOpenaiCredits, selectedUnpriced) }}
        </span>
        <UiButton kind="primary" size="sm" data-testid="worklist-tag-selected" @click="tagSelected">
          Tag…
        </UiButton>
        <UiButton
          kind="secondary"
          size="sm"
          :disabled="busy !== null"
          data-testid="worklist-dismiss-selected"
          @click="dismissSelected"
        >
          {{ busy === 'dismiss' ? 'Dismissing…' : 'Dismiss' }}
        </UiButton>
        <UiButton kind="ghost" size="sm" data-testid="worklist-clear" @click="selected = new Set()">
          Clear
        </UiButton>
      </div>
    </div>

    <div v-if="sessions.length" class="mt-4" data-testid="untagged-sessions">
      <div class="flex items-baseline gap-2 text-[11px] text-carbon-3 mb-2">
        <span class="font-bold uppercase tracking-[1px] text-carbon-2">Sessions</span>
        <span data-testid="sessions-subtotal">{{ sessions.length }} · {{ worklistAmount(sessionsShownCost, undefined, unpricedIn(sessions)) }}</span>
        <span v-if="moreSessions">· {{ moreSessions }} more this month not shown</span>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
        <template v-for="item in sessionItems" :key="item.key">
        <button
          v-if="item.kind === 'fold'"
          type="button"
          class="md:col-span-2 text-left text-xs font-semibold text-brand-harmony hover:underline underline-offset-2 py-1"
          :aria-expanded="sessionsOpen"
          data-testid="sessions-earlier-toggle"
          @click="sessionsOpen = !sessionsOpen"
        >{{ sessionsOpen ? '▾' : '▸' }} {{ foldLabel(earlierSessions.length, costOf(earlierSessions), sessionsAtCap, undefined, unpricedIn(earlierSessions)) }}</button>
        <p
          v-else-if="item.kind === 'month'"
          class="md:col-span-2 text-[11px] font-bold uppercase tracking-[1px] text-carbon-3 mt-1"
          data-testid="sessions-earlier-month"
        >{{ item.label }}</p>
        <div
          v-else
          class="flex flex-wrap sm:flex-nowrap items-center gap-2.5 rounded-lg border px-3 py-2.5 transition-colors"
          :class="isSelected(sKey(item.row)) ? 'border-brand-harmony bg-brand-harmony-sheer' : 'border-brand-zeal-lite/70 bg-white/70'"
          :data-testid="`untagged-${item.row.session_id}`"
        >
          <input
            type="checkbox"
            class="rounded border-calm-2 shrink-0"
            :checked="isSelected(sKey(item.row))"
            :aria-label="`Select session ${item.row.session_id}`"
            :data-testid="`select-${item.row.session_id}`"
            @change="toggle(sKey(item.row))"
          >
          <Icon :name="clientMeta(item.row.tool).icon" class="text-base shrink-0" :title="clientMeta(item.row.tool).name" />
          <div class="min-w-32 sm:min-w-0 flex-1">
            <div class="text-xs text-carbon truncate" :title="`Session ${item.row.session_id}`">
              <span class="font-semibold" :data-testid="`untagged-when-${item.row.session_id}`">{{ sessionWhen(item.row) }}</span>
              <UsageModelBadge :by-model="item.row.by_model" class="ml-1.5 align-middle" />
            </div>
            <div class="text-[11px] text-carbon-3 mt-0.5 truncate" :data-testid="`untagged-device-${item.row.session_id}`">
              {{ clientMeta(item.row.tool).name }}<template v-if="sessionDevice(item.row)"> · {{ sessionDevice(item.row) }}</template><template v-else-if="sessionDeviceId(item.row)"> · unnamed device <span class="font-mono text-[10px] opacity-70" title="Name this device under My devices">{{ sessionDeviceId(item.row) }}</span></template> · {{ fmtTokens(item.row.tokens) }}
            </div>
            <div
              v-if="sessionSuggestion(item.row)"
              class="text-[11px] text-brand-harmony mt-0.5 truncate"
              :title="suggestionReason(sessionSuggestion(item.row)!, 'device')"
              :data-testid="`suggestion-${item.row.session_id}`"
            >
              ↳ {{ sessionSuggestion(item.row)!.project_code }} {{ sessionSuggestion(item.row)!.project_name }}
              <span class="text-carbon-3">· {{ suggestionReason(sessionSuggestion(item.row)!, 'device') }}</span>
            </div>
          </div>
          <span
            class="text-sm font-bold text-carbon shrink-0"
            style="font-variant-numeric: tabular-nums"
          >{{ priceLabel(item.row) }}</span>
          <UiButton
            v-if="sessionSuggestion(item.row)"
            kind="primary"
            size="sm"
            :disabled="busy !== null"
            :title="suggestionReason(sessionSuggestion(item.row)!, 'device')"
            :data-testid="`accept-${item.row.session_id}`"
            @click="acceptSession(item.row)"
          >
            Accept
          </UiButton>
          <UiButton
            :kind="sessionSuggestion(item.row) ? 'secondary' : 'primary'"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`tag-${item.row.session_id}`"
            @click="emit('tagSession', item.row)"
          >
            Tag
          </UiButton>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :title="dismissTitle(item.row)"
            :data-testid="`dismiss-${item.row.session_id}`"
            @click="dismissSession(item.row)"
          >
            Dismiss
          </UiButton>
        </div>
        </template>
      </div>
    </div>

    <p v-else-if="loading && !unaccounted.length && !m365.length" class="text-xs text-carbon-3 mt-3" role="status" data-testid="worklist-loading">Loading…</p>
    <template v-else-if="!unaccounted.length && !m365.length && settled">
      <p class="text-xs text-carbon-2 mt-3" data-testid="worklist-empty">
        Nothing needs tagging: all your spend is on a project, categorised, or dismissed.
      </p>
    </template>
    <p
      v-else-if="!unaccounted.length && !m365.length && loadUnknown"
      class="text-xs text-carbon-3 mt-3"
      data-testid="worklist-unknown"
    >
      Couldn't load your worklist, so this list may be incomplete. Retry above.
    </p>
    <p
      v-else-if="!unaccounted.length && !m365.length"
      class="text-xs text-carbon-3 mt-3"
      data-testid="worklist-stale"
    >
      Your last change didn't go through, so this list may be out of date.
    </p>

    <div v-if="unaccounted.length" class="mt-5 pt-4 border-t border-brand-zeal-lite/70" data-testid="unaccounted-section">
      <div class="flex items-baseline gap-2 text-[11px] text-carbon-3 mb-2">
        <span class="font-bold uppercase tracking-[1px] text-carbon-2">Provider-recorded days</span>
        <span data-testid="days-subtotal">{{ unaccounted.length }} · {{ worklistAmount(daysShownCost, daysShownOpenaiCredits, unpricedIn(unaccounted)) }}</span>
        <span v-if="moreDays">· {{ moreDays }} more this month not shown</span>
      </div>
      <p class="text-xs text-carbon-2 mb-2">
        Usage your provider recorded for these days outside the usage matched from your devices.
      </p>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
        <template v-for="item in dayItems" :key="item.key">
        <button
          v-if="item.kind === 'fold'"
          type="button"
          class="md:col-span-2 text-left text-xs font-semibold text-brand-harmony hover:underline underline-offset-2 py-1"
          :aria-expanded="daysOpen"
          data-testid="days-earlier-toggle"
          @click="daysOpen = !daysOpen"
        >{{ daysOpen ? '▾' : '▸' }} {{ foldLabel(earlierDays.length, costOf(earlierDays), daysAtCap, dayCreditsOf(earlierDays), unpricedIn(earlierDays)) }}</button>
        <p
          v-else-if="item.kind === 'month'"
          class="md:col-span-2 text-[11px] font-bold uppercase tracking-[1px] text-carbon-3 mt-1"
          data-testid="days-earlier-month"
        >{{ item.label }}</p>
        <div
          v-else
          class="flex flex-wrap sm:flex-nowrap items-center gap-2.5 rounded-lg border border-dashed px-3 py-2.5 transition-colors"
          :class="isSelected(dKey(item.row)) ? 'border-brand-harmony bg-brand-harmony-sheer' : 'border-brand-zeal-lite/90 bg-brand-zeal-lite/15'"
          :data-testid="`unaccounted-row-${item.row.id}`"
        >
          <input
            type="checkbox"
            class="rounded border-calm-2 shrink-0"
            :checked="isSelected(dKey(item.row))"
            :aria-label="`Select ${dayLabel(item.row.day)}`"
            :data-testid="`select-day-${item.row.id}`"
            @change="toggle(dKey(item.row))"
          >
          <Icon :name="clientMeta(item.row.tool).icon" class="text-base shrink-0" :title="clientMeta(item.row.tool).name" />
          <div class="min-w-32 sm:min-w-0 flex-1">
            <div class="text-xs text-carbon truncate">
              <span class="font-semibold">{{ dayLabel(item.row.day) }}</span>
              <span class="text-carbon-3"> · {{ clientMeta(item.row.tool).name }}<template v-if="daySurfaceParts(item.row).title"> · <span :data-testid="`day-surface-${item.row.id}`">{{ daySurfaceParts(item.row).title }}</span></template><template v-if="item.row.tokens"> · {{ fmtTokens(item.row.tokens) }}</template></span>
              <span v-if="daySurfaceParts(item.row).used" class="text-[11px] text-carbon-3" :data-testid="`day-surfaces-used-${item.row.id}`"> · {{ daySurfaceParts(item.row).used }}</span>
            </div>
            <div
              v-if="daySuggestion(item.row)"
              class="text-[11px] text-brand-harmony mt-0.5 truncate"
              :title="suggestionReason(daySuggestion(item.row)!, 'tool-day')"
              :data-testid="`suggestion-day-${item.row.id}`"
            >
              ↳ {{ daySuggestion(item.row)!.project_code }} {{ daySuggestion(item.row)!.project_name }}
              <span class="text-carbon-3">· {{ suggestionReason(daySuggestion(item.row)!, 'tool-day') }}</span>
            </div>
          </div>
          <span
            class="text-sm font-bold text-carbon shrink-0"
            style="font-variant-numeric: tabular-nums"
          >{{ priceLabel(item.row) }}</span>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`unaccounted-details-${item.row.id}`"
            @click="emit('dayDetail', item.row)"
          >
            Details
          </UiButton>
          <UiButton
            v-if="daySuggestion(item.row)"
            kind="primary"
            size="sm"
            :disabled="busy !== null"
            :title="suggestionReason(daySuggestion(item.row)!, 'tool-day')"
            :data-testid="`accept-day-${item.row.id}`"
            @click="acceptDay(item.row)"
          >
            Accept
          </UiButton>
          <UiButton
            :kind="daySuggestion(item.row) ? 'secondary' : 'primary'"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`unaccounted-tag-${item.row.id}`"
            @click="emit('tagDay', item.row)"
          >
            Tag
          </UiButton>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :title="dismissTitle(item.row)"
            :data-testid="`dismiss-day-${item.row.id}`"
            @click="dismissDay(item.row)"
          >
            Dismiss
          </UiButton>
        </div>
        </template>
      </div>
    </div>

    <div v-if="m365.length" class="mt-5 pt-4 border-t border-brand-zeal-lite/70" data-testid="m365-sessions-section">
      <div class="flex items-baseline gap-2 text-[11px] text-carbon-3 mb-2">
        <span class="font-bold uppercase tracking-[1px] text-carbon-2">Microsoft 365 Copilot sessions</span>
        <span data-testid="m365-subtotal">{{ m365.length }} · {{ worklistAmount(m365ShownCost, undefined, unpricedIn(m365)) }}</span>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
        <template v-for="item in m365Items" :key="item.key">
        <button
          v-if="item.kind === 'fold'"
          type="button"
          class="md:col-span-2 text-left text-xs font-semibold text-brand-harmony hover:underline underline-offset-2 py-1"
          :aria-expanded="m365Open"
          data-testid="m365-earlier-toggle"
          @click="m365Open = !m365Open"
        >{{ m365Open ? '▾' : '▸' }} {{ foldLabel(earlierM365.length, costOf(earlierM365), m365AtCap, undefined, unpricedIn(earlierM365)) }}</button>
        <p
          v-else-if="item.kind === 'month'"
          class="md:col-span-2 text-[11px] font-bold uppercase tracking-[1px] text-carbon-3 mt-1"
          data-testid="m365-earlier-month"
        >{{ item.label }}</p>
        <div
          v-else
          class="flex flex-wrap sm:flex-nowrap items-center gap-2.5 rounded-lg border px-3 py-2.5 transition-colors"
          :class="isSelected(mKey(item.row)) ? 'border-brand-harmony bg-brand-harmony-sheer' : 'border-brand-zeal-lite/70 bg-white/70'"
          :data-testid="`m365-untagged-${item.row.id}`"
        >
          <input
            type="checkbox"
            class="rounded border-calm-2 shrink-0"
            :checked="isSelected(mKey(item.row))"
            :aria-label="`Select Microsoft 365 Copilot session of ${dayLabel(item.row.day)}`"
            :data-testid="`select-m365-${item.row.id}`"
            @change="toggle(mKey(item.row))"
          >
          <span class="inline-block w-2 h-2 rounded-full shrink-0" style="background: var(--lane-m365)" aria-hidden="true" />
          <div class="min-w-32 sm:min-w-0 flex-1">
            <div class="text-xs text-carbon truncate">
              <span class="font-semibold" :data-testid="`m365-when-${item.row.id}`">{{ m365When(item.row) }}</span>
            </div>
            <div class="text-[11px] text-carbon-3 mt-0.5 truncate">Microsoft 365 Copilot · {{ creditsLabel(item.row.credits) }}</div>
          </div>
          <span class="text-sm font-bold text-carbon shrink-0" style="font-variant-numeric: tabular-nums">{{ priceLabel(item.row) }}</span>
          <UiButton
            kind="primary"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`m365-tag-${item.row.id}`"
            @click="emit('tagM365', item.row)"
          >
            Tag
          </UiButton>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :title="dismissTitle(item.row)"
            :data-testid="`m365-dismiss-${item.row.id}`"
            @click="dismissM365(item.row)"
          >
            Dismiss
          </UiButton>
        </div>
        </template>
      </div>
    </div>

    <div
      v-if="showDismissed && dismissedShown"
      class="mt-5 pt-4 border-t border-calm-2"
      data-testid="dismissed-section"
    >
      <div class="flex items-baseline gap-2 mb-2">
        <span class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2">Dismissed</span>
        <span class="text-[11px] text-carbon-3">
          stays unallocated on your Business Unit<template v-if="dismissedAtCap"> · showing the most recent {{ WORKLIST_LIST_LIMIT }} per kind</template>
        </span>
        <UiButton
          kind="ghost"
          size="sm"
          class="ml-auto"
          :disabled="busy !== null"
          data-testid="restore-all"
          @click="restoreAll"
        >
          {{ busy === 'restore' ? 'Restoring…' : `Restore ${dismissedShown} shown` }}
        </UiButton>
      </div>
      <ul class="divide-y divide-calm-2 rounded-lg border border-calm-2 bg-white/50">
        <li
          v-for="s in dismissed.sessions"
          :key="s.session_id"
          class="flex items-center gap-3 px-3 py-2"
          :data-testid="`dismissed-${s.session_id}`"
        >
          <Icon :name="clientMeta(s.tool).icon" class="text-sm shrink-0 opacity-60" aria-hidden="true" />
          <span class="text-[11px] text-carbon-3 min-w-0 flex-1 truncate">
            <span :title="`Session ${s.session_id}`">{{ sessionWhen(s) }}</span><template v-if="sessionDevice(s)"> · {{ sessionDevice(s) }}</template>
          </span>
          <span class="text-xs text-carbon-2 shrink-0" style="font-variant-numeric: tabular-nums">{{ priceLabel(s) }}</span>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`restore-${s.session_id}`"
            @click="restoreSession(s)"
          >
            Restore
          </UiButton>
        </li>
        <li
          v-for="u in dismissed.unaccounted"
          :key="u.id"
          class="flex items-center gap-3 px-3 py-2"
          :data-testid="`dismissed-day-${u.id}`"
        >
          <Icon :name="clientMeta(u.tool).icon" class="text-sm shrink-0 opacity-60" aria-hidden="true" />
          <span class="text-[11px] text-carbon-3 min-w-0 flex-1 truncate">
            {{ dayLabel(u.day) }} · {{ clientMeta(u.tool).name }}<template v-if="daySurfaceParts(u).title"> · {{ daySurfaceParts(u).title }}</template>
          </span>
          <span class="text-xs text-carbon-2 shrink-0" style="font-variant-numeric: tabular-nums">{{ priceLabel(u) }}</span>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`restore-day-${u.id}`"
            @click="restoreDay(u)"
          >
            Restore
          </UiButton>
        </li>
        <li
          v-for="m in dismissedM365"
          :key="m.id"
          class="flex items-center gap-3 px-3 py-2"
          :data-testid="`dismissed-m365-${m.id}`"
        >
          <span class="inline-block w-2 h-2 rounded-full shrink-0 opacity-60" style="background: var(--lane-m365)" aria-hidden="true" />
          <span class="text-[11px] text-carbon-3 min-w-0 flex-1 truncate">
            {{ m365When(m) }} · Microsoft 365 Copilot · {{ creditsLabel(m.credits) }}
          </span>
          <span class="text-xs text-carbon-2 shrink-0" style="font-variant-numeric: tabular-nums">{{ priceLabel(m) }}</span>
          <UiButton
            kind="ghost"
            size="sm"
            :disabled="busy !== null"
            :data-testid="`restore-m365-${m.id}`"
            @click="restoreM365(m)"
          >
            Restore
          </UiButton>
        </li>
      </ul>
    </div>
  </UiCard>
</template>
