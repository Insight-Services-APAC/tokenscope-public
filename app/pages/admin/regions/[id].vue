<script setup lang="ts">

import AdminResultToast from '../../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../../composables/useResultToast'
import { fmtInstant } from '../../../composables/useFormat'
import { chargeText } from '../../../components/reporting/charge-text'
import { formatMonthWords } from '#shared/format/month-words'
import { lifecycleWarnings } from '#shared/override-warnings'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { warningFromError } from '../../../utils/warning-from-error'
import { computed, ref, watch, type ComponentPublicInstance } from 'vue'
import { consola } from 'consola'
import AdminTabs, { type AdminTab } from '../../../components/admin/AdminTabs.vue'
import type { OrgNode } from '../../../components/admin/OrgTree.vue'
import OrgUnitDialog from '../../../components/admin/OrgUnitDialog.vue'
import OrgUnitFinanceCode from '../../../components/admin/OrgUnitFinanceCode.vue'
import MoveOrgUnitDialog from '../../../components/admin/MoveOrgUnitDialog.vue'
import EntityTable from '../../../components/admin/EntityTable.vue'
import ChecklistRow from '../../../components/admin/ChecklistRow.vue'
import SetupProgressBar from '../../../components/admin/SetupProgressBar.vue'
import BulkPlaceDialog from '../../../components/admin/BulkPlaceDialog.vue'
import PlacementRuleOffer from '../../../components/admin/PlacementRuleOffer.vue'
import ReResolvePlacementDialog from '../../../components/admin/ReResolvePlacementDialog.vue'
import DefaultUnitClustersDialog from '../../../components/admin/DefaultUnitClustersDialog.vue'
import { useModalA11y } from '../../../composables/useModalA11y'
import { HOLDING_UNIT_TYPE } from '#shared/placement/holding-nodes'
import { isPlacementFilter, type PlacementFilter } from '#shared/placement/placement-filter'
import {
  PEOPLE_KIND_OPTIONS,
  isPeopleKindFilter,
  peopleKindLabel,
  type PeopleKindFilter,
} from '#shared/people/people-kind'
import { blankIfEmpty, regionName, unitName } from '#shared/admin/names'
import { regionAttributeLabel } from '#shared/placement/region-attributes'
import { useViewerZone } from '../../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()
definePageMeta({
  layout: 'admin',
  middleware: 'admin',
  key: (route) => String(route.params.id),
})

interface RegionResp {
  region: { id: string; code: string; display_name: string }
  counts: Record<string, number>
  connector: { label: string; status: 'configured' | 'none' }
  checklist: {
    items: Array<{ key: string; label: string; status: 'done' | 'in_progress' | 'todo'; sub: string }>
    progress_pct: number
    done: number
    in_progress: number
    todo: number
  }
}

const { session } = useSession()

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
const isPlatformAdmin = computed(() => session.value?.role === 'platform-admin')

const route = useRoute()
const router = useRouter()
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CODE_SHAPE = /^[a-z0-9][a-z0-9-]{0,39}$/
const routeParam = String(route.params.id)
let resolvedRegionId = routeParam
if (!UUID_SHAPE.test(routeParam)) {
  const code = routeParam.toLowerCase()
  if (!CODE_SHAPE.test(code)) {
    throw createError({ statusCode: 404, statusMessage: 'Region not found', fatal: true })
  }
  // why(rbac): the route resolves the code and checks region scope on the result; a region it will not name reads as not found.
  const { data: found } = await useFetch<{ id: string } | null>(
    `/api/v1/admin/regions/by-code/${encodeURIComponent(code)}`,
    { key: `admin-region-by-code-${code}`, default: () => null },
  )
  resolvedRegionId = found.value?.id ?? ''
}
const regionId = resolvedRegionId
if (!UUID_SHAPE.test(regionId)) {
  throw createError({ statusCode: 404, statusMessage: 'Region not found', fatal: true })
}

const activeTab = computed(() => String(route.query.tab ?? 'cost-centres'))
function setTab(key: string) {
  router.push({ query: { ...route.query, tab: key } })
}

const placement = computed<PlacementFilter>(() =>
  isPlacementFilter(route.query.placement) ? route.query.placement : 'all',
)
function setPlacement(next: PlacementFilter) {
  selectedTeammateIds.value = []
  router.push({ query: { ...route.query, tab: 'teammates', placement: next } })
}
const peopleKind = computed<PeopleKindFilter>(() =>
  isPeopleKindFilter(route.query.uses) ? route.query.uses : 'all',
)
function setPeopleKind(next: PeopleKindFilter) {
  selectedTeammateIds.value = []
  router.push({ query: { ...route.query, tab: 'teammates', uses: next } })
}
function openUnplacedWorklist() {
  setPlacement('unplaced')
}

const { data: region, error: regionError, refresh: refreshRegion } = useLazyFetch<RegionResp | null>(
  () => `/api/v1/admin/region/${encodeURIComponent(regionId)}`,
  { server: false, default: () => null, immediate: isAdmin.value },
)

const { setTail } = useAdminBreadcrumbTail()
watch(
  region,
  () => {
    const name = region.value ? regionName(region.value.region) : ''
    setTail(name ? [{ label: name }] : [])
  },
  { immediate: true },
)

const { data: tree, error: treeError, refresh: refreshTree } = useLazyFetch<
  { nodes: OrgNode[]; default_unit_warn_threshold: number } | null
>(() => `/api/v1/admin/org-units?region=${encodeURIComponent(regionId)}`, {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

// why(rbac): list only this region's rules; the unscoped mode returns org-wide rules a region admin cannot edit
interface UnitRule {
  id: string
  attribute: string
  match_mode: string
  match_value: string
  match_value_raw: string
  org_unit_id: string | null
  org_unit_display_name: string | null
  target_placeable: boolean | null
}
const { data: rulesData, error: rulesError, refresh: refreshRules } = useLazyFetch<{ rules: UnitRule[] } | null>(
  () => `/api/v1/admin/directory-region-rules?region=${encodeURIComponent(regionId)}`,
  { server: false, default: () => null, immediate: isAdmin.value },
)
const unitRules = computed(() => rulesData.value?.rules ?? [])

interface TeammateRow extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  org_unit_display_name: string
  source: string
  on_holding_node: boolean
  department: string | null
  company_name: string | null
  directory_captured_at: string | null
  spend_usd: string | null
  spend_incomplete?: true
}
interface TeammatesResp {
  teammates: TeammateRow[]
  total: number
  unfiltered_total: number
  spend_window: { start: string; end: string }
}
const { data: teammates, error: teammatesError, refresh: refreshTeammates } = useLazyFetch<TeammatesResp | null>(
  () =>
    `/api/v1/admin/teammates?region=${encodeURIComponent(regionId)}&limit=200&placement=${placement.value}&uses=${peopleKind.value}`,
  { server: false, default: () => null, immediate: isAdmin.value, watch: [placement, peopleKind] },
)

interface LifecycleResp {
  override: { grace_hours: number; warn_days: number } | null
  platform: { grace_hours: number; warn_days: number }
  effective: { grace_hours: number; warn_days: number }
}
const { data: lifecycle, error: lifecycleError, refresh: refreshLifecycle } = useLazyFetch<LifecycleResp | null>(
  () => `/api/v1/admin/regions/${encodeURIComponent(regionId)}/project-lifecycle`,
  { server: false, default: () => null, immediate: isAdmin.value },
)
const lcGrace = ref<number | null>(null)
const lcWarn = ref<number | null>(null)
const lcSaving = ref(false)
const lcWarning = computed(() =>
  lcGrace.value === null || lcWarn.value === null || lcGrace.value < 0 || lcWarn.value < 1
    ? null
    : lifecycleWarnings(lcGrace.value, lcWarn.value),
)
watch(
  lifecycle,
  (v) => {
    if (v) {
      lcGrace.value = v.effective.grace_hours
      lcWarn.value = v.effective.warn_days
    }
  },
  { immediate: true },
)
async function saveLifecycleOverride() {
  if (lcGrace.value === null || lcWarn.value === null) return
  lcSaving.value = true
  try {
    await $fetch(`/api/v1/admin/regions/${encodeURIComponent(regionId)}/project-lifecycle`, {
      method: 'PUT',
      body: { grace_hours: lcGrace.value, warn_days: lcWarn.value, acknowledged_warning: lcWarning.value ?? undefined },
    })
    flashToast('ok', 'Region lifecycle override saved.')
    await refreshLifecycle()
  } catch (err) {
    const changed = warningFromError(err)
    flashToast('err', changed ? `The warning changed: ${changed} Check it, then save again.` : apiErrorDetail(err, 'Save failed.'))
  } finally {
    lcSaving.value = false
  }
}
async function clearLifecycleOverride() {
  lcSaving.value = true
  try {
    await $fetch(`/api/v1/admin/regions/${encodeURIComponent(regionId)}/project-lifecycle`, { method: 'DELETE' })
    flashToast('ok', 'Reverted to platform default.')
    await refreshLifecycle()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Clear failed.'))
  } finally {
    lcSaving.value = false
  }
}

const nodes = computed<OrgNode[]>(() => tree.value?.nodes ?? [])

const tabs = computed<AdminTab[]>(() => [
  { key: 'cost-centres', label: BU_LABEL_PLURAL, count: nodes.value.length },
  { key: 'teammates', label: 'Teammates', count: teammates.value?.total ?? 0 },
  { key: 'checklist', label: 'Setup checklist' },
  { key: 'connectors', label: 'Connectors' },
])

const regionTitle = computed(() => (region.value ? regionName(region.value.region) : ''))
const headline = computed(() => (regionTitle.value ? `${regionTitle.value} region` : 'Region'))
const headsUpVisible = computed(() => region.value?.connector?.status === 'none')

const { toast, flashToast, dismissToast } = useResultToast()

const dialog = ref<{ mode: 'create' | 'edit'; node: OrgNode | null } | null>(null)
function openCreate() { dialog.value = { mode: 'create', node: null } }
function openEdit(node: OrgNode) { dialog.value = { mode: 'edit', node } }

const ownersFor = ref<OrgNode | null>(null)
function openOwners(node: OrgNode) { ownersFor.value = node }
function onOwnersChanged() {
  refreshTree()
  refreshRegion()
}
function onSaved() {
  const wasCreate = dialog.value?.mode === 'create'
  dialog.value = null
  flashToast('ok', wasCreate ? 'Business Unit created.' : 'Business Unit updated.')
  refreshTree()
  refreshRegion()
}

const moveFor = ref<OrgNode | null>(null)
function openMove(node: OrgNode) { moveFor.value = node }
function onMoved() {
  moveFor.value = null
  flashToast('ok', 'Business Unit moved.')
  refreshTree()
  refreshRegion()
}

async function retire(node: OrgNode) {
  if (!confirm(`Retire Business Unit "${unitName(node)}"? This cannot be undone.`)) return
  try {
    await $fetch(`/api/v1/admin/org-units/${node.id}`, { method: 'DELETE' })
    flashToast('ok', `Retired ${unitName(node)}.`)
    await refreshTree()
    await refreshRegion()
  } catch (err) {
    flashToast(
      'err',
      apiErrorDetail(err, 'Retire failed — the Business Unit may have children, projects or teammates.'),
    )
    consola.warn('org-unit retire failed', err)
  }
}

const renaming = ref(false)
const renameValue = ref('')
const renameSaving = ref(false)
function openRename() {
  renameValue.value = region.value?.region.display_name ?? ''
  renaming.value = true
}
const renameDialogEl = ref<HTMLElement | null>(null)
const renameInputEl = ref<HTMLInputElement | null>(null)
useModalA11y({
  isOpen: () => renaming.value,
  dialogEl: renameDialogEl,
  firstField: renameInputEl,
  onClose: () => {
    renaming.value = false
  },
})
async function saveRename() {
  const name = renameValue.value.trim()
  if (!name) return
  renameSaving.value = true
  try {
    await $fetch(`/api/v1/admin/regions/${encodeURIComponent(regionId)}`, { method: 'PATCH', body: { display_name: name } })
    flashToast('ok', 'Region renamed.')
    renaming.value = false
    await refreshRegion()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Rename failed.'))
    consola.warn('region rename failed', err)
  } finally {
    renameSaving.value = false
  }
}

const deleting = ref(false)
const deleteBusy = ref(false)
const deleteError = ref<string | null>(null)
function openDelete() {
  deleteError.value = null
  deleting.value = true
}
const deleteDialogEl = ref<HTMLElement | null>(null)
const deleteCancelEl = ref<ComponentPublicInstance | null>(null)
useModalA11y({
  isOpen: () => deleting.value,
  dialogEl: deleteDialogEl,
  firstField: deleteCancelEl,
  onClose: () => {
    deleting.value = false
  },
})
async function confirmDelete() {
  deleteBusy.value = true
  deleteError.value = null
  try {
    await $fetch(`/api/v1/admin/regions/${encodeURIComponent(regionId)}`, { method: 'DELETE' })
    await navigateTo('/admin/regions')
  } catch (err) {
    deleteError.value = apiErrorDetail(err, 'Could not delete the region.')
    consola.warn('region delete failed', err)
  } finally {
    deleteBusy.value = false
  }
}

const leadersOpen = ref(false)
function openLeaders() { leadersOpen.value = true }

const checklistActions: Record<string, { label: string; run: () => void }> = {
  'org-units': {
    label: 'Add Business Unit',
    run: () => { setTab('cost-centres'); openCreate() },
  },
  teammates: {
    label: 'Add teammates',
    run: () => { setTab('teammates') },
  },
  'teammates-placed': {
    label: 'Place teammates',
    run: () => { openUnplacedWorklist() },
  },
  projects: {
    label: 'Manage projects',
    run: () => { navigateTo('/admin/projects') },
  },
  repos: {
    label: 'Manage projects',
    run: () => { navigateTo('/admin/projects') },
  },
  'admin-roles': {
    label: 'Manage roles',
    run: () => { navigateTo('/admin/users') },
  },
  'cou-owners': {
    label: 'Assign owners',
    run: () => { setTab('cost-centres') },
  },
  'project-pms': {
    label: 'Manage projects',
    run: () => { navigateTo('/admin/projects') },
  },
}
function runChecklistAction(key: string) {
  checklistActions[key]?.run()
}

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const spendWindowLabel = computed(() => {
  const start = teammates.value?.spend_window?.start
  if (!start) return 'Claude spend'
  return `Claude spend · ${formatMonthWords('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' }, new Date(start))}`
})
const teammateColumns = computed(() => [
  { key: 'display_name', label: 'Name', sortable: true },
  { key: 'email', label: 'Email', sortable: true },
  { key: 'org_unit_display_name', label: 'Org unit', sortable: true },
  { key: 'department', label: 'Department', sortable: true },
  { key: 'company_name', label: 'Company', sortable: true },
  {
    key: 'directory_captured_at',
    label: 'Directory as of',
    sortable: true,
    sortValue: (row: Record<string, unknown>) => String(row.directory_captured_at ?? ''),
    render: (row: Record<string, unknown>) => {
      const at = row.directory_captured_at
      if (!at) return 'never'
      const shown = fmtInstant(String(at), viewerZone.value)
      return blankIfEmpty(shown) === '' ? 'never' : shown
    },
  },
  {
    key: 'spend_usd',
    label: spendWindowLabel.value,
    sortable: true,
    align: 'right' as const,
    sortValue: (row: Record<string, unknown>) => Number(row.spend_usd ?? 0),
    render: (row: Record<string, unknown>) => row.spend_incomplete ? chargeText(row.spend_usd === null ? null : Number(row.spend_usd), true) : money.format(Number(row.spend_usd ?? 0)),
  },
  {
    key: 'uses_tokenscope',
    label: 'Kind',
    sortable: true,
    sortValue: (row: Record<string, unknown>) => (row.uses_tokenscope ? 0 : 1),
    render: (row: Record<string, unknown>) => peopleKindLabel(Boolean(row.uses_tokenscope)),
  },
  { key: 'source', label: 'Source' },
])

const selectedTeammateIds = ref<string[]>([])
const bulkPlaceOpen = ref(false)
const teammateRowKey = (row: Record<string, unknown>) => String(row.id)

const placementTargets = computed(() =>
  nodes.value.filter((n) => n.is_cost_owning_unit && n.unit_type !== HOLDING_UNIT_TYPE),
)

function teammateLabelFor(teammateId: string): string {
  const row = teammates.value?.teammates.find((t) => t.id === teammateId)
  return row?.display_name ?? row?.email ?? teammateId
}

const ruleOffer = ref<{
  teammateIds: string[]
  rows: Array<{ id: string; department: string | null; company_name: string | null }>
  orgUnitId: string
  orgUnitName: string
} | null>(null)

async function onBulkPlaced(summary: {
  placed: number
  noop: number
  unitName: string
  unitId: string
  placedIds: string[]
}) {
  bulkPlaceOpen.value = false
  selectedTeammateIds.value = []
  const already = summary.noop ? ` ${summary.noop} were already there.` : ''
  flashToast(
    'ok',
    `Placed ${summary.placed} ${summary.placed === 1 ? 'teammate' : 'teammates'} into ${summary.unitName}.${already}`,
  )
  ruleOffer.value = summary.placedIds.length
    ? {
        teammateIds: summary.placedIds,
        rows: (teammates.value?.teammates ?? []).map((t) => ({
          id: t.id,
          department: t.department,
          company_name: t.company_name,
        })),
        orgUnitId: summary.unitId,
        orgUnitName: summary.unitName,
      }
    : null
  await refreshAfterPlacement()
}

async function onRuleCreated(summary: { attribute: string; value: string }) {
  ruleOffer.value = null
  flashToast('ok', `Rule saved — ${regionAttributeLabel(summary.attribute)} “${summary.value}” now places automatically.`)
  await refreshRules()
}

async function removeUnitRule(rule: UnitRule) {
  if (!confirm(`Remove the rule ${regionAttributeLabel(rule.attribute)} “${rule.match_value_raw}” → ${rule.org_unit_display_name}? People it placed keep their unit until the next re-resolve, which will re-derive them without it.`)) return
  try {
    await $fetch(`/api/v1/admin/directory-region-rules/${rule.id}`, { method: 'DELETE' })
    flashToast('ok', 'Rule removed.')
    await refreshRules()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Remove failed.'))
    consola.warn('unit rule remove failed', err)
  }
}

const reResolveOpen = ref(false)
async function onReResolveApplied(summary: { moved: number; more: boolean }) {
  if (summary.moved === 0) return
  flashToast(
    'ok',
    `Re-resolved ${summary.moved} ${summary.moved === 1 ? 'teammate' : 'teammates'}.${summary.more ? ' More remain — run it again.' : ''}`,
  )
  await refreshAfterPlacement()
}

const clustersFor = ref<OrgNode | null>(null)
function openClusters(node: OrgNode) { clustersFor.value = node }

async function onBulkPartial(summary: {
  placed: number
  noop: number
  failed: number
  unitName: string
  failedIds: string[]
}) {
  selectedTeammateIds.value = summary.failedIds
  await refreshAfterPlacement()
}

async function refreshAfterPlacement() {
  await Promise.all([refreshTeammates(), refreshTree(), refreshRegion()])
}
</script>

<template>
  <div v-if="!isAdmin" class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-testid="admin-access-required" data-admin-page="/admin/regions/[id]">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>

  <div v-else-if="!regionError && region" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="region-detail" data-admin-page="/admin/regions/[id]">
    <UiPageHead
      eyebrow="Organisation"
      :title="headline"
    >
      <template #actions>
        <span class="inline-flex items-center gap-1">
          <UiButton
            kind="ghost"
            size="sm"
            data-testid="region-leaders-open"
            title="Placement anchors (SVP / shared function) that decide which Business Unit a teammate rolls up to. Not a role, not an owner."
            @click="openLeaders"
          >
            Region leaders
          </UiButton>
          <AdminHelpLink anchor="region-leader" label="a Region leader" />
        </span>
        <UiButton
          kind="ghost"
          size="sm"
          data-testid="re-resolve-open"
          title="Re-run placement for people in this region who have never signed in — against the configuration as it stands now. Shows what would move before anything is written."
          @click="reResolveOpen = true"
        >
          Re-resolve placement
        </UiButton>
        <UiButton
          v-if="isPlatformAdmin"
          kind="ghost"
          size="sm"
          data-testid="region-rename-open"
          title="Rename this region"
          @click="openRename"
        >
          ✎ Rename
        </UiButton>
        <UiButton
          v-if="isPlatformAdmin"
          kind="ghost"
          size="sm"
          data-testid="region-delete-open"
          title="Delete this region. Only possible while nobody and nothing is in it."
          @click="openDelete"
        >
          Delete
        </UiButton>
        <UiBadge :kind="region.connector.status === 'configured' ? 'harmony' : 'neutral'">
          {{ region.connector.status === 'configured' ? region.connector.label : 'No connector' }}
        </UiBadge>
      </template>
    </UiPageHead>

    <AdminResultToast :toast="toast" testid="region-detail-toast" @dismiss="dismissToast" />

    <div class="grid grid-cols-1 md:grid-cols-4 gap-5 mb-8" data-testid="admin-kpi-row">
      <UiKpi accent="harmony" label="Org units" :value="String(region.counts.org_units ?? 0)" :sub="`across ${region.counts.bus ?? 0} ${region.counts.bus === 1 ? BU_LABEL : BU_LABEL_PLURAL}`" />
      <UiKpi accent="vision" label="Teammates" :value="String(region.counts.teammates ?? 0)" sub="in this region" />
      <UiKpi accent="hunger" label="Projects" :value="String(region.counts.projects ?? 0)" :sub="`${region.counts.projects_onboarded ?? 0} onboarded · ${Math.max(0, (region.counts.projects ?? 0) - (region.counts.projects_onboarded ?? 0))} catalogue`" />
      <UiKpi accent="zeal" label="Connector status" :value="region.connector.status === 'configured' ? region.connector.label : 'None'" :sub="region.connector.status === 'configured' ? 'connected' : 'set up by hand'" />
    </div>

    <AdminTabs :tabs="tabs" :model-value="activeTab" @update:model-value="setTab" />

    <UiCard v-if="activeTab === 'cost-centres'" data-testid="panel-cost-centres">
      <div class="flex items-start justify-between mb-4 gap-3 flex-wrap">
        <p class="text-[11px] text-carbon-3 max-w-xl leading-relaxed m-0">
          Nested by depth. Projects bill to the nearest <strong>Business Unit
          that owns cost</strong> — a unit can group others without carrying
          spend of its own. Each one can have
          <strong>owners</strong><AdminHelpLink anchor="cost-centre-owner" label="a Business Unit owner" />
          — the people who can see its spend &amp; budget, and who are members of
          it. <em>(Different from Region leaders, above.)</em>
        </p>
        <UiButton kind="primary" size="sm" data-testid="cost-centre-create-open" @click="openCreate">
          + New Business Unit
        </UiButton>
      </div>

      <UiFetchErrorBanner v-if="treeError" :error="treeError" label="the Business Unit tree" @retry="refreshTree" />
      <AdminPageSkeleton v-else-if="tree == null" :rows="6" :toolbar="false" />

      <div
        v-if="tree && !nodes.length"
        class="mb-5 p-5 rounded-lg bg-brand-harmony-sheer border border-brand-harmony/25"
        data-testid="cost-centre-getstarted"
      >
        <div class="text-sm font-bold text-carbon">Set up your region's structure</div>
        <p class="text-sm text-carbon-2 mt-1 leading-relaxed">
          Create your first Business Unit, then add practices under it. Projects
          bill to the nearest Business Unit above them, so this tree is the
          backbone of attribution.
        </p>
        <div class="mt-4">
          <UiButton kind="primary" size="sm" data-testid="cost-centre-getstarted-create" @click="openCreate">
            + Create your first Business Unit
          </UiButton>
        </div>
      </div>

      <div v-if="nodes.length" data-testid="cost-centre-list">
        <div
          v-for="node in nodes"
          :key="node.id"
          class="grid grid-cols-[1fr_auto] items-center gap-3 py-2 border-b border-calm-2 last:border-b-0 hover:bg-brand-harmony-sheer/40 rounded-md"
          :style="{ paddingLeft: `${node.depth * 20}px` }"
          :data-depth="node.depth"
          :data-testid="`cc-row-${node.code}`"
          :data-path="node.path"
        >
          <div class="flex items-center gap-2 min-w-0 flex-wrap">
            <span class="text-sm font-bold text-carbon truncate">{{ unitName(node) }}</span>
            <UiBadge v-if="node.is_cost_owning_unit" kind="zeal" :data-testid="`cc-cou-${node.code}`" title="A Business Unit: a P&L node that projects bill to.">Business Unit</UiBadge>
            <span class="text-[11px] text-carbon-3">
              <button
                v-if="node.unit_type === HOLDING_UNIT_TYPE && node.teammate_count > 0"
                type="button"
                class="font-bold text-brand-harmony underline underline-offset-2 hover:text-brand-heart"
                :data-testid="`cc-unplaced-link-${node.code}`"
                title="Open the placement worklist filtered to these teammates"
                @click="openUnplacedWorklist"
              >
                {{ node.teammate_count }} {{ node.teammate_count === 1 ? 'teammate' : 'teammates' }}
              </button>
              <template v-else>
                {{ node.teammate_count }} {{ node.teammate_count === 1 ? 'teammate' : 'teammates' }}
              </template>
              · {{ node.project_count }} {{ node.project_count === 1 ? 'project' : 'projects' }}
            </span>
            <span
              v-if="node.is_cost_owning_unit"
              class="text-[11px]"
              :class="node.owners.length ? 'text-carbon-2' : 'text-rag-amber'"
              :data-testid="`cc-owners-${node.code}`"
            >
              {{ node.owners.length
                ? `Owner: ${node.owners.map((o) => o.display_name ?? o.email).join(', ')}`
                : 'No owner' }}
            </span>
            <OrgUnitFinanceCode :code="node.code" :finance-code="node.finance_code" />
            <span
              v-for="o in node.owners.filter((x) => x.placement_status === 'ambiguous')"
              :key="`amb-${o.teammate_id}`"
              class="text-[11px] font-bold text-rag-amber"
              :data-testid="`cc-owner-ambiguous-${node.code}`"
              :title="`${o.display_name ?? o.email} owns ${o.owns_unit_count} active Business Units, so the manager-chain walk cannot tell which one a report belongs to. It skips them, and they place nobody — on this unit or the other.`"
            >
              ⚠ Ambiguous owner
            </span>
            <button
              v-if="node.default_occupancy?.warn"
              type="button"
              class="text-[11px] font-bold text-rag-amber underline underline-offset-2 hover:text-brand-heart"
              :data-testid="`cc-default-warning-${node.code}`"
              :title="`${node.default_occupancy.not_direct_reports} of ${node.default_occupancy.occupants} people here do not report to this unit's owner. They landed here because no nearer owner exists on their manager chain.`"
              @click="openClusters(node)"
            >
              ⚠ {{ node.default_occupancy.not_direct_reports }} of
              {{ node.default_occupancy.occupants }} do not belong here
            </button>
          </div>
          <div class="flex items-center gap-1 whitespace-nowrap">
            <UiButton
              v-if="node.is_default"
              kind="ghost"
              size="sm"
              :data-testid="`cc-default-clusters-${node.code}`"
              title="Who is in this fallback unit that should not be, grouped by their own manager."
              @click="openClusters(node)"
            >
              Occupancy
            </UiButton>
            <UiButton
              v-if="node.is_cost_owning_unit"
              kind="ghost"
              size="sm"
              :data-testid="`cc-owners-open-${node.code}`"
              @click="openOwners(node)"
            >
              Owners
            </UiButton>
            <UiButton kind="ghost" size="sm" :data-testid="`cc-edit-${node.code}`" @click="openEdit(node)">Edit</UiButton>
            <UiButton
              v-if="!(node.code === 'default' && !node.parent_id) && node.unit_type !== HOLDING_UNIT_TYPE"
              kind="ghost"
              size="sm"
              :data-testid="`move-btn-${node.id}`"
              title="Move this Business Unit (and its subtree) under a different parent in this region."
              @click="openMove(node)"
            >
              Move
            </UiButton>
            <UiButton kind="ghost" size="sm" :data-testid="`cc-retire-${node.code}`" @click="retire(node)">Retire</UiButton>
          </div>
        </div>
      </div>

      <div v-if="rulesError" class="mt-6 pt-5 border-t border-calm-2" data-testid="unit-rules-unavailable">
        <div class="text-[12px] font-semibold text-carbon uppercase tracking-wide">Placement rules</div>
        <UiAuxFetchError
          :error="rulesError"
          label="the placement rules"
          testid="unit-rules-error"
          @retry="refreshRules"
        />
      </div>
      <div v-else-if="rulesData == null" class="mt-6 pt-5 border-t border-calm-2" data-testid="unit-rules-loading">
        <div class="text-[12px] font-semibold text-carbon uppercase tracking-wide">Placement rules</div>
        <p class="text-xs text-carbon-3 mt-1" role="status" aria-busy="true">Loading placement rules…</p>
      </div>
      <div v-else-if="unitRules.length" class="mt-6 pt-5 border-t border-calm-2" data-testid="unit-rules">
        <div class="text-[12px] font-semibold text-carbon uppercase tracking-wide">Placement rules</div>
        <p class="text-xs text-carbon-3 mt-1 mb-3 leading-relaxed">
          A new joiner whose directory profile matches one of these lands in that Business Unit
          without anyone having to spot them on the unplaced worklist. They outrank the manager
          chain — an admin writing a rule is stating something the chain can only infer.
        </p>
        <div class="rounded-lg border border-calm-2 divide-y divide-calm-2">
          <div
            v-for="r in unitRules"
            :key="r.id"
            class="flex items-center justify-between gap-3 px-4 py-2.5"
            :data-testid="`unit-rule-row-${r.id}`"
          >
            <div class="flex items-center gap-2 min-w-0 flex-wrap">
              <span class="text-[11px] text-carbon-3">{{ regionAttributeLabel(r.attribute) }}</span>
              <span class="text-sm font-semibold text-carbon truncate">{{ r.match_value_raw }}</span>
              <UiBadge v-if="r.match_mode === 'prefix'" kind="neutral">prefix</UiBadge>
              <span class="text-carbon-3 text-sm">→</span>
              <UiBadge kind="harmony">{{ r.org_unit_display_name }}</UiBadge>
              <span
                v-if="r.target_placeable === false"
                class="text-[11px] font-bold text-rag-amber"
                :data-testid="`unit-rule-inert-${r.id}`"
                title="This rule's target unit is retired or is no longer a Business Unit, so the rule places nobody. Point it at an active Business Unit, or remove it."
              >
                ⚠ Places nobody
              </span>
            </div>
            <button
              type="button"
              class="text-xs font-semibold text-brand-hunger hover:underline shrink-0"
              :data-testid="`unit-rule-remove-${r.id}`"
              @click="removeUnitRule(r)"
            >
              Remove
            </button>
          </div>
        </div>
      </div>
    </UiCard>

    <UiFetchErrorBanner
      v-else-if="activeTab === 'teammates' && teammatesError"
      :error="teammatesError"
      label="the teammates list"
      @retry="refreshTeammates"
    />
    <AdminPageSkeleton v-else-if="activeTab === 'teammates' && teammates == null" :rows="8" />
    <EntityTable
      v-else-if="activeTab === 'teammates'"
      v-model:selected="selectedTeammateIds"
      entity-label="Teammates"
      :rows="teammates?.teammates ?? []"
      :columns="teammateColumns"
      :total="teammates?.total"
      :row-key="teammateRowKey"
      :empty-headline="placement === 'unplaced' ? 'Every teammate is in a Business Unit' : undefined"
      :empty-sub="placement === 'unplaced'
        ? `All ${teammates?.unfiltered_total ?? 0} teammates in this region are placed — none are sitting on the holding node.`
        : undefined"
    >
      <template #toolbar>
        <PlacementRuleOffer
          v-if="isPlatformAdmin && ruleOffer && !rulesError"
          class="w-full"
          :teammate-ids="ruleOffer.teammateIds"
          :rows="ruleOffer.rows"
          :org-unit-id="ruleOffer.orgUnitId"
          :org-unit-name="ruleOffer.orgUnitName"
          :existing-rules="unitRules"
          @created="onRuleCreated"
          @dismiss="ruleOffer = null"
        />
        <UiAuxFetchError
          v-else-if="isPlatformAdmin && ruleOffer"
          :error="rulesError"
          label="the placement rules"
          testid="rule-offer-rules-error"
          class="w-full"
          @retry="refreshRules"
        />
        <div class="flex items-center gap-2" data-testid="teammates-placement-filter">
          <span class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">Placement</span>
          <div class="inline-flex rounded-md border border-calm-2 overflow-hidden">
            <button
              v-for="opt in [
                { key: 'all', label: 'All' },
                { key: 'unplaced', label: 'Unplaced' },
                { key: 'placed', label: 'Placed' },
              ]"
              :key="opt.key"
              type="button"
              class="px-3 py-1.5 text-xs font-bold transition-colors"
              :class="placement === opt.key
                ? 'bg-brand-harmony text-white'
                : 'bg-white text-carbon-2 hover:text-brand-harmony'"
              :data-testid="`placement-filter-${opt.key}`"
              @click="setPlacement(opt.key as PlacementFilter)"
            >
              {{ opt.label }}
            </button>
          </div>
          <span class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 ml-2">People</span>
          <div class="inline-flex rounded-md border border-calm-2 overflow-hidden" data-testid="teammates-kind-filter">
            <button
              v-for="opt in PEOPLE_KIND_OPTIONS"
              :key="opt.key"
              type="button"
              class="px-3 py-1.5 text-xs font-bold transition-colors"
              :class="peopleKind === opt.key
                ? 'bg-brand-harmony text-white'
                : 'bg-white text-carbon-2 hover:text-brand-harmony'"
              :aria-pressed="peopleKind === opt.key"
              :data-testid="`kind-filter-${opt.key}`"
              @click="setPeopleKind(opt.key)"
            >
              {{ opt.label }}
            </button>
          </div>
          <span class="text-[11px] text-carbon-3" data-testid="teammates-filter-count">
            {{ teammates?.total ?? 0 }} of {{ teammates?.unfiltered_total ?? 0 }}
          </span>
        </div>
        <p class="w-full text-[11px] text-carbon-3 m-0 leading-relaxed" data-testid="teammates-column-caveats">
          Department and Company are a <strong>snapshot</strong> taken the last time a
          placement run looked this person up; the “Directory as of” column dates it.
          Spend is <strong>Claude only</strong>: Copilot is billed pooled per Business Unit,
          so it has no per-teammate figure and a Copilot-only teammate reads $0.00.
        </p>
      </template>

      <template #selectionActions>
        <UiButton
          kind="primary"
          size="sm"
          data-testid="teammates-bulk-place-open"
          @click="bulkPlaceOpen = true"
        >
          Place in Business Unit
        </UiButton>
      </template>

      <template #addHint>Teammates self-onboard on first sign-in — set role and region from Admin → Teammates.</template>
    </EntityTable>

    <UiCard v-else-if="activeTab === 'checklist'" data-testid="panel-checklist">
      <SetupProgressBar
        :done="region.checklist.done"
        :in-progress="region.checklist.in_progress"
        :todo="region.checklist.todo"
      />
      <div class="mt-5">
        <ChecklistRow
          v-for="(item, idx) in region.checklist.items"
          :key="item.key"
          :index="idx + 1"
          :label="item.label"
          :sub="item.sub"
          :status="item.status"
          :action-label="checklistActions[item.key]?.label"
          @action="runChecklistAction(item.key)"
        />
      </div>
      <div
        v-if="headsUpVisible"
        class="mt-5 p-3 rounded-md bg-brand-vision-lite/60 border border-brand-vision/30 text-xs text-brand-vision-ink leading-relaxed"
        data-testid="checklist-headsup"
      >
        <span class="font-bold">Heads up.</span>
        {{ regionTitle }} has no finance-system connector.
        Teammates, projects and repositories are set up by hand, and every
        session can still be attributed.
      </div>

      <div class="mt-6 pt-5 border-t border-calm-2" data-testid="region-lifecycle">
        <div class="text-[12px] font-semibold text-carbon uppercase tracking-wide">Project lifecycle</div>
        <UiAuxFetchError
          v-if="lifecycleError"
          :error="lifecycleError"
          label="the project-lifecycle policy"
          testid="region-lifecycle-error"
          class="mt-1 mb-3"
          @retry="refreshLifecycle"
        />
        <p v-else class="text-xs text-carbon-3 mt-1 mb-3 leading-relaxed">
          End-date cadence for this region. Leave at the platform default<span
            v-if="lifecycle"> ({{ lifecycle.platform.grace_hours }}h grace /
            {{ lifecycle.platform.warn_days }}d warning)</span>,
          or override it for {{ regionTitle }}.
          <span v-if="lifecycle?.override" class="text-brand-zeal-ink font-semibold" data-testid="region-lifecycle-overridden">
            Currently overridden.
          </span>
        </p>
        <div v-if="!lifecycleError" class="flex flex-wrap items-end gap-3">
          <label class="text-xs text-carbon-2">
            Grace (hours)
            <input
              v-model.number="lcGrace"
              type="number"
              min="0"
              data-testid="region-lifecycle-grace"
              class="mt-1 block w-28 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            >
          </label>
          <label class="text-xs text-carbon-2">
            Warning (days)
            <input
              v-model.number="lcWarn"
              type="number"
              min="1"
              data-testid="region-lifecycle-warn"
              class="mt-1 block w-28 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            >
          </label>
          <UiButton
            kind="primary"
            size="sm"
            :disabled="lcSaving || lcGrace === null || lcWarn === null"
            data-testid="region-lifecycle-save"
            @click="saveLifecycleOverride"
          >
            {{ lcSaving ? 'Saving…' : 'Save override' }}
          </UiButton>
          <UiButton
            v-if="lifecycle?.override"
            kind="ghost"
            size="sm"
            :disabled="lcSaving"
            data-testid="region-lifecycle-clear"
            @click="clearLifecycleOverride"
          >
            Revert to default
          </UiButton>
        </div>
        <UiWarning v-if="lcWarning" class="mt-3" data-testid="region-lifecycle-warning">{{ lcWarning }}</UiWarning>
      </div>
    </UiCard>

    <div v-else-if="activeTab === 'connectors'" data-testid="panel-connectors">
      <UiCard data-testid="connectors-none">
        <div class="text-sm font-bold text-carbon">No finance-system connector</div>
        <p class="text-sm text-carbon-2 mt-1 leading-relaxed">
          TokenScope does not connect to a finance or HR system yet, so
          {{ regionTitle }} is set up by hand: teammates join as they sign in or
          are added from the directory, and Business Units and projects are created on the tabs
          above. Provider usage and bills arrive through the provider connections, which are set up
          for every region on
          <NuxtLink to="/admin/reconciliation?tab=providers" class="text-brand-harmony underline" data-testid="connectors-providers-link">Providers</NuxtLink>.
        </p>
      </UiCard>
    </div>

    <OrgUnitDialog
      v-if="dialog"
      :mode="dialog.mode"
      :region-id="regionId"
      :node="dialog.node"
      :parents="nodes"
      @close="dialog = null"
      @saved="onSaved"
    />

    <MoveOrgUnitDialog
      v-if="moveFor"
      :node="moveFor"
      :units="nodes"
      @close="moveFor = null"
      @moved="onMoved"
    />

    <BulkPlaceDialog
      :open="bulkPlaceOpen"
      :teammate-ids="selectedTeammateIds"
      :targets="placementTargets"
      :label-for="teammateLabelFor"
      @close="bulkPlaceOpen = false"
      @placed="onBulkPlaced"
      @partial="onBulkPartial"
    />

    <ReResolvePlacementDialog
      :open="reResolveOpen"
      :region-id="regionId"
      :region-name="regionTitle"
      @close="reResolveOpen = false"
      @applied="onReResolveApplied"
    />

    <DefaultUnitClustersDialog
      :org-unit-id="clustersFor?.id ?? null"
      :unit-name="clustersFor?.display_name ?? ''"
      @close="clustersFor = null"
      @open-worklist="clustersFor = null; openUnplacedWorklist()"
    />

    <AdminCouOwnersModal
      :cou="ownersFor"
      :region-id="regionId"
      @close="ownersFor = null"
      @changed="onOwnersChanged"
    />

    <AdminRegionLeadersModal
      :region-id="leadersOpen ? regionId : null"
      :region-name="regionTitle"
      :region-code="region.region.code"
      :read-only="!isPlatformAdmin"
      @close="leadersOpen = false"
      @changed="refreshRegion"
    />

    <div
      v-if="renaming"
      class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
      data-testid="region-rename-overlay"
      @click.self="renaming = false"
    >
      <div
        ref="renameDialogEl"
        class="w-full max-w-sm bg-white rounded-xl shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="region-rename-title"
        data-testid="region-rename-dialog"
      >
        <div class="px-6 py-4 border-b border-calm-2">
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Region</p>
          <h2 id="region-rename-title" class="text-lg font-bold text-carbon mt-0.5">Rename region</h2>
        </div>
        <div class="px-6 py-4">
          <label for="region-rename-input" class="text-[12px] font-semibold text-carbon">Display name</label>
          <input
            id="region-rename-input"
            ref="renameInputEl"
            v-model="renameValue"
            class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white focus:border-brand-harmony"
            data-testid="region-rename-input"
            @keyup.enter="saveRename"
          >
          <div class="flex justify-end gap-2 mt-5">
            <UiButton kind="ghost" data-testid="region-rename-cancel" @click="renaming = false">Cancel</UiButton>
            <UiButton kind="primary" :disabled="renameSaving" data-testid="region-rename-submit" @click="saveRename">
              {{ renameSaving ? 'Saving…' : 'Save' }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="deleting"
      class="fixed inset-0 z-50 flex items-center justify-center bg-carbon/40 p-4"
      data-testid="region-delete-overlay"
      @click.self="deleting = false"
    >
      <div
        ref="deleteDialogEl"
        class="w-full max-w-sm bg-white rounded-xl shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="region-delete-title"
        data-testid="region-delete-dialog"
      >
        <div class="px-6 py-4 border-b border-calm-2">
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Region</p>
          <h2 id="region-delete-title" class="text-lg font-bold text-carbon mt-0.5">Delete {{ regionTitle }}?</h2>
        </div>
        <div class="px-6 py-4">
          <p class="text-sm text-carbon-2">
            Only an empty region can be deleted: no people, projects, Business Units, leaders, rules or recorded spend.
          </p>
          <p v-if="deleteError" class="mt-3 text-sm text-rag-red" role="alert" data-testid="region-delete-error">{{ deleteError }}</p>
          <div class="flex justify-end gap-2 mt-5">
            <UiButton ref="deleteCancelEl" kind="ghost" data-testid="region-delete-cancel" @click="deleting = false">Cancel</UiButton>
            <UiButton kind="primary" :disabled="deleteBusy" data-testid="region-delete-submit" @click="confirmDelete">
              {{ deleteBusy ? 'Deleting…' : 'Delete region' }}
            </UiButton>
          </div>
        </div>
      </div>
    </div>
  </div>

  <div v-else-if="regionError" class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-testid="admin-error" data-admin-page="/admin/regions/[id]">
    <div class="text-lg font-bold text-carbon">Region not available.</div>
    <p class="text-sm text-carbon-2 mt-2">
      You don't have permission to view this region, or the region was removed.
    </p>
    <NuxtLink to="/admin/regions" class="inline-block mt-4 text-sm font-semibold text-brand-harmony no-underline" data-testid="admin-no-region">
      ← Back to all regions
    </NuxtLink>
  </div>

  <div v-else class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-admin-page="/admin/regions/[id]">
    <AdminPageSkeleton :tiles="4" :rows="8" />
  </div>
</template>
