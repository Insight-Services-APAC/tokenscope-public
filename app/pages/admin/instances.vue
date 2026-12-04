<script setup lang="ts">

import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { computed, ref, watch } from 'vue'
import { consola } from 'consola'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import { deviceToolName } from '#shared/schemas/device-name'
import { blankIfEmpty, deviceFriendlyName, regionName } from '#shared/admin/names'
import { INSTANCE_STATES, INSTANCE_STATE_BADGE, INSTANCE_STATE_LABEL, type InstanceState } from '#shared/schemas/device-name'
import { ADMIN_LIST_SEARCH_MAX } from '#shared/schemas/admin-list-search'
import { fmtInstant, fmtUsd } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface InstanceRow extends Record<string, unknown> {
  instance_id: string
  tool: string
  display_name: string | null
  project: string | null
  ts_start: string
  ts_actual_end: string | null
  last_emission: string | null
  spend_usd_mtd: string
  revoked: boolean
  state: InstanceState
  teammate_id: string
  teammate_email: string
  teammate_display_name: string | null
  client_platform?: string | null
}

const { session } = useSession()

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
const isOrgWide = computed(() => {
  const r = session.value?.role
  return r === 'platform-admin'
})
const regionId = computed(() => session.value?.regionId ?? '')

const {
  data: regionsData,
  error: regionsError,
  refresh: refreshRegions,
} = useLazyFetch<{ regions: { id: string; code: string; display_name: string }[] } | null>(
  '/api/v1/admin/regions',
  { server: false, default: () => null },
)
const route = useRoute()
const routeRegion = typeof route.query.region === 'string' && /^[0-9a-f-]{36}$/i.test(route.query.region) ? route.query.region : ''
const viewRegionId = ref('')
watch(regionId, (r) => { if (!viewRegionId.value && r) viewRegionId.value = (isOrgWide.value && routeRegion) || r }, { immediate: true })

const scopeRegion = computed(() =>
  isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value,
)
const qOf = (v: unknown) => (typeof v === 'string' ? v.slice(0, ADMIN_LIST_SEARCH_MAX) : '')
const query = ref(qOf(route.query.q))
watch(() => route.query.q, (q) => { if (typeof q === 'string') query.value = qOf(q) })
watch(() => route.query.region, (r) => {
  if (isOrgWide.value && typeof r === 'string' && /^[0-9a-f-]{36}$/i.test(r)) viewRegionId.value = r
})
const statusFilter = ref<'' | InstanceState>('')
const toolFilter = ref('')
const offset = ref(0)
const LIMIT = 50
watch([query, statusFilter, toolFilter, scopeRegion], () => {
  offset.value = 0
})
watch(scopeRegion, () => {
  toolFilter.value = ''
})
const filtering = computed(() => query.value.trim() !== '' || statusFilter.value !== '' || toolFilter.value !== '')

const instancesUrl = computed(() => {
  if (!scopeRegion.value) return ''
  const parts = [`region=${scopeRegion.value}`, `limit=${LIMIT}`, `offset=${offset.value}`]
  const q = query.value.trim()
  if (q) parts.push(`q=${encodeURIComponent(q)}`)
  if (statusFilter.value) parts.push(`status=${statusFilter.value}`)
  if (toolFilter.value) parts.push(`tool=${encodeURIComponent(toolFilter.value)}`)
  return `/api/v1/admin/instances?${parts.join('&')}`
})

function nextPage() {
  if (offset.value + LIMIT < (data.value?.total ?? 0)) offset.value += LIMIT
}
function prevPage() {
  offset.value = Math.max(0, offset.value - LIMIT)
}

const { data, error, refresh } = useLazyFetch<{
  instances: InstanceRow[]
  region: string
  total: number
  tools: string[]
  offset: number
} | null>(
  () => instancesUrl.value,
  {
    key: 'admin-instances-list',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [instancesUrl],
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

const { toast, flashToast, dismissToast } = useResultToast()

const revoking = ref<Set<string>>(new Set())
async function revokeInstance(row: InstanceRow) {
  if (!confirm(`Revoke ${row.teammate_email}'s device? It stops emitting immediately.`)) return
  revoking.value = new Set([...revoking.value, row.instance_id])
  try {
    await $fetch(`/api/v1/instances/${row.instance_id}`, { method: 'DELETE' })
    flashToast('ok', `Device revoked: ${row.teammate_email}`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Revoke refused.'))
    consola.warn('instance revoke failed', err)
  } finally {
    const next = new Set(revoking.value)
    next.delete(row.instance_id)
    revoking.value = next
  }
}

const columns = [
  { key: 'teammate', label: 'Teammate' },
  { key: 'instance', label: 'Device' },
  { key: 'tool', label: 'Tool' },
  { key: 'spend', label: 'Spend (MTD)' },
  { key: 'last', label: 'Last emission' },
  { key: 'status', label: 'Status' },
  { key: 'actions', label: 'Actions' },
]

function asRow(row: Record<string, unknown>): InstanceRow {
  return row as unknown as InstanceRow
}
function fmtTs(v: string | null): string {
  return blankIfEmpty(fmtInstant(v, viewerZone.value))
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-instances" data-admin-page="/admin/instances">
    <UiPageHead
      eyebrow="People"
      title="Devices"
      sub="Enrolled devices in this region. Spot a device that's wrong or cannot send, and revoke it."
    />

    <AdminResultToast :toast="toast" testid="admin-instances-toast" @dismiss="dismissToast" />

    <UiFetchErrorBanner v-if="error" :error="error" label="devices" @retry="refresh" />
    <AdminDataTable
      v-else
      :rows="data?.instances ?? []"
      :columns="columns"
      :loading="skeleton"
      :empty-headline="filtering ? 'No matching devices' : 'No devices'"
      :empty-sub="filtering ? 'No devices in this region match the search and filters.' : 'No enrolled devices in this region yet.'"
    >
      <template #toolbar>
        <form class="flex items-center gap-2 flex-1 min-w-[200px]" role="search" @submit.prevent="refresh()">
          <input
            v-model="query"
            type="search"
            :maxlength="ADMIN_LIST_SEARCH_MAX"
            placeholder="Search by teammate name or email…"
            aria-label="Search devices by teammate name or email"
            class="flex-1 px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
            data-testid="admin-instances-search"
          >
        </form>
        <select
          v-model="statusFilter"
          aria-label="Show devices by status"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-instances-status-filter"
        >
          <option value="">All statuses</option>
          <option v-for="st in INSTANCE_STATES" :key="st" :value="st">{{ INSTANCE_STATE_LABEL[st] }}</option>
        </select>
        <select
          v-model="toolFilter"
          aria-label="Show devices for this tool"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-instances-tool-filter"
        >
          <option value="">All tools</option>
          <option v-for="t in data?.tools ?? []" :key="t" :value="t">{{ deviceToolName(t) }}</option>
        </select>
        <div v-if="isOrgWide">
          <select
            v-model="viewRegionId"
            :disabled="!regionsData"
            class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="admin-instances-region-view"
            :title="regionsError ? 'The region list could not be loaded.' : 'Browse devices in another region'"
          >
            <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ regionName(r) }}</option>
          </select>
          <UiAuxFetchError
            :error="regionsError"
            label="regions"
            testid="admin-instances-regions-error"
            @retry="refreshRegions"
          />
        </div>
      </template>
      <template #row="{ row }">
        <tr
          :data-testid="`admin-instances-row-${asRow(row).instance_id}`"
          class="hover:bg-brand-harmony-sheer/30"
        >
          <td class="px-5 py-3 text-sm">
            <div class="text-carbon font-medium">{{ asRow(row).teammate_display_name ?? asRow(row).teammate_email }}</div>
            <div class="text-[11px] text-carbon-3">{{ asRow(row).teammate_email }}</div>
          </td>
          <td class="px-5 py-3 text-sm">
            <div
              class="text-carbon font-medium"
              :data-testid="`admin-instances-name-${asRow(row).instance_id}`"
              :title="asRow(row).display_name ? 'Named by its owner on My account' : undefined"
            >{{ deviceFriendlyName(asRow(row)) }}</div>
            <div class="text-[11px] text-carbon-3 mt-0.5">
              <code class="bg-calm/40 px-1 rounded">{{ asRow(row).instance_id.slice(0, 8) }}</code>
              <span v-if="asRow(row).project" class="ml-1">· {{ asRow(row).project }}</span>
            </div>
          </td>
          <td class="px-5 py-3 text-sm text-carbon-2">{{ deviceToolName(asRow(row).tool) }}</td>
          <td class="px-5 py-3 text-sm text-carbon font-mono">{{ blankIfEmpty(fmtUsd(asRow(row).spend_usd_mtd)) }}</td>
          <td class="px-5 py-3 text-sm text-carbon-3">{{ fmtTs(asRow(row).last_emission) }}</td>
          <td class="px-5 py-3 text-sm">
            <UiBadge :kind="INSTANCE_STATE_BADGE[asRow(row).state]">{{ INSTANCE_STATE_LABEL[asRow(row).state] }}</UiBadge>
          </td>
          <td class="px-5 py-3 text-sm">
            <UiButton
              v-if="!asRow(row).revoked"
              kind="ghost"
              size="sm"
              :disabled="revoking.has(asRow(row).instance_id)"
              :data-testid="`admin-instance-revoke-${asRow(row).instance_id}`"
              title="Force-revoke this device — stops emission immediately."
              @click="revokeInstance(asRow(row))"
            >
              <span v-if="revoking.has(asRow(row).instance_id)">…</span>
              <span v-else>Revoke</span>
            </UiButton>
          </td>
        </tr>
      </template>
    </AdminDataTable>

    <div
      v-if="!error && data && (data.total > 0 || offset > 0)"
      class="mt-4 flex items-center justify-end gap-3"
      data-testid="admin-instances-pager"
    >
      <span class="text-xs text-carbon-3" data-testid="admin-instances-window">
        <template v-if="data.instances.length">{{ data.offset + 1 }} to {{ data.offset + data.instances.length }} of {{ data.total }} devices</template>
      </span>
      <template v-if="data.total > LIMIT || offset > 0">
        <UiButton kind="ghost" size="sm" :disabled="offset === 0" data-testid="admin-instances-prev" @click="prevPage">← Previous</UiButton>
        <UiButton kind="ghost" size="sm" :disabled="offset + LIMIT >= data.total" data-testid="admin-instances-next" @click="nextPage">Next →</UiButton>
      </template>
    </div>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/instances">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
