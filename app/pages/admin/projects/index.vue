<script setup lang="ts">

import AdminResultToast from '../../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../../composables/useResultToast'
import { computed, ref } from 'vue'
import { ADMIN_LIST_SEARCH_MAX } from '#shared/schemas/admin-list-search'
import { consola } from 'consola'
import EntityTable from '../../../components/admin/EntityTable.vue'
import AdminPageSkeleton from '../../../components/admin/AdminPageSkeleton.vue'
import ProjectMembersModal from '../../../components/admin/ProjectMembersModal.vue'
import ProjectEditDialog, { type ProjectEditTarget } from '../../../components/admin/ProjectEditDialog.vue'
import AdminRowMenu, { type RowMenuItem } from '../../../components/admin/AdminRowMenu.vue'
import { regionName } from '#shared/admin/names'
import SetBudgetDialog, { type SetBudgetTarget } from '../../../components/admin/SetBudgetDialog.vue'
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface ProjectRow extends Record<string, unknown> {
  id: string
  code: string
  display_name: string
  client_facing_name?: string | null
  wbs_code?: string | null
  type: string
  cou_display_name: string | null
  region_id: string
  region_name: string
  cost_owning_unit_id: string | null
  is_onboarded: boolean
  repo_count: number
  is_authorised: boolean
  end_date: string | null
  ended: boolean
  deletable: boolean
  has_spend: boolean
  member_count: number
  has_budget: boolean
  allocation_id: string | null
}

interface OrgUnit {
  id: string
  display_name: string
  is_cost_owning_unit: boolean
}

const { session } = useSession()

const regionId = computed(() => session.value?.regionId ?? '')

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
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
const viewRegionId = ref(typeof useRoute().query.region === 'string' ? String(useRoute().query.region) : '')
watch(regionId, (r) => { if (!viewRegionId.value && r) viewRegionId.value = r }, { immediate: true })

const effectiveRegion = computed(() =>
  isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value,
)

const query = ref('')
// why(invariant): the Overview's go-live checklist links here as ?status=active&budget=none (and &region=all for an Admin of all regions), so the list opens on the projects it counts.
const entryQuery = useRoute().query
const statusFilter = ref<'' | 'active' | 'ended'>(entryQuery.status === 'active' || entryQuery.status === 'ended' ? entryQuery.status : '')
const noBudgetOnly = ref(entryQuery.budget === 'none')
const offset = ref(0)
const LIMIT = 50
watch([query, statusFilter, noBudgetOnly, effectiveRegion], () => {
  offset.value = 0
})
const filtering = computed(() => query.value.trim() !== '' || statusFilter.value !== '' || noBudgetOnly.value)

const projectsUrl = computed(() => {
  if (!effectiveRegion.value) return ''
  const parts = [`region=${effectiveRegion.value}`, `limit=${LIMIT}`, `offset=${offset.value}`]
  const q = query.value.trim()
  if (q) parts.push(`q=${encodeURIComponent(q)}`)
  if (statusFilter.value) parts.push(`status=${statusFilter.value}`)
  if (noBudgetOnly.value) parts.push('budget=none')
  return `/api/v1/admin/projects?${parts.join('&')}`
})

function nextPage() {
  if (offset.value + LIMIT < (data.value?.total ?? 0)) offset.value += LIMIT
}
function prevPage() {
  offset.value = Math.max(0, offset.value - LIMIT)
}

const { data, error, refresh } = useLazyFetch<{ projects: ProjectRow[]; total: number; offset: number } | null>(
  () => projectsUrl.value,
  {
    key: 'admin-projects-list',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [projectsUrl],
  },
)
const skeleton = computed(() => !error.value && data.value == null)

watch(
  () => data.value?.total,
  (total) => {
    if (total == null || offset.value === 0 || offset.value < total) return
    offset.value = total === 0 ? 0 : Math.floor((total - 1) / LIMIT) * LIMIT
  },
)

// why(invariant): with every region listed, the edit dialog offers the Business Units of the edited project's own region.
const editRegionId = ref('')
const unitsRegion = computed(() =>
  effectiveRegion.value === 'all' ? editRegionId.value : effectiveRegion.value,
)
const {
  data: orgUnitsData,
  error: orgUnitsError,
  refresh: refreshOrgUnits,
} = useLazyFetch<{ nodes: OrgUnit[] } | null>(
  () => (unitsRegion.value ? `/api/v1/admin/org-units?region=${unitsRegion.value}` : ''),
  {
    key: 'admin-projects-org-units',
    server: false,
    default: () => null,
    immediate: !!unitsRegion.value,
    watch: [unitsRegion],
  },
)

// why(invariant): a region's Business Units are never offered for a project in another region, even while that region's list loads.
watch(unitsRegion, () => {
  orgUnitsData.value = null
})
const couOptions = computed<{ id: string; display_name: string }[]>(() => {
  const nodes = orgUnitsData.value?.nodes ?? []
  const owning = nodes.filter((n) => n.is_cost_owning_unit)
  return (owning.length > 0 ? owning : nodes).map((n) => ({ id: n.id, display_name: n.display_name }))
})

const { toast, flashToast, dismissToast } = useResultToast()

const allColumns = [
  { key: 'display_name', label: 'Project' },
  { key: 'wbs_code', label: 'WBS' },
  { key: 'region_name', label: 'Region' },
  { key: 'cou_display_name', label: 'Business Unit' },
  {
    key: 'type',
    label: 'Type',
    render: (r: Record<string, unknown>) => {
      const words = String(r.type ?? '').replace(/[_-]+/g, ' ').trim()
      return words.charAt(0).toUpperCase() + words.slice(1)
    },
  },
  {
    key: 'is_onboarded',
    label: 'Onboarded',
    render: (r: Record<string, unknown>) => (r.is_onboarded ? 'Yes' : 'Catalogue'),
  },
  { key: 'repo_count', label: 'Repos' },
]
const columns = computed(() => {
  const rows = data.value?.projects ?? []
  const filled = (key: string) => rows.some((r) => {
    const v = r[key]
    if (key === 'repo_count') return Number(v) > 0
    return v !== null && v !== undefined && String(v).trim() !== ''
  })
  return allColumns.filter((c) =>
    c.key === 'region_name'
      ? effectiveRegion.value === 'all'
      : !['wbs_code', 'cou_display_name', 'repo_count'].includes(c.key) || filled(c.key),
  )
})

function menuItems(row: ProjectRow): RowMenuItem[] {
  const busy = mutating.value.has(row.id)
  const items: RowMenuItem[] = [
    { key: 'edit', label: 'Edit', testid: `project-edit-${row.id}`, onSelect: () => openEdit(row) },
    row.allocation_id
      ? { key: 'budget', label: 'Budget', to: `/allocations/${row.allocation_id}?focus=topup`, title: "Edit this project's budget and add a top-up", testid: `project-budget-${row.id}` }
      : {
          key: 'budget',
          label: 'Set budget',
          title: 'No budget yet. Set the baseline budget.',
          testid: `project-budget-${row.id}`,
          onSelect: () => { budgetProject.value = { id: row.id, code: row.code, display_name: row.display_name } },
        },
    {
      key: 'members',
      label: 'Members',
      testid: `project-members-${row.id}`,
      onSelect: () => { membersProject.value = { id: row.id, code: row.code, display_name: row.display_name } },
    },
    row.ended
      ? { key: 'reopen', label: 'Re-open', disabled: busy, testid: `project-reopen-${row.id}`, onSelect: () => reopen(row) }
      : { key: 'end', label: 'End', disabled: busy, testid: `project-end-${row.id}`, onSelect: () => endNow(row) },
  ]
  if (row.deletable) {
    items.push({
      key: 'delete',
      label: 'Delete',
      danger: true,
      disabled: busy,
      title: 'Permanently delete. Its budget and members are removed too (no spend).',
      testid: `project-delete-${row.id}`,
      onSelect: () => remove(row),
    })
  }
  return items
}

function asProjectRow(row: Record<string, unknown>): ProjectRow {
  return row as unknown as ProjectRow
}

const editTarget = ref<ProjectEditTarget | null>(null)
function openEdit(row: ProjectRow) {
  editRegionId.value = row.region_id
  editTarget.value = {
    id: row.id,
    code: row.code,
    display_name: row.display_name,
    client_facing_name: row.client_facing_name ?? null,
    wbs_code: row.wbs_code ?? null,
    type: row.type,
    cost_owning_unit_id: row.cost_owning_unit_id,
    is_authorised: row.is_authorised,
  }
}
async function onEdited() {
  editTarget.value = null
  flashToast('ok', 'Project updated.')
  await refresh()
}

const budgetProject = ref<SetBudgetTarget | null>(null)
async function onBudgetSet() {
  budgetProject.value = null
  flashToast('ok', 'Baseline budget created.')
  await refresh()
}

const membersProject = ref<{ id: string; code: string; display_name: string } | null>(null)

const mutating = ref<Set<string>>(new Set())
function markBusy(id: string, busy: boolean) {
  const next = new Set(mutating.value)
  if (busy) next.add(id)
  else next.delete(id)
  mutating.value = next
}
async function endNow(row: ProjectRow) {
  if (
    !confirm(
      `End ${row.display_name} (${row.code}) now? It stops accepting new spend; in-flight work past the grace window spills to unallocated until re-tagged.`,
    )
  )
    return
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/projects/${row.id}`, {
      method: 'PATCH',
      body: { end_date: new Date().toISOString() },
    })
    flashToast('ok', `Ended ${row.code}.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'End refused.'))
    consola.warn('project end failed', err)
  } finally {
    markBusy(row.id, false)
  }
}
async function reopen(row: ProjectRow) {
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/projects/${row.id}`, { method: 'PATCH', body: { end_date: null } })
    flashToast('ok', `Re-opened ${row.code}.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Re-open refused.'))
    consola.warn('project reopen failed', err)
  } finally {
    markBusy(row.id, false)
  }
}
async function remove(row: ProjectRow) {
  const extras: string[] = []
  if (row.has_budget) extras.push('its budget')
  if (row.member_count > 0) extras.push(`${row.member_count} member${row.member_count === 1 ? '' : 's'}`)
  const tail = extras.length ? ` This also removes ${extras.join(' and ')}.` : ''
  if (!confirm(`Permanently DELETE ${row.display_name} (${row.code})?${tail} This cannot be undone.`)) return
  markBusy(row.id, true)
  try {
    await $fetch(`/api/v1/admin/projects/${row.id}`, { method: 'DELETE' })
    flashToast('ok', `Deleted ${row.code}.`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Delete refused.'))
    consola.warn('project delete failed', err)
  } finally {
    markBusy(row.id, false)
  }
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-projects" data-admin-page="/admin/projects">
    <UiPageHead
      eyebrow="Organisation"
      title="Projects"
      sub="Projects in this region. Create projects, edit budgets and owners, manage members."
    >
      <template #actions>
        <NuxtLink
          to="/allocations"
          class="text-sm font-bold text-brand-harmony hover:underline whitespace-nowrap self-center"
          data-testid="admin-projects-budgets-link"
        >
          Project budgets →
        </NuxtLink>
        <div v-if="isOrgWide">
          <select
            v-model="viewRegionId"
            :disabled="!regionsData"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="admin-projects-region-view"
            :title="regionsError ? 'The region list could not be loaded.' : 'Browse projects in another region'"
          >
            <option value="all" data-testid="admin-projects-region-all">All regions</option>
            <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ regionName(r) }}</option>
          </select>
          <UiAuxFetchError
            :error="regionsError"
            label="regions"
            testid="admin-projects-regions-error"
            @retry="refreshRegions"
          />
        </div>
      </template>
    </UiPageHead>

    <AdminResultToast :toast="toast" testid="admin-projects-toast" @dismiss="dismissToast" />

    <AlertsAlertList menu="admin-projects" hide-when-empty />

    <UiFetchErrorBanner v-if="error" :error="error" label="projects" @retry="refresh" />
    <AdminPageSkeleton v-else-if="skeleton" :rows="6" />
    <EntityTable
      v-else
      entity-label="Projects"
      :rows="data?.projects ?? []"
      :columns="columns"
      :total="data?.total"
      :server-offset="data?.offset ?? offset"
      add-to="/projects/new"
      :empty-headline="filtering ? 'No matching projects' : undefined"
      :empty-sub="filtering ? 'No projects in this region match the search and filters.' : undefined"
    >
      <template #toolbar>
        <form class="flex items-center gap-2 flex-1 min-w-[200px]" role="search" @submit.prevent="refresh()">
          <input
            v-model="query"
            type="search"
            :maxlength="ADMIN_LIST_SEARCH_MAX"
            placeholder="Search by code or name…"
            aria-label="Search projects by code or name"
            class="flex-1 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="admin-projects-search"
          >
        </form>
        <select
          v-model="statusFilter"
          aria-label="Show projects by status"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-projects-status-filter"
        >
          <option value="">Active and ended</option>
          <option value="active">Active</option>
          <option value="ended">Ended</option>
        </select>
        <label class="inline-flex items-center gap-2 text-sm text-carbon-2">
          <input
            v-model="noBudgetOnly"
            type="checkbox"
            class="w-4 h-4 accent-brand-harmony"
            data-testid="admin-projects-no-budget-filter"
          >
          No budget
        </label>
      </template>
      <template #cell-display_name="{ row }">
        <div class="font-medium text-carbon" :data-testid="`project-name-${asProjectRow(row).id}`">
          {{ asProjectRow(row).display_name }}
          <UiBadge
            v-if="asProjectRow(row).ended"
            kind="neutral"
            class="ml-1"
            :data-testid="`project-ended-${asProjectRow(row).id}`"
            title="This project has ended. New spend spills to unallocated."
          >
            Ended
          </UiBadge>
        </div>
        <div class="text-[11px] text-carbon-3 font-mono">{{ asProjectRow(row).code }}</div>
      </template>
      <template #rowActions="{ row }">
        <AdminRowMenu
          :items="menuItems(asProjectRow(row))"
          :label="`Actions for ${asProjectRow(row).display_name}`"
          :disabled="mutating.has(asProjectRow(row).id)"
          :testid="`project-actions-${asProjectRow(row).id}`"
        />
      </template>
    </EntityTable>

    <div v-if="!error && !skeleton && ((data?.total ?? 0) > LIMIT || offset > 0)" class="mt-4 flex items-center justify-end gap-3" data-testid="admin-projects-pager">
      <UiButton kind="ghost" size="sm" :disabled="offset === 0" data-testid="admin-projects-prev" @click="prevPage">← Previous</UiButton>
      <UiButton kind="ghost" size="sm" :disabled="offset + LIMIT >= (data?.total ?? 0)" data-testid="admin-projects-next" @click="nextPage">Next →</UiButton>
    </div>

    <ProjectEditDialog
      :project="editTarget"
      :cou-options="couOptions"
      :cou-options-error="orgUnitsError"
      @close="editTarget = null"
      @saved="onEdited"
      @retry-cou-options="refreshOrgUnits"
    />

    <ProjectMembersModal
      :project="membersProject"
      @close="membersProject = null"
      @changed="refresh()"
    />

    <SetBudgetDialog
      :project="budgetProject"
      @close="budgetProject = null"
      @saved="onBudgetSet"
    />
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/projects">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
