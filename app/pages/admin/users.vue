<script setup lang="ts">

import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { computed, nextTick, ref } from 'vue'
import { consola } from 'consola'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import AddTeammateDialog from '../../components/admin/AddTeammateDialog.vue'
import BulkPlaceDialog from '../../components/admin/BulkPlaceDialog.vue'
import BulkRegionDialog from '../../components/admin/BulkRegionDialog.vue'
import TeammateEditPanel, { type PanelChanges } from '../../components/admin/TeammateEditPanel.vue'
import { focusIfLost } from '../../utils/focus-fallback'
import { SELECTABLE_ROLES, roleLabel, roleWithArticle, type Role } from '#shared/auth/roles'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { HOLDING_UNIT_TYPE } from '#shared/placement/holding-nodes'
import { BULK_PLACE_MAX } from '#shared/people/bulk-move'
import { PEOPLE_KIND_OPTIONS, peopleKindLabel, type PeopleKindFilter } from '#shared/people/people-kind'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface UserRow extends Record<string, unknown> {
  id: string
  email: string
  displayName: string | null
  role: Role
  regionId: string
  regionName: string
  orgUnitPath: string
  orgUnitName: string
  orgUnitId: string
  isActive: boolean
  usesTokenscope: boolean
  joinedAt: string
  lastSyncAt: string | null
  lastUsedAt: string | null
}

interface UsersResp {
  users: UserRow[]
  total: number
  adminCount: number
  limit: number
  offset: number
}

const { session } = useSession()

const regionId = computed(() => session.value?.regionId ?? '')
const callerTeammateId = computed(() => session.value?.teammateId ?? '')

const isOrgWide = computed(() => {
  const r = session.value?.role
  return r === 'platform-admin'
})
const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{ regions: { id: string; code: string; display_name: string }[] } | null>(
  '/api/v1/admin/regions',
  { server: false, default: () => null },
)
const route = useRoute()
const fromQuery = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
const viewRegionId = ref(fromQuery('region'))
watch(regionId, (r) => { if (!viewRegionId.value && r) viewRegionId.value = r }, { immediate: true })

const query = ref(fromQuery('q'))
const roleFilter = ref<Role | ''>('')
const kindFilter = ref<PeopleKindFilter>('all')
const offset = ref(0)
const LIMIT = 25

watch([query, roleFilter, kindFilter, viewRegionId], () => {
  offset.value = 0
})

const usersUrl = computed(() => {
  const rid = isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value
  if (!rid) return ''
  const parts = [`region=${rid}`, `limit=${LIMIT}`, `offset=${offset.value}`]
  if (query.value) parts.push(`q=${encodeURIComponent(query.value)}`)
  if (roleFilter.value) parts.push(`role=${roleFilter.value}`)
  if (kindFilter.value !== 'all') parts.push(`uses=${kindFilter.value}`)
  return `/api/v1/admin/users?${parts.join('&')}`
})

const { data, error, refresh } = useLazyFetch<UsersResp | null>(
  () => usersUrl.value,
  {
    key: 'admin-users-list',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [usersUrl],
  },
)
const skeleton = computed(() => !error.value && data.value == null)

interface OrgUnitNode {
  id: string
  code?: string
  depth?: string | number
  unit_type?: string
  is_cost_owning_unit?: boolean
  display_name: string
  is_active?: boolean
}
const scopeRegion = computed(() =>
  isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value,
)
const {
  data: orgUnitsData,
  error: orgUnitsError,
  refresh: refreshOrgUnits,
} = useLazyFetch<{ nodes: OrgUnitNode[] } | null>(
  () => (scopeRegion.value ? `/api/v1/admin/org-units?region=${scopeRegion.value}` : ''),
  {
    key: 'admin-users-org-units',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [scopeRegion],
  },
)

const orgUnitOptions = computed<{ id: string; display_name: string }[]>(() =>
  (orgUnitsData.value?.nodes ?? [])
    .filter((n) => n.is_active !== false)
    .map((n) => ({ id: n.id, display_name: n.display_name })),
)

const bulkTargets = computed(() =>
  (orgUnitsData.value?.nodes ?? [])
    .filter((n) => n.is_active !== false && n.is_cost_owning_unit && n.unit_type !== HOLDING_UNIT_TYPE)
    .map((n) => ({
      id: n.id,
      code: n.code ?? '',
      display_name: n.display_name,
      depth: Number(n.depth ?? 1) || 1,
    })),
)

const rows = ref<UserRow[]>([])
watch(
  () => data.value?.users,
  (next) => { rows.value = next ? [...next] : [] },
  { immediate: true },
)

const { toast, flashToast, dismissToast } = useResultToast()

function who(row: UserRow): string {
  return row.displayName?.trim() || row.email
}

const labelCache = new Map<string, string>()
watch(
  rows,
  (list) => { for (const r of list) labelCache.set(r.id, who(r)) },
  { immediate: true },
)
function labelFor(id: string): string {
  return labelCache.get(id) ?? id
}

async function recoverFocus() {
  await nextTick()
  focusIfLost('[data-testid="admin-users-search"]')
}

const selected = ref<string[]>([])
const atSelectionMax = computed(() => selected.value.length >= BULK_PLACE_MAX)
watch(viewRegionId, () => { selected.value = [] })

function toggleSelected(row: UserRow) {
  if (selected.value.includes(row.id)) {
    selected.value = selected.value.filter((id) => id !== row.id)
    return
  }
  if (atSelectionMax.value) {
    flashToast('err', `You can select up to ${BULK_PLACE_MAX} teammates at a time.`)
    return
  }
  labelCache.set(row.id, who(row))
  selected.value = [...selected.value, row.id]
}

function clearSelection() {
  selected.value = []
}

function namesOf(ids: string[]): string {
  const names = ids.slice(0, 5).map(labelFor)
  return ids.length > 5 ? `${names.join(', ')} and ${ids.length - 5} more` : names.join(', ')
}

const bulkPlaceOpen = ref(false)
const bulkRegionOpen = ref(false)
const canBulkRegion = computed(() => isOrgWide.value && !regionsError.value && !!regionsData.value)

async function onBulkPlaced(summary: { placed: number; noop: number; unitName: string; placedIds: string[] }) {
  bulkPlaceOpen.value = false
  const already = summary.noop ? ` ${summary.noop} already there.` : ''
  const names = summary.placedIds.length ? `: ${namesOf(summary.placedIds)}` : ''
  flashToast('ok', `Moved ${summary.placed} ${summary.placed === 1 ? 'teammate' : 'teammates'} to ${summary.unitName}${names}.${already}`)
  clearSelection()
  await refresh().catch((err) => consola.warn('refresh after bulk move failed', err))
}

async function onBulkPlacePartial(summary: {
  placed: number
  noop: number
  failed: number
  unitName: string
  failedIds: string[]
  placedIds: string[]
}) {
  selected.value = summary.failedIds
  const names = summary.placedIds.length ? `: ${namesOf(summary.placedIds)}` : ''
  flashToast('err', `Moved ${summary.placed} to ${summary.unitName}${names}. ${summary.failed} could not move: ${namesOf(summary.failedIds)}.`)
  await refresh().catch((err) => consola.warn('refresh after bulk move failed', err))
}

async function onBulkRegionMoved(summary: { moved: number; noop: number; regionName: string; movedIds: string[] }) {
  bulkRegionOpen.value = false
  const already = summary.noop ? ` ${summary.noop} already there.` : ''
  const names = summary.movedIds.length ? `: ${namesOf(summary.movedIds)}` : ''
  flashToast('ok', `Moved ${summary.moved} ${summary.moved === 1 ? 'teammate' : 'teammates'} to ${summary.regionName}${names}.${already}`)
  clearSelection()
  await refresh().catch((err) => consola.warn('refresh after bulk region move failed', err))
}

async function onBulkRegionPartial(summary: {
  moved: number
  failed: number
  regionName: string
  movedIds: string[]
  failedIds: string[]
}) {
  selected.value = summary.failedIds
  const names = summary.movedIds.length ? `: ${namesOf(summary.movedIds)}` : ''
  flashToast('err', `Moved ${summary.moved} to ${summary.regionName}${names}. ${summary.failed} could not move: ${namesOf(summary.failedIds)}.`)
  await refresh().catch((err) => consola.warn('refresh after bulk region move failed', err))
}

const panelRow = ref<UserRow | null>(null)
const panelSaving = ref(false)
const panelError = ref<string | null>(null)

function openPanel(row: UserRow) {
  panelError.value = null
  panelRow.value = row
}

async function closePanel() {
  panelRow.value = null
  panelError.value = null
  await recoverFocus()
}

type Stale = { kind: 'missing' } | { kind: 'changed'; live: UserRow; message: string } | null
function staleSinceOpened(opened: UserRow, changes: PanelChanges): Stale {
  const live = rows.value.find((r) => r.id === opened.id)
  if (!live) return { kind: 'missing' }
  if (changes.role !== undefined && live.role !== opened.role) {
    return { kind: 'changed', live, message: `${who(live)} is ${roleWithArticle(live.role)} now, changed while that was open. Nothing was applied; check again.` }
  }
  if (changes.regionId !== undefined && live.regionId !== opened.regionId) {
    return { kind: 'changed', live, message: `${who(live)} was moved to another region while that was open. Nothing was applied; check again.` }
  }
  if (changes.orgUnitId !== undefined && live.orgUnitId !== opened.orgUnitId) {
    return { kind: 'changed', live, message: `${who(live)} was moved to ${live.orgUnitName} by someone else while that was open. Nothing was applied; check again.` }
  }
  return null
}

async function savePanel(changes: PanelChanges) {
  const opened = panelRow.value
  if (!opened || panelSaving.value) return
  panelError.value = null
  const stale = staleSinceOpened(opened, changes)
  if (stale) {
    if (stale.kind === 'missing') {
      panelError.value = `${who(opened)} is no longer in this list. Nothing was applied; check again.`
    } else {
      panelError.value = stale.message
      panelRow.value = stale.live
    }
    return
  }

  panelSaving.value = true
  const done: string[] = []
  try {
    // why(invariant): the Business Unit belongs to the region they are in now, so it is applied before a region move; the region move comes last because it lands them unplaced.
    if (changes.orgUnitId !== undefined) {
      await $fetch(`/api/v1/admin/users/${opened.id}/org-unit`, { method: 'PATCH', body: { org_unit_id: changes.orgUnitId } })
      const unit = orgUnitOptions.value.find((u) => u.id === changes.orgUnitId)
      done.push(`${who(opened)} moved to ${unit?.display_name ?? `the new ${BU_LABEL}`}.`)
    }
    if (changes.role !== undefined) {
      await $fetch(`/api/v1/admin/users/${opened.id}`, { method: 'PATCH', body: { role: changes.role } })
      done.push(`${who(opened)} is now ${roleWithArticle(changes.role)}.`)
    }
    if (changes.regionId !== undefined) {
      await $fetch(`/api/v1/admin/users/${opened.id}/region`, { method: 'PATCH', body: { region_id: changes.regionId } })
      const name = regionsData.value?.regions.find((r) => r.id === changes.regionId)?.display_name ?? 'the new region'
      done.push(`${who(opened)} moved to ${name}.`)
    }
  } catch (err) {
    consola.warn('teammate save failed', err)
    const applied = done.length ? `Applied: ${done.join(' ')} ` : ''
    panelError.value = `${applied}${apiErrorDetail(err, `The change for ${who(opened)} was refused.`)}`
    panelSaving.value = false
    await refresh().catch((e) => consola.warn('refresh after teammate save failed', e))
    await nextTick()
    const live = rows.value.find((r) => r.id === opened.id)
    if (live) panelRow.value = live
    return
  }
  panelSaving.value = false
  flashToast('ok', done.join(' '))
  panelRow.value = null
  await refresh().catch((err) => consola.warn('refresh after teammate save failed', err))
  await recoverFocus()
}

const addOpen = ref(false)
async function onTeammateAdded() {
  addOpen.value = false
  flashToast('ok', 'Teammate added.')
  offset.value = 0
  await refresh()
}

const revoking = ref<Set<string>>(new Set())

async function revokeSessions(row: UserRow) {
  const isSelf = row.id === callerTeammateId.value
  if (isSelf) {
    if (!confirm(
      `Sign yourself out of all devices? You will be signed out on your next request from any device using your current session.`,
    )) return
  }
  revoking.value = new Set([...revoking.value, row.id])
  try {
    await $fetch(`/api/v1/admin/users/${row.id}/revoke-sessions`, {
      method: 'POST',
      body: {},
    })
    flashToast(
      'ok',
      isSelf
        ? `Sign-out requested for yourself.`
        : `Sign-out requested: ${row.email}`,
    )
    await refresh()
  } catch (err) {
    panelError.value = apiErrorDetail(err, 'Signing out of all devices failed.')
    consola.warn('revoke sessions failed', err)
  } finally {
    const next = new Set(revoking.value)
    next.delete(row.id)
    revoking.value = next
  }
}

const columns = [
  { key: 'select', label: 'Select' },
  { key: 'teammate', label: 'Teammate', cellClass: 'font-medium' },
  { key: 'role', label: 'Role' },
  { key: 'orgUnitName', label: BU_LABEL },
  { key: 'regionName', label: 'Region' },
  { key: 'lastUsedAt', label: 'Last device activity' },
]

function lastUsed(v: string | null): string {
  return v ? fmtInstant(v, viewerZone.value) : 'None seen'
}

function asUserRow(row: Record<string, unknown>): UserRow {
  return row as unknown as UserRow
}

function nextPage() {
  if (offset.value + LIMIT < (data.value?.total ?? 0)) offset.value += LIMIT
}
function prevPage() {
  offset.value = Math.max(0, offset.value - LIMIT)
}

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})

const total = computed(() => data.value?.total ?? 0)
const regionOptions = computed(() => regionsData.value?.regions ?? null)
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-users" data-admin-page="/admin/users">
    <UiPageHead
      eyebrow="People"
      title="Teammates"
      sub="Teammates in this region. Click a teammate to change their role, region or Business Unit; tick teammates to move several at once. The audit trail records every change."
    />

    <AdminResultToast :toast="toast" testid="admin-users-toast" @dismiss="dismissToast" />

    <UiFetchErrorBanner v-if="error" :error="error" label="teammates" @retry="refresh" />
    <AdminDataTable
      v-else
      :rows="rows"
      :columns="columns"
      :total="data?.total"
      :loading="skeleton"
      empty-headline="No teammates"
      empty-sub="No teammates match the current filters in this region."
    >
      <template #toolbar>
        <form class="flex items-center gap-2 flex-1 min-w-[200px]" @submit.prevent="refresh()">
          <input
            v-model="query"
            type="search"
            placeholder="Search by name or email…"
            aria-label="Search teammates by name or email"
            class="flex-1 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="admin-users-search"
            @search="refresh()"
          >
        </form>
        <select
          v-model="roleFilter"
          aria-label="Show teammates with this role"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-users-role-filter"
        >
          <option value="">All roles</option>
          <option v-for="r in SELECTABLE_ROLES" :key="r" :value="r">{{ roleLabel(r) }}</option>
        </select>
        <select
          v-model="kindFilter"
          aria-label="Show people who use TokenScope, or people who have not signed in"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-users-kind-filter"
        >
          <option v-for="opt in PEOPLE_KIND_OPTIONS" :key="opt.key" :value="opt.key">{{ opt.label }}</option>
        </select>
        <div v-if="isOrgWide">
          <select
            v-model="viewRegionId"
            aria-label="Region to browse"
            :disabled="!regionsData"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="admin-users-region-view"
            :title="regionsError ? 'The region list could not be loaded.' : 'Browse users in another region'"
          >
            <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
          </select>
          <UiAuxFetchError
            :error="regionsError"
            label="regions"
            testid="admin-users-regions-error"
            @retry="refreshRegions"
          />
        </div>
        <UiAuxFetchError
          :error="orgUnitsError"
          :label="`${BU_LABEL}s`"
          testid="admin-users-org-units-error"
          @retry="refreshOrgUnits"
        />
        <span
          v-if="data"
          class="text-sm text-carbon-2 whitespace-nowrap"
          data-testid="admin-users-count"
          role="status"
        >{{ total }} {{ total === 1 ? 'teammate' : 'teammates' }}</span>
        <UiButton
          kind="primary"
          size="sm"
          data-testid="user-add-open"
          title="Provision a teammate from the directory into this region"
          @click="addOpen = true"
        >
          + Add teammate
        </UiButton>
      </template>
      <template #row="{ row }">
        <tr
          :data-testid="`admin-users-row-${asUserRow(row).id}`"
          class="hover:bg-brand-harmony-sheer/30 cursor-pointer"
          @click="openPanel(asUserRow(row))"
        >
          <td class="px-5 py-3 text-sm w-10" @click.stop>
            <input
              type="checkbox"
              :checked="selected.includes(asUserRow(row).id)"
              :disabled="!selected.includes(asUserRow(row).id) && atSelectionMax"
              :aria-label="`Select ${who(asUserRow(row))}`"
              :title="!selected.includes(asUserRow(row).id) && atSelectionMax ? `Up to ${BULK_PLACE_MAX} at a time` : ''"
              :data-testid="`admin-users-select-${asUserRow(row).id}`"
              @change="toggleSelected(asUserRow(row))"
            >
          </td>
          <td class="px-5 py-3 text-sm max-w-[260px]" :data-testid="`admin-users-teammate-${asUserRow(row).id}`">
            <button
              type="button"
              class="block w-full text-left"
              :data-testid="`admin-users-open-${asUserRow(row).id}`"
              :aria-label="`Edit ${who(asUserRow(row))}`"
              @click.stop="openPanel(asUserRow(row))"
            >
              <template v-if="asUserRow(row).displayName?.trim()">
                <div class="font-bold text-carbon truncate" :title="asUserRow(row).displayName ?? undefined">{{ asUserRow(row).displayName }}</div>
                <div class="text-[11px] text-carbon-3 truncate" :title="asUserRow(row).email">{{ asUserRow(row).email }}</div>
              </template>
              <div v-else class="font-medium text-carbon truncate" :title="asUserRow(row).email">{{ asUserRow(row).email }}</div>
              <div
                v-if="!asUserRow(row).usesTokenscope"
                class="text-[11px] text-carbon-3 italic truncate"
                :data-testid="`admin-users-kind-${asUserRow(row).id}`"
                title="This person has never signed in to TokenScope. They get no inbox items, and their usage is not broken down until they sign in."
              >{{ peopleKindLabel(false) }}</div>
            </button>
          </td>
          <td class="px-5 py-3 text-sm" :data-testid="`admin-users-role-${asUserRow(row).id}`">{{ roleLabel(asUserRow(row).role) }}</td>
          <td class="px-5 py-3 text-sm text-carbon-2" :data-testid="`admin-users-unit-${asUserRow(row).id}`">{{ asUserRow(row).orgUnitName }}</td>
          <td class="px-5 py-3 text-sm text-carbon-2" :data-testid="`admin-users-region-${asUserRow(row).id}`">{{ asUserRow(row).regionName }}</td>
          <td
            class="px-5 py-3 text-sm text-carbon-3 whitespace-nowrap"
            :data-testid="`admin-users-lastused-${asUserRow(row).id}`"
          >{{ lastUsed(asUserRow(row).lastUsedAt) }}</td>
        </tr>
      </template>
    </AdminDataTable>
    <p class="mt-2 text-[12px] text-carbon-3 max-w-3xl" data-testid="admin-users-lastused-note">
      Last device activity is the latest session from a device, read from the daily rollup, so it can trail the newest usage.
      Someone who only appears on a provider's bill shows "None seen".
    </p>

    <div
      v-if="selected.length"
      class="mt-4 flex flex-wrap items-center gap-3 px-4 py-3 rounded-md bg-brand-harmony-sheer/40 border border-calm-2"
      data-testid="admin-users-bulk-bar"
    >
      <span class="text-sm font-semibold text-carbon" data-testid="admin-users-bulk-count" role="status">
        {{ selected.length }} selected
      </span>
      <UiButton
        kind="primary"
        size="sm"
        :disabled="!bulkTargets.length"
        :title="bulkTargets.length ? '' : `This region has no ${BU_LABEL}s to move people into.`"
        data-testid="admin-users-bulk-place-open"
        @click="bulkPlaceOpen = true"
      >
        Move to {{ BU_LABEL }}
      </UiButton>
      <UiButton
        v-if="canBulkRegion"
        kind="primary"
        size="sm"
        data-testid="admin-users-bulk-region-open"
        @click="bulkRegionOpen = true"
      >
        Move to region
      </UiButton>
      <UiButton kind="ghost" size="sm" data-testid="admin-users-bulk-clear" @click="clearSelection">Clear selection</UiButton>
      <span v-if="atSelectionMax" class="text-[11px] text-carbon-3">The most you can move at once is {{ BULK_PLACE_MAX }}.</span>
    </div>

    <div v-if="total > LIMIT" class="mt-4 flex items-center justify-end gap-3">
      <UiButton kind="ghost" size="sm" :disabled="offset === 0" @click="prevPage">← Prev</UiButton>
      <span class="text-xs text-carbon-3" data-testid="admin-users-page-range">
        {{ offset + 1 }} to {{ Math.min(offset + LIMIT, total) }} of {{ total }}
      </span>
      <UiButton kind="ghost" size="sm" :disabled="offset + LIMIT >= total" @click="nextPage">Next →</UiButton>
    </div>

    <TeammateEditPanel
      :open="!!panelRow"
      :row="panelRow"
      :is-self="panelRow?.id === callerTeammateId"
      :org-units="orgUnitOptions"
      :org-units-failed="!!orgUnitsError"
      :regions="regionOptions"
      :regions-failed="!!regionsError"
      :can-move-region="isOrgWide"
      :saving="panelSaving"
      :signing-out="!!panelRow && revoking.has(panelRow.id)"
      :error="panelError"
      @close="closePanel"
      @save="savePanel"
      @sign-out="panelRow && revokeSessions(panelRow)"
    />

    <BulkPlaceDialog
      :open="bulkPlaceOpen"
      :teammate-ids="selected"
      :targets="bulkTargets"
      :label-for="labelFor"
      @close="bulkPlaceOpen = false"
      @placed="onBulkPlaced"
      @partial="onBulkPlacePartial"
    />

    <BulkRegionDialog
      :open="bulkRegionOpen"
      :teammate-ids="selected"
      :regions="(regionOptions ?? []).filter((r) => r.id !== scopeRegion)"
      :label-for="labelFor"
      @close="bulkRegionOpen = false"
      @moved="onBulkRegionMoved"
      @partial="onBulkRegionPartial"
    />

    <AddTeammateDialog
      :open="addOpen"
      :region-id="scopeRegion"
      :org-units="orgUnitOptions"
      :org-units-error="orgUnitsError"
      :caller-role="session?.role ?? ''"
      @close="addOpen = false"
      @added="onTeammateAdded"
      @retry-org-units="refreshOrgUnits"
    />
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/users">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
