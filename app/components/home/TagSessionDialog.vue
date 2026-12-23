<script setup lang="ts">
import { ref, computed, watch, type Ref } from 'vue'
import UiButton from '../ui/Button.vue'
import { fmtTokens, fmtTimeAgo, fmtSessionSpan, fmtSpanDuration, fmtUtcDay, clientMeta } from '../../composables/useFormat'
import { worklistAmount } from '../usage/tool-amount'
import { useViewerZone } from '../../composables/useViewerZone'
import { deviceLabel } from '#shared/schemas/device-name'
import { apiErrorDetail } from '../../composables/useApiError'
import { useModalA11y } from '../../composables/useModalA11y'
import { useMyAssignmentsRead } from '../../composables/useMyAssignments'
import {
  ASSIGNED_TAG_FAILED_NOTE,
  ASSIGNED_TAG_GROUP_LABEL,
  ASSIGNED_TAG_NOTE,
  ASSIGNED_TAG_NOTE_BULK,
  BUDGET_LABEL,
  OWN_NO_PROJECT_LABEL,
  OWN_NO_PROJECT_NOTE,
} from '#shared/reports/vocabulary'
import { keptOnEndedNote, type TagSaveResult } from '#shared/usage/counts-towards'

export interface TagTarget {
  session_id: string
  instance_id: string | null
  tool: string
  cost_usd: string | number
  price_incomplete?: true
  tokens: number | null
  last_event: string
  first_event?: string
  device_name?: string | null
  project_id: string | null
  no_project?: boolean
  activity: string | null
  by_model?: { model: string; tokens: number; cost_usd: string }[]
  assign_url?: string
  subject_kind?: 'session' | 'day' | 'bulk'
  subject_label?: string
  credits?: string
  openai_credits?: string | number
  bulk?: { sessions: string[]; unaccounted: string[]; m365_sessions?: string[] }
}

const amountOf = (t: TagTarget) => worklistAmount(t.cost_usd, t.openai_credits, t.price_incomplete === true)
const props = defineProps<{
  target: TagTarget | null
  projects: { id: string; code: string; display_name: string; type?: string }[]
  activityTypes: { label: string; is_mine?: boolean }[]
}>()

const BUDGET_TYPE_LABELS: Record<string, string> = {
  billable: 'Billable',
  pursuit: 'Pursuit',
  internal: 'Internal',
}
const budgetGroups = computed(() => {
  const order = ['billable', 'pursuit', 'internal']
  const byType = new Map<string, typeof props.projects>()
  for (const p of props.projects) {
    const key = p.type && order.includes(p.type) ? p.type : 'other'
    if (!byType.has(key)) byType.set(key, [])
    byType.get(key)!.push(p)
  }
  return [...order, 'other']
    .filter((k) => byType.has(k))
    .map((k) => ({ key: k, label: BUDGET_TYPE_LABELS[k] ?? 'Other', projects: byType.get(k)! }))
})

const myActivities = computed(() => props.activityTypes.filter((a) => a.is_mine).map((a) => a.label))

const bulkCount = computed(() => {
  const b = props.target?.bulk
  return b ? b.sessions.length + b.unaccounted.length + (b.m365_sessions?.length ?? 0) : 0
})
const bulkBreakdown = computed(() => {
  const b = props.target?.bulk
  if (!b) return ''
  const parts: string[] = []
  if (b.sessions.length) parts.push(`${b.sessions.length} session${b.sessions.length === 1 ? '' : 's'}`)
  if (b.unaccounted.length) parts.push(`${b.unaccounted.length} provider-recorded day${b.unaccounted.length === 1 ? '' : 's'}`)
  const ms = b.m365_sessions?.length ?? 0
  if (ms) parts.push(`${ms} Microsoft 365 Copilot session${ms === 1 ? '' : 's'}`)
  return parts.join(' · ')
})
const { timeZone, isLocal } = useViewerZone()
const sessionWhen = computed(() => {
  const t = props.target
  if (!t?.first_event) return null
  return fmtSessionSpan(t.first_event, t.last_event, timeZone.value, { utcLabel: !isLocal.value })
})
const sessionDuration = computed(() =>
  props.target?.first_event ? fmtSpanDuration(props.target.first_event, props.target.last_event) : null,
)
const sessionDevice = computed(() => {
  const t = props.target
  if (!t?.instance_id) return null
  return deviceLabel({ instance_id: t.instance_id, tool: t.tool, display_name: t.device_name })
})

const M365_TOOL_KEY = 'm365-copilot'
const isM365 = computed(() => {
  const t = props.target
  if (!t || t.bulk || t.subject_kind === 'day') return false
  return t.tool === M365_TOOL_KEY || t.credits !== undefined
})
const m365Credits = computed(() => {
  const c = props.target?.credits
  return c === undefined ? '' : `${Math.round(Number(c)).toLocaleString('en-US')} credits`
})
const m365When = computed(() => {
  const t = props.target
  if (!t || !isM365.value) return null
  if (t.first_event) return sessionWhen.value ?? `last activity ${fmtTimeAgo(t.last_event)}`
  const day = t.subject_label ?? t.last_event
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return `${fmtUtcDay(day, { year: true })} (UTC day) · time not reported`
  return `last activity ${fmtTimeAgo(t.last_event)}`
})

const emit = defineEmits<{ close: []; saved: [result: TagSaveResult] }>()

const NOT_ON_A_PROJECT = '__not_on_a_project'

const projectId = ref('')
const openedProjectId = ref('')
const activity = ref('')
const saving = ref(false)
const error = ref<string | null>(null)
const firstField = ref<HTMLSelectElement | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const titleId = 'tag-dialog-title'

watch(
  () => props.target,
  (t) => {
    if (!t) return
    projectId.value = t.project_id ?? (t.no_project ? NOT_ON_A_PROJECT : '')
    openedProjectId.value = projectId.value
    activity.value = t.activity ?? ''
    error.value = null
  },
  { immediate: true },
)

const coverage = useMyAssignmentsRead<{ assignments: unknown[] }>('/api/v1/me/assignments')
const covered = computed(() => coverage.ready.value && (coverage.data.value?.assignments.length ?? 0) > 0)
const mayBeCovered = computed(() => covered.value || coverage.failed.value)
const assigned = ref<{ id: string; code: string; display_name: string }[]>([])
const assignedFailed = ref(false)
let assignedAsk = 0
async function loadAssigned() {
  const mine = ++assignedAsk
  assigned.value = []
  assignedFailed.value = false
  const t = props.target
  if (!t || !mayBeCovered.value) return
  const query = t.bulk
    ? {}
    : isM365.value
      ? { m365_session: t.session_id }
      : t.subject_kind === 'day'
        ? { day: t.session_id }
        : { session: t.session_id }
  try {
    const res = await $fetch<{ projects: { id: string; code: string; display_name: string }[] }>(
      '/api/v1/me/tag-projects',
      { query },
    )
    if (mine === assignedAsk) assigned.value = res?.projects ?? []
  } catch (err) {
    const code = (err as { statusCode?: number } | null)?.statusCode
    if (code === 404 || code === 403) return
    if (mine === assignedAsk) assignedFailed.value = true
  }
}
watch([() => props.target, mayBeCovered], loadAssigned, { immediate: true })
const isAssignedChoice = computed(() => assigned.value.some((p) => p.id === projectId.value))

useModalA11y({
  isOpen: () => !!props.target,
  dialogEl,
  firstField: firstField as Ref<HTMLElement | null>,
  onClose: () => emit('close'),
})

function budgetAxis(): { project_id?: string | null } {
  if (projectId.value === openedProjectId.value || projectId.value === '') return {}
  return { project_id: projectId.value === NOT_ON_A_PROJECT ? null : projectId.value }
}

const canSave = computed(
  () => !props.target?.bulk || !!projectId.value || activity.value.trim().length > 0,
)

const budgetNote = computed(() => {
  if (projectId.value === NOT_ON_A_PROJECT) return OWN_NO_PROJECT_NOTE
  if (isAssignedChoice.value && projectId.value !== openedProjectId.value) {
    return props.target?.bulk ? ASSIGNED_TAG_NOTE_BULK : ASSIGNED_TAG_NOTE
  }
  if (projectId.value && projectId.value !== openedProjectId.value) {
    return 'Your own tag. It overrides your default project and any assignment.'
  }
  return null
})

interface Refusal {
  data?: {
    data?: {
      type?: string
      uncovered?: { tool: string; day: string }[]
      uncovered_count?: number
    }
  }
}
function refusalText(e: unknown, subject: 'session' | 'day' | 'bulk'): string {
  const d = (e as Refusal | null)?.data?.data
  if (!d?.type?.endsWith('/errors/not-covered')) return apiErrorDetail(e, 'Save failed')
  const listed = (d.uncovered ?? []).map((u) => `${fmtUtcDay(u.day)} (${clientMeta(u.tool).name})`)
  const more = (d.uncovered_count ?? listed.length) - listed.length
  const days = listed.length ? ` Not covered: ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}.` : ''
  const what = subject === 'bulk' ? 'Some of these items have' : subject === 'day' ? 'This day has' : 'This session has'
  return `You are not a member of this budget. An assignment lets you tag to it only on the days and tools it covers you. ${what} usage outside them.${days} Nothing was changed.`
}

async function save() {
  if (saving.value) return
  const t = props.target
  if (!t) return
  if (!canSave.value) return
  saving.value = true
  error.value = null
  try {
    if (t.bulk) {
      const res = await $fetch<{ kept_on_ended?: number } | null>('/api/v1/me/worklist/bulk', {
        method: 'POST',
        body: {
          action: 'tag',
          sessions: t.bulk.sessions,
          unaccounted: t.bulk.unaccounted,
          ...(t.bulk.m365_sessions?.length ? { m365_sessions: t.bulk.m365_sessions } : {}),
          ...budgetAxis(),
          activity: activity.value.trim() || null,
        },
      })
      emit('saved', { note: keptOnEndedNote(res?.kept_on_ended ?? 0) })
      return
    }
    const res = await $fetch<{ kept_on_ended?: { project_code: string; days: number } | null } | null>(
      t.assign_url ?? `/api/v1/me/sessions/${t.session_id}/assign`,
      {
        method: 'POST',
        body: { ...budgetAxis(), activity: activity.value.trim() || null },
      },
    )
    emit('saved', { note: keptOnEndedNote(res?.kept_on_ended?.days ?? 0, { unit: 'day', projectCode: res?.kept_on_ended?.project_code }) })
  } catch (e: unknown) {
    error.value = refusalText(e, t.bulk ? 'bulk' : t.subject_kind === 'day' ? 'day' : 'session')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div
    v-if="target"
    class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
    data-testid="tag-session-modal"
    @click.self="emit('close')"
  >
    <div
      ref="dialogEl"
      class="w-full max-w-md bg-white rounded-xl shadow-xl"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
    >
      <div class="px-6 py-4 border-b border-calm-2 flex items-start justify-between gap-4">
        <div>
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">
            <template v-if="target.bulk">Tag selected items</template>
            <template v-else-if="target.subject_kind === 'day'">{{ target.project_id || target.activity ? 'Re-tag usage' : 'Tag unaccounted usage' }}</template>
            <template v-else-if="isM365">{{ target.project_id || target.activity ? 'Re-tag Microsoft 365 Copilot session' : 'Tag Microsoft 365 Copilot session' }}</template>
            <template v-else>{{ target.project_id || target.activity ? 'Re-tag session' : 'Tag session' }}</template>
          </p>
          <h2 v-if="target.bulk" :id="titleId" class="text-lg font-bold text-carbon mt-0.5">
            {{ bulkCount }} {{ bulkCount === 1 ? 'item' : 'items' }}
          </h2>
          <h2 v-else-if="isM365" :id="titleId" class="inline-flex items-center gap-1.5 text-lg font-bold text-carbon mt-0.5">
            Microsoft 365 Copilot
          </h2>
          <h2 v-else :id="titleId" class="inline-flex items-center gap-1.5 text-lg font-bold text-carbon mt-0.5">
            <Icon :name="clientMeta(target.tool).icon" class="text-base" aria-hidden="true" />
            {{ clientMeta(target.tool).name }}
            <UsageModelBadge v-if="target.subject_kind !== 'day'" :by-model="target.by_model" />
          </h2>
        </div>
        <UiButton kind="ghost" size="sm" data-testid="tag-close" @click="emit('close')">Close</UiButton>
      </div>
      <div class="px-6 py-4">
        <dl class="grid grid-cols-[5rem_1fr] gap-x-2 gap-y-1 text-xs mb-4 items-baseline">
          <template v-if="target.bulk">
            <dt class="text-carbon-3">Items</dt>
            <dd class="text-carbon" data-testid="tag-bulk-items">{{ bulkBreakdown }}</dd>
            <dt class="text-carbon-3">Spend</dt>
            <dd class="text-carbon">{{ amountOf(target) }}</dd>
          </template>
          <template v-else-if="target.subject_kind === 'day'">
            <dt class="text-carbon-3">Day</dt>
            <dd class="text-carbon">{{ target.subject_label ?? target.session_id }}</dd>
            <dt class="text-carbon-3">Usage</dt>
            <dd class="text-carbon" data-testid="tag-day-usage">
              {{ amountOf(target) }} ·
              <span v-if="target.tokens == null" class="italic text-carbon-3" title="This provider reports no token quantity for a recorded day: the cost is real, the token count was never measured.">tokens not reported</span>
              <template v-else>{{ fmtTokens(target.tokens) }} tokens</template>
            </dd>
          </template>
          <template v-else-if="isM365">
            <dt class="text-carbon-3">When</dt>
            <dd class="text-carbon" data-testid="tag-m365-when">{{ m365When }}</dd>
            <dt class="text-carbon-3">Usage</dt>
            <dd class="text-carbon" data-testid="tag-m365-usage">
              {{ amountOf(target) }}<template v-if="m365Credits"> · {{ m365Credits }}</template> ·
              <span class="italic text-carbon-3" title="Microsoft meters credits and reports no tokens: the credits are real, the token count was never measured.">tokens not reported</span>
            </dd>
          </template>
          <template v-else>
            <dt class="text-carbon-3">When</dt>
            <dd class="text-carbon" data-testid="tag-session-when">
              <template v-if="sessionWhen">
                <span class="font-semibold">{{ sessionWhen }}</span> · {{ sessionDuration }}
              </template>
              <template v-else>last activity {{ fmtTimeAgo(target.last_event) }}</template>
            </dd>
            <dt class="text-carbon-3">Device</dt>
            <dd class="text-carbon-2 truncate" :title="target.instance_id ?? ''" data-testid="tag-session-device">
              <span :class="target.device_name ? 'font-semibold text-carbon' : ''">{{ sessionDevice ?? '—' }}</span>
            </dd>
            <dt class="text-carbon-3">Spend</dt>
            <dd class="text-carbon" data-testid="tag-session-spend">
              {{ amountOf(target) }} ·
              <span v-if="target.tokens == null" class="italic text-carbon-3">tokens not reported</span>
              <template v-else>{{ fmtTokens(target.tokens) }} tokens</template>
            </dd>
            <dt class="text-carbon-3">Session</dt>
            <dd class="font-mono text-[11px] text-carbon-3 truncate" :title="target.session_id">{{ target.session_id }}</dd>
          </template>
        </dl>
        <p v-if="target.bulk" class="text-[12px] text-carbon-2 mb-3">
          One save for every selected item. Pick a <strong>budget</strong> and/or an
          <strong>activity</strong> : it applies to all of them, or to none if any item fails.
        </p>
        <p v-else-if="isM365" class="text-[12px] text-carbon-2 mb-3">
          Assign a <strong>budget</strong> and/or an <strong>activity</strong> to this Microsoft 365 Copilot session. Choose “{{ OWN_NO_PROJECT_LABEL }}” if it belongs on none of them; clear the activity to untag it.
        </p>
        <p v-else-if="target.subject_kind === 'day'" class="text-[12px] text-carbon-2 mb-3">
          This day's usage was counted by the provider but never captured by OTel (e.g. an un-enrolled container). Assign a <strong>budget</strong> and/or an <strong>activity</strong>, same as a session.
        </p>
        <p v-else class="text-[12px] text-carbon-2 mb-3">
          Assign a <strong>budget</strong> and/or an <strong>activity</strong>. Budgets are billable, pursuit or internal. Choose “{{ OWN_NO_PROJECT_LABEL }}” if this belongs on none of them; clear the activity to untag it.
        </p>

        <label for="tag-budget" class="text-[12px] font-semibold text-carbon">{{ BUDGET_LABEL }}</label>
        <select
          id="tag-budget"
          ref="firstField"
          v-model="projectId"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
          aria-describedby="tag-budget-note"
          data-testid="tag-project"
        >
          <option v-if="openedProjectId === ''" value="">{{ target.bulk ? 'Choose a budget' : 'No change' }}</option>
          <optgroup v-for="g in budgetGroups" :key="g.key" :label="g.label">
            <option v-for="p in g.projects" :key="p.id" :value="p.id">{{ p.code }}: {{ p.display_name }}</option>
          </optgroup>
          <optgroup v-if="assigned.length" :label="ASSIGNED_TAG_GROUP_LABEL" data-testid="tag-project-assigned">
            <option v-for="p in assigned" :key="p.id" :value="p.id">{{ p.code }}: {{ p.display_name }}</option>
          </optgroup>
          <option v-if="!target.bulk" :value="NOT_ON_A_PROJECT" data-testid="tag-project-none">{{ OWN_NO_PROJECT_LABEL }}</option>
        </select>
        <p id="tag-budget-note" class="mt-1 mb-3 min-h-[1rem] text-[11px] text-carbon-2" data-testid="tag-budget-note">
          <template v-if="budgetNote">{{ budgetNote }}</template>
          <template v-else-if="target.bulk">To answer “{{ OWN_NO_PROJECT_LABEL }}” for several items, use Dismiss in the list.</template>
        </p>
        <p v-if="assignedFailed" class="-mt-2 mb-3 text-[11px] text-carbon-2" role="status" data-testid="tag-assigned-failed">
          {{ ASSIGNED_TAG_FAILED_NOTE }}
          <button type="button" class="ml-1 underline underline-offset-2 hover:text-brand-harmony" data-testid="tag-assigned-retry" @click="loadAssigned()">Try again</button>
        </p>

        <label for="tag-activity-input" class="text-[12px] font-semibold text-carbon">Activity</label>
        <div v-if="myActivities.length" class="flex flex-wrap gap-1.5 mt-1 mb-1.5" data-testid="tag-activity-mine">
          <button
            v-for="label in myActivities"
            :key="label"
            type="button"
            class="px-2 py-0.5 text-[11px] rounded-full border border-calm-2 text-carbon-2 hover:border-brand-harmony hover:text-brand-harmony transition-colors"
            :class="activity === label ? 'border-brand-harmony text-brand-harmony bg-brand-harmony-sheer' : ''"
            @click="activity = label"
          >
            {{ label }}
          </button>
        </div>
        <input
          id="tag-activity-input"
          v-model="activity"
          list="tag-activity-types"
          placeholder="e.g. Research, Documentation"
          class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
          data-testid="tag-activity"
          @keyup.enter="save"
        >
        <datalist id="tag-activity-types">
          <option v-for="a in activityTypes" :key="a.label" :value="a.label" />
        </datalist>

        <p v-if="error" class="text-xs text-rag-red mt-3" data-testid="tag-error" role="alert">{{ error }}</p>

        <div class="flex justify-end gap-2 mt-5">
          <UiButton kind="ghost" data-testid="tag-cancel" @click="emit('close')">Cancel</UiButton>
          <UiButton kind="primary" :disabled="saving || !canSave" data-testid="tag-submit" @click="save">
            {{ saving ? 'Saving…' : 'Save' }}
          </UiButton>
        </div>
      </div>
    </div>
  </div>
</template>
