<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AllocatorModeToggle, { type AllocatorMode } from '../../components/allocator/AllocatorModeToggle.vue'
import DevChipPicker, { type AssignedDev } from '../../components/allocator/DevChipPicker.vue'
import TopupLog, { type TopupRow } from '../../components/allocator/TopupLog.vue'
import { capsOverPoolWarning } from '#shared/override-warnings'
import { warningFromError } from '../../utils/warning-from-error'
import ConsumptionCard from '../../components/allocator/ConsumptionCard.vue'
import type { Crumb } from '../../components/ui/Breadcrumb.vue'
import { apiErrorDetail, isConfirmedRejection } from '../../composables/useApiError'
import { fmtInstant } from '../../composables/useFormat'
import { projectState, regionWords } from '../../components/allocator/project-state'
import { useViewerZone } from '../../composables/useViewerZone'
import { useServerClock } from '../../composables/useServerClock'
import { monthYearWords } from '#shared/format/month-words'
import { utcMonthStartInstant } from '#shared/reports/clock'

const { timeZone: viewerZone } = useViewerZone()

interface FocusedAlloc {
  id: string
  scope_type: string
  scope_id: string
  budget_usd: string
  effective: string
  effective_from?: string | null
  effective_to?: string | null
  allocation_kind: string
  allocation_mode: 'shared_pool' | 'per_dev_fixed'
  source: string
  is_pinned: boolean
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  region_code: string | null
  region_name?: string | null
  project_end_date?: string | null
  project_ended?: boolean
  cou_code: string | null
  cou_display_name: string | null
}

interface PerDevCap {
  allocation_id: string
  teammate_id: string
  email: string
  display_name: string | null
  budget_usd: string
}

interface AllocDetail {
  focused: FocusedAlloc
  siblings: Array<{ id: string; budget_usd: string; effective: string; allocation_kind: string }>
  devs: AssignedDev[]
  topups: TopupRow[]
  per_dev_caps: PerDevCap[]
  pool_total_usd: number | null
  month_budget_usd?: number | null
  continued_by?: { id: string; from_day: string | null } | null
  topup_warn_usd: number
  audit: Array<{
    id: string
    event_type: string
    ts_recorded: string
    actor_display_name: string | null
    payload: Record<string, unknown> | null
  }>
}

function serverToUiMode(m: 'shared_pool' | 'per_dev_fixed'): AllocatorMode {
  return m === 'per_dev_fixed' ? 'per-dev-fixed' : 'shared-pool'
}
function uiToServerMode(m: AllocatorMode): 'shared_pool' | 'per_dev_fixed' {
  return m === 'per-dev-fixed' ? 'per_dev_fixed' : 'shared_pool'
}

const route = useRoute()
const id = computed(() => String(route.params.id))
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id.value)) {
  throw createError({ statusCode: 404, statusMessage: 'Allocation not found', fatal: true })
}

const { data, refresh, pending, error } = await useFetch<AllocDetail>(
  () => `/api/v1/allocations/${encodeURIComponent(id.value)}`,
  { default: () => null as unknown as AllocDetail },
)

const loadState = computed<'not-found' | 'forbidden' | 'refused' | 'failed' | null>(() => {
  if (!error.value) return null
  const status = (error.value as { statusCode?: number }).statusCode
  if (status === 404) return 'not-found'
  if (status === 403) return 'forbidden'
  return isConfirmedRejection(error.value) ? 'refused' : 'failed'
})
const refusedDetail = computed(() => apiErrorDetail(error.value, 'none').replace(/\.$/, ''))

const mode = ref<AllocatorMode>('shared-pool')
const budgetUsd = ref('')
const fromIso = ref('')
const toIso = ref('')

function isoToDateInput(v: string | null | undefined): string {
  if (!v) return ''
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 10)
}

watch(
  () => data.value?.focused,
  (focused) => {
    if (!focused) return
    budgetUsd.value = Number(focused.budget_usd).toFixed(2)
    mode.value = serverToUiMode(focused.allocation_mode)
    fromIso.value = isoToDateInput(focused.effective_from)
    toIso.value = isoToDateInput(focused.effective_to)
  },
  { immediate: true },
)

const consumptionTotalUsd = computed(() => {
  if (!data.value?.focused) return 0
  // why(invariant): the spend beside it is this month's, so the budget is this month's too; with none this month the budget being edited stands in.
  if (data.value.month_budget_usd != null) return data.value.month_budget_usd
  let total = Number(data.value.focused.budget_usd)
  for (const s of data.value.siblings) {
    if (s.allocation_kind !== 'burst') total += Number(s.budget_usd)
  }
  return total
})

const projectIdForConsumption = computed(() => data.value?.focused?.project_id ?? null)
const {
  data: consumption,
  execute: loadConsumption,
  error: consumptionError,
  pending: consumptionPending,
} = await useFetch<{
  total_cost_usd: string
  reconciled_cost_usd: string
  lower_bound?: true
}>(
  () =>
    projectIdForConsumption.value
      ? `/api/v1/projects/${projectIdForConsumption.value}/consumption`
      : '',
  {
    default: () => ({ total_cost_usd: '0.00', reconciled_cost_usd: '0.00' }),
    immediate: !!projectIdForConsumption.value,
  },
)
watch(projectIdForConsumption, (id, before) => {
  if (id && !before) void loadConsumption()
})
const consumptionState = computed<'loading' | 'refused' | 'failed' | 'ready'>(() => {
  if (!projectIdForConsumption.value) return 'ready'
  if (consumptionPending.value) return 'loading'
  if (consumptionError.value) return isConfirmedRejection(consumptionError.value) ? 'refused' : 'failed'
  return 'ready'
})
const consumptionRefusedDetail = computed(() => apiErrorDetail(consumptionError.value, 'none').replace(/\.$/, ''))
const consumptionUsedUsd = computed(() => Number(consumption.value?.total_cost_usd ?? 0))
const consumptionReconciledUsd = computed(() =>
  Number(consumption.value?.reconciled_cost_usd ?? 0),
)

const crumbs = computed<Crumb[]>(() => {
  const focused = data.value?.focused
  const list: Crumb[] = [{ label: 'My projects', to: '/projects' }]
  const name = focused?.project_display_name ?? focused?.project_code
  if (name) {
    list.push(
      focused?.project_code
        ? { label: name, to: `/projects/${encodeURIComponent(focused.project_code)}` }
        : { label: name },
    )
  }
  list.push({ label: 'Budget' })
  return list
})

// why(invariant): the server applies a new amount on a project budget that covers a month before this UTC one, by its stored or its new From, from this month's start, and refuses dates that end before it or start after this month, so nothing is promised for those; unknown today shows nothing.
const { today: serverToday } = useServerClock()
const amountFromWords = computed(() => {
  const f = data.value?.focused
  const today = serverToday.value
  if (!f || !today || f.scope_type !== 'project' || !f.effective_from) return null
  if (f.allocation_kind !== 'baseline' && f.allocation_kind !== 'top-up') return null
  // why(invariant): a budget another row carries on has only closed months, so a new amount belongs on that row and none is promised here.
  if (data.value?.continued_by) return null
  const month = today.slice(0, 7)
  if (!fromIso.value || !toIso.value || toIso.value <= `${month}-01` || fromIso.value.slice(0, 7) > month) return null
  const coversClosedMonth = f.effective_from < utcMonthStartInstant(today) || fromIso.value.slice(0, 7) < month
  return coversClosedMonth ? monthYearWords(today) : null
})
const carriedOn = computed(() => {
  const next = data.value?.continued_by
  if (!next) return null
  return { to: `/allocations/${encodeURIComponent(next.id)}`, from: next.from_day ? monthYearWords(next.from_day) : null }
})

const savedFlash = ref(false)
const saveError = ref<string | null>(null)
const saving = ref(false)

const canSave = computed(() => {
  if (saving.value) return false
  if (!/^\d+(\.\d{1,2})?$/.test(budgetUsd.value)) return false
  if (Number(budgetUsd.value) <= 0) return false
  if (!fromIso.value || !toIso.value) return false
  return fromIso.value < toIso.value
})

async function save() {
  if (!data.value?.focused) return
  saving.value = true
  saveError.value = null
  try {
    const saved = await $fetch<{ continued_by: string | null }>(`/api/v1/allocations/${encodeURIComponent(id.value)}`, {
      method: 'PATCH',
      body: {
        budget_usd: budgetUsd.value,
        effective: `[${fromIso.value}T00:00:00Z,${toIso.value}T00:00:00Z)`,
      },
    })
    // why(invariant): a new amount on a running budget is carried by a new row from this month, so the editor moves to that row instead of showing the old one ending at the month start.
    if (saved.continued_by && saved.continued_by !== id.value) await navigateTo(`/allocations/${encodeURIComponent(saved.continued_by)}`)
    else await refresh()
    savedFlash.value = true
    setTimeout(() => {
      savedFlash.value = false
    }, 2200)
  } catch (err) {
    saveError.value = apiErrorDetail(err, 'Save failed.')
  } finally {
    saving.value = false
  }
}

const topupSubmitting = ref(false)
const topupError = ref<string | null>(null)
const topupServerWarning = ref<string | null>(null)

async function addTopup(payload: {
  budget_usd: string
  effective_from: string
  effective_to: string
  reason: string
  acknowledged_warning?: string
}) {
  topupSubmitting.value = true
  topupError.value = null
  try {
    await $fetch(`/api/v1/allocations/${encodeURIComponent(id.value)}/topups`, {
      method: 'POST',
      body: {
        budget_usd: payload.budget_usd,
        effective: `[${payload.effective_from}T00:00:00Z,${payload.effective_to}T00:00:00Z)`,
        reason: payload.reason || undefined,
        acknowledged_warning: payload.acknowledged_warning,
      },
    })
    topupServerWarning.value = null
    await refresh()
  } catch (err) {
    const changed = warningFromError(err)
    if (changed) {
      topupServerWarning.value = changed
      topupError.value = 'The warning changed. Read it above, then add again to go ahead.'
    } else {
      topupError.value = apiErrorDetail(err, 'Top-up failed.')
    }
  } finally {
    topupSubmitting.value = false
  }
}

interface TeammateResult {
  id: string
  email: string
  display_name: string | null
}

const addSearch = ref('')
const addResults = ref<TeammateResult[]>([])
const addError = ref<string | null>(null)

const teammateSearch = useDebouncedSearch<TeammateResult[]>({
  search: async (term) => {
    const res = await $fetch<{ teammates: TeammateResult[] }>('/api/v1/pickers/teammates', {
      query: { q: term },
    })
    return res.teammates.slice(0, 8)
  },
  apply: (results) => {
    addResults.value = results
  },
  onError: (err) => {
    addError.value = apiErrorDetail(err, 'Teammate search failed.')
  },
})

function onAddSearch() {
  addError.value = null
  const term = addSearch.value.trim()
  if (term.length < 2) {
    teammateSearch.cancel()
    addResults.value = []
    return
  }
  teammateSearch.run(term)
}

async function addMember(teammateId: string) {
  const projectId = data.value?.focused?.project_id
  if (!projectId) return
  addError.value = null
  try {
    await $fetch(`/api/v1/admin/projects/${projectId}/assignments`, {
      method: 'POST',
      body: { teammate_id: teammateId },
    })
    addSearch.value = ''
    teammateSearch.cancel()
    addResults.value = []
    await refresh()
  } catch (err) {
    addError.value = apiErrorDetail(err, 'Could not add the developer.')
  }
}

async function removeMember(teammateId: string) {
  const projectId = data.value?.focused?.project_id
  if (!projectId) return
  addError.value = null
  try {
    await $fetch(`/api/v1/admin/projects/${projectId}/assignments/${teammateId}`, {
      method: 'DELETE',
    })
    await refresh()
  } catch (err) {
    addError.value = apiErrorDetail(err, 'Could not remove the developer.')
  }
}

const capInputs = ref<Record<string, string>>({})

watch(
  () => data.value,
  (next) => {
    if (!next) return
    const caps: Record<string, string> = {}
    for (const dev of next.devs) {
      const existing = next.per_dev_caps.find((c) => c.teammate_id === dev.teammate_id)
      caps[dev.teammate_id] = existing ? Number(existing.budget_usd).toFixed(2) : ''
    }
    capInputs.value = caps
  },
  { immediate: true },
)

function splitEvenly() {
  const devs = data.value?.devs ?? []
  if (devs.length === 0) return
  const each = (Number(budgetUsd.value || 0) / devs.length).toFixed(2)
  const next: Record<string, string> = {}
  for (const dev of devs) next[dev.teammate_id] = each
  capInputs.value = next
}

const capsWarning = computed(() => {
  const pool = data.value?.pool_total_usd
  if (pool == null || mode.value !== 'per-dev-fixed') return null
  const sum = (data.value?.devs ?? []).reduce((acc, d) => acc + Math.round(Number(capInputs.value[d.teammate_id] || 0) * 100), 0)
  return capsOverPoolWarning(sum / 100, pool)
})

const staleCapsWarning = ref<string | null>(null)
const shownCapsWarning = computed(() => staleCapsWarning.value ?? capsWarning.value)
watch(capInputs, () => (staleCapsWarning.value = null), { deep: true })

const splitSaved = ref(false)
const splitError = ref<string | null>(null)
const splitting = ref(false)

async function saveSplit() {
  splitting.value = true
  splitError.value = null
  try {
    const serverMode = uiToServerMode(mode.value)
    const body =
      serverMode === 'per_dev_fixed'
        ? {
            mode: 'per_dev_fixed' as const,
            acknowledged_warning: shownCapsWarning.value ?? undefined,
            caps: (data.value?.devs ?? []).map((d) => ({
              teammate_id: d.teammate_id,
              budget_usd: Number(capInputs.value[d.teammate_id] || 0).toFixed(2),
            })),
          }
        : { mode: 'shared_pool' as const }
    await $fetch(`/api/v1/allocations/${encodeURIComponent(id.value)}/split`, {
      method: 'POST',
      body,
    })
    await refresh()
    staleCapsWarning.value = null
    splitSaved.value = true
    setTimeout(() => {
      splitSaved.value = false
    }, 2200)
  } catch (err) {
    const changed = warningFromError(err)
    if (changed) {
      staleCapsWarning.value = changed
      splitError.value = 'The warning changed. Read it above, then save again to go ahead.'
    } else {
      splitError.value = apiErrorDetail(err, 'Split save failed.')
    }
  } finally {
    splitting.value = false
  }
}

function humaniseEventType(eventType: string): string {
  switch (eventType) {
    case 'allocation-created':
      return 'Budget created'
    case 'allocation-updated':
      return 'Budget updated'
    case 'allocation-topup-added':
      return 'Top-up added'
    case 'project-updated':
      return 'Project updated'
    case 'project-member-added':
    case 'project-member-removed':
    case 'project-member-role-changed':
    case 'project-manager-granted':
    case 'project-manager-revoked':
      return 'Members changed'
    case 'allocation-split-set':
      return 'Developer split set'
    default: {
      const words = eventType.replace(/[-_]+/g, ' ').trim()
      return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Change'
    }
  }
}
</script>

<template>
  <div v-if="!pending && data" class="max-w-[1440px] mx-auto px-10 py-8 pb-20">
    <UiPageHead
      eyebrow="Budget editor"
      :title="data.focused.project_display_name ?? data.focused.project_code ?? 'Budget'"
      :sub="`${regionWords(data.focused)} · ${data.focused.cou_display_name ?? data.focused.cou_code ?? '—'}`"
    >
      <template #actions>
        <UiBadge
          v-if="projectState(data.focused).badge"
          :kind="projectState(data.focused).badge!.kind"
          data-testid="alloc-project-state"
        >{{ projectState(data.focused).badge!.label }}</UiBadge>
        <NuxtLink to="/allocations">
          <UiButton kind="secondary" size="sm">Cancel</UiButton>
        </NuxtLink>
        <UiButton
          kind="primary"
          size="sm"
          :disabled="!canSave"
          :title="!canSave && !saving ? 'Fix the form first: the budget must be positive and From must come before Until.' : undefined"
          data-testid="alloc-save"
          @click="save"
        >
          {{ saving ? 'Saving…' : 'Save changes' }}
        </UiButton>
      </template>
    </UiPageHead>
    <UiBreadcrumb :crumbs="crumbs" class="-mt-6 mb-6" />

    <div
      v-if="savedFlash"
      class="mb-5 px-4 py-3 rounded-md bg-rag-green/10 border border-rag-green/30 text-sm text-[#166534]"
      data-testid="save-flash"
    >
      ✓ Saved · audit logged
    </div>
    <div
      v-if="saveError"
      class="mb-5 px-4 py-3 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-sm text-brand-heart"
      data-testid="save-error"
    >
      Save failed: {{ saveError }}
    </div>

    <div
      v-if="carriedOn"
      class="mb-5 px-4 py-3 rounded-md bg-brand-harmony-sheer border border-calm-2 text-sm text-carbon-2"
      data-testid="alloc-carried-on"
    >
      This is an earlier amount of this budget, kept for the months it covered. The budget carries on with a changed amount<template v-if="carriedOn.from"> from {{ carriedOn.from }}</template>.
      <NuxtLink :to="carriedOn.to" class="font-bold text-brand-harmony underline" data-testid="alloc-carried-on-link">Open the latest amount</NuxtLink>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-[1.6fr_1fr] gap-6">
      <div class="space-y-5">
        <UiCard>
          <div class="text-sm font-bold text-carbon mb-3">Allocation mode</div>
          <AllocatorModeToggle v-model="mode" />
        </UiCard>

        <UiCard>
          <div class="text-sm font-bold text-carbon mb-3">Budget and period</div>
          <div class="grid grid-cols-3 gap-4">
            <label class="text-xs">
              <span class="block text-carbon-3 font-bold uppercase tracking-[1px] mb-1">
                Project budget a month (USD)
              </span>
              <input
                v-model="budgetUsd"
                type="text"
                inputmode="decimal"
                class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                data-testid="alloc-budget"
              >
            </label>
            <label class="text-xs">
              <span class="block text-carbon-3 font-bold uppercase tracking-[1px] mb-1">From</span>
              <input
                v-model="fromIso"
                type="date"
                class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="alloc-from"
              >
            </label>
            <label class="text-xs">
              <span class="block text-carbon-3 font-bold uppercase tracking-[1px] mb-1">Until (UTC, not included)</span>
              <input
                v-model="toIso"
                type="date"
                class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
                data-testid="alloc-to"
              >
            </label>
          </div>
          <p v-if="amountFromWords" class="text-[12px] text-carbon-3 mt-3" data-testid="alloc-amount-from">
            A new amount takes effect from {{ amountFromWords }}; earlier months keep the amount they had.
          </p>
        </UiCard>

        <UiCard>
          <div class="text-sm font-bold text-carbon mb-3">Members</div>
          <DevChipPicker :devs="data.devs" @remove="removeMember" />

          <div class="mt-4 pt-4 border-t border-calm-2">
            <div class="text-xs text-carbon-3 font-bold uppercase tracking-[1px] mb-2">
              Add a developer
            </div>
            <input
              v-model="addSearch"
              type="text"
              placeholder="Search teammates by name or email…"
              class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
              data-testid="dev-add-search"
              @input="onAddSearch"
            >
            <div
              v-if="addError"
              class="mt-2 px-3 py-2 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-xs text-brand-heart"
              data-testid="dev-add-error"
            >
              {{ addError }}
            </div>
            <ul v-if="addResults.length" class="mt-2 space-y-1">
              <li
                v-for="t in addResults"
                :key="t.id"
                class="flex items-center justify-between gap-3 px-3 py-2 rounded-md border border-calm-2 hover:bg-brand-harmony-sheer/40"
              >
                <div class="min-w-0">
                  <div class="text-sm font-semibold text-carbon truncate">
                    {{ t.display_name ?? t.email.split('@')[0] }}
                  </div>
                  <div class="text-[11px] text-carbon-3 truncate">{{ t.email }}</div>
                </div>
                <UiButton
                  kind="secondary"
                  size="sm"
                  :data-testid="`dev-add-${t.id}`"
                  @click="addMember(t.id)"
                >
                  + Add
                </UiButton>
              </li>
            </ul>
          </div>
        </UiCard>

        <UiCard v-if="mode === 'per-dev-fixed'" data-testid="per-dev-split-card">
          <div class="flex items-center justify-between mb-3">
            <div class="text-sm font-bold text-carbon">Per-developer budgets</div>
            <UiButton kind="ghost" size="sm" data-testid="split-evenly" @click="splitEvenly">
              Split evenly
            </UiButton>
          </div>
          <div
            v-if="splitSaved"
            class="mb-3 px-3 py-2 rounded-md bg-rag-green/10 border border-rag-green/30 text-xs text-[#166534]"
            data-testid="split-saved"
          >
            ✓ Split saved
          </div>
          <div
            v-if="splitError"
            class="mb-3 px-3 py-2 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-xs text-brand-heart"
            data-testid="split-error"
          >
            {{ splitError }}
          </div>
          <UiWarning v-if="shownCapsWarning" class="mb-3" data-testid="caps-warning">{{ shownCapsWarning }}</UiWarning>
          <div v-if="data.devs.length === 0" class="text-xs text-carbon-3 italic">
            No developers assigned yet. Add some above to set per-developer caps.
          </div>
          <div v-else class="space-y-2">
            <div
              v-for="d in data.devs"
              :key="d.teammate_id"
              class="grid grid-cols-[1fr_140px] items-center gap-3"
            >
              <span class="text-sm text-carbon">{{ d.display_name ?? d.email }}</span>
              <input
                v-model="capInputs[d.teammate_id]"
                type="number"
                step="0.01"
                min="0"
                inputmode="decimal"
                class="w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono text-right focus:border-brand-harmony"
                :data-testid="`cap-${d.teammate_id}`"
              >
            </div>
          </div>
          <div class="mt-4 flex justify-end">
            <UiButton
              kind="primary"
              size="sm"
              :disabled="splitting"
              data-testid="save-split"
              @click="saveSplit"
            >
              {{ splitting ? 'Saving…' : 'Save split' }}
            </UiButton>
          </div>
        </UiCard>

        <UiCard v-else data-testid="shared-pool-split-card">
          <div class="text-sm font-bold text-carbon mb-2">Shared pool</div>
          <p class="text-xs text-carbon-2 leading-relaxed mb-3">
            All assigned developers draw from the single project budget above.
            Save to confirm shared-pool mode (use this to switch back from
            per-developer caps).
          </p>
          <div
            v-if="splitSaved"
            class="mb-3 px-3 py-2 rounded-md bg-rag-green/10 border border-rag-green/30 text-xs text-[#166534]"
            data-testid="split-saved"
          >
            ✓ Split saved
          </div>
          <div
            v-if="splitError"
            class="mb-3 px-3 py-2 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-xs text-brand-heart"
            data-testid="split-error"
          >
            {{ splitError }}
          </div>
          <div class="flex justify-end">
            <UiButton
              kind="primary"
              size="sm"
              :disabled="splitting"
              data-testid="save-split"
              @click="saveSplit"
            >
              {{ splitting ? 'Saving…' : 'Save split' }}
            </UiButton>
          </div>
        </UiCard>

        <UiCard>
          <TopupLog
            :topups="data.topups"
            :initially-expanded="route.query.focus === 'topup'"
            :submitting="topupSubmitting"
            :submit-error="topupError"
            :warn-above-usd="data.topup_warn_usd"
            :server-warning="topupServerWarning"
            @edit="topupServerWarning = null"
            @add="addTopup"
          />
        </UiCard>
      </div>

      <div class="space-y-5 lg:sticky lg:top-6 self-start">
        <UiCard v-if="consumptionState === 'failed'" data-testid="consumption-failed" role="alert">
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
            Consumption to date
          </div>
          <div class="text-sm font-bold text-carbon mt-2">This project's spend didn't load.</div>
          <p class="text-xs text-carbon-2 mt-1">
            We couldn't get an answer from the server, so we can't say how much of this budget is used.
          </p>
          <UiButton class="mt-3" kind="secondary" size="sm" data-testid="consumption-retry" @click="loadConsumption()">
            Try again
          </UiButton>
        </UiCard>
        <UiCard v-else-if="consumptionState === 'refused'" data-testid="consumption-refused" role="alert">
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
            Consumption to date
          </div>
          <div class="text-sm font-bold text-carbon mt-2">The server refused to show this project's spend.</div>
          <p class="text-xs text-carbon-2 mt-1">
            Reason given: {{ consumptionRefusedDetail }}. So we can't say how much of this budget is used.
          </p>
        </UiCard>
        <UiCard v-else-if="consumptionState === 'loading'" data-testid="consumption-loading">
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
            Consumption to date
          </div>
          <p class="text-sm text-carbon-2 mt-2" role="status">Loading this project's spend…</p>
        </UiCard>
        <ConsumptionCard
          v-else
          :used-usd="consumptionUsedUsd"
          :total-usd="consumptionTotalUsd"
          :reconciled-usd="consumptionReconciledUsd"
          :lower-bound="consumption?.lower_bound === true"
        />

        <UiCard data-testid="project-metadata">
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-3">
            Project metadata
          </div>
          <dl class="text-xs space-y-2">
            <div class="flex justify-between">
              <dt class="text-carbon-3">Project code</dt>
              <dd class="text-carbon font-mono">{{ data.focused.project_code ?? '—' }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-carbon-3">Region</dt>
              <dd class="text-carbon" data-testid="alloc-region">{{ regionWords(data.focused) }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-carbon-3">Business Unit</dt>
              <dd class="text-carbon">{{ data.focused.cou_display_name ?? '—' }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-carbon-3">Status</dt>
              <dd class="text-carbon" data-testid="alloc-project-status">{{ projectState(data.focused).status }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-carbon-3">Assigned devs</dt>
              <dd class="text-carbon">{{ data.devs.length }}</dd>
            </div>
          </dl>
        </UiCard>

        <UiCard data-testid="audit-trail-card">
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-3">
            Recent changes
          </div>
          <div v-if="data.audit.length === 0" class="text-xs text-carbon-3 italic">
            No audit-trail entries yet.
          </div>
          <ul v-else class="space-y-3 text-xs">
            <li v-for="e in data.audit" :key="e.id" class="grid grid-cols-[130px_1fr] gap-3">
              <span class="text-carbon-3" data-testid="audit-when">
                {{ fmtInstant(e.ts_recorded, viewerZone) }}
              </span>
              <div>
                <div class="text-carbon font-semibold">{{ humaniseEventType(e.event_type) }}</div>
                <div class="text-carbon-3 mt-0.5">{{ e.actor_display_name ?? 'system' }}</div>
              </div>
            </li>
          </ul>
        </UiCard>
      </div>
    </div>
  </div>
  <div v-else-if="pending" class="max-w-[1440px] mx-auto px-10 py-16 text-center text-carbon-3 text-sm" role="status">
    Loading budget…
  </div>
  <div v-else-if="loadState === 'forbidden' || loadState === 'refused'" class="max-w-[1440px] mx-auto px-10 py-16 text-center" data-testid="alloc-refused" role="alert">
    <div class="text-lg font-bold text-carbon">
      {{ loadState === 'forbidden' ? "You don't have access to this budget." : 'The server refused to open this budget.' }}
    </div>
    <p class="text-sm text-carbon-2 mt-2">
      <template v-if="loadState === 'forbidden'">
        The budget may exist, but your access does not reach it. Ask the project's manager or an admin.
      </template>
      <template v-else>Reason given: {{ refusedDetail }}.</template>
    </p>
    <NuxtLink to="/allocations" class="inline-block mt-4 text-sm font-bold text-brand-harmony hover:underline">
      ← Back to project budgets
    </NuxtLink>
  </div>
  <div v-else-if="loadState === 'failed'" class="max-w-[1440px] mx-auto px-10 py-16 text-center" data-testid="alloc-failed" role="alert">
    <div class="text-lg font-bold text-carbon">This budget didn't load.</div>
    <p class="text-sm text-carbon-2 mt-2">
      We couldn't get an answer from the server, so we can't show what this budget holds right now. A
      change you just saved may already have been applied: reload before making it again.
    </p>
    <UiButton class="mt-4" kind="secondary" size="sm" data-testid="alloc-retry" @click="refresh()">
      Try again
    </UiButton>
  </div>
  <div v-else class="max-w-[1440px] mx-auto px-10 py-16 text-center" data-testid="alloc-not-found">
    <div class="text-lg font-bold text-carbon">Budget not found.</div>
    <p class="text-sm text-carbon-2 mt-2">
      It may have been removed or you don't have permission to view it.
    </p>
    <NuxtLink to="/allocations" class="inline-block mt-4 text-sm font-bold text-brand-harmony hover:underline">
      ← Back to project budgets
    </NuxtLink>
  </div>
</template>
