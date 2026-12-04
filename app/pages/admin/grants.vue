<script setup lang="ts">

import { blankIfEmpty } from '#shared/admin/names'
import AdminResultToast from '../../components/admin/AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { computed, ref, watch } from 'vue'
import { consola } from 'consola'
import AdminPageSkeleton from '../../components/admin/AdminPageSkeleton.vue'
// why(security): strip control and bidi characters from a self-registered client_name at render
import { sanitizeClientNameForDisplay } from '#shared/schemas/oauth'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface Teammate extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
}
interface GrantRow extends Record<string, unknown> {
  id: string
  client_id: string
  client_name: string
  client_registered_at: string
  scopes: string[]
  scope_labels: string[]
  state: 'active' | 'inactive' | 'revoked' | 'expired'
  created_at: string
  last_used_at: string | null
  is_emit: boolean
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
const viewRegionId = ref('')
watch(regionId, (r) => { if (!viewRegionId.value && r) viewRegionId.value = r }, { immediate: true })
const scopeRegion = computed(() =>
  isOrgWide.value ? (viewRegionId.value || regionId.value) : regionId.value,
)

const search = ref('')
const teammatesUrl = computed(() => {
  if (!scopeRegion.value) return ''
  const q = search.value.trim()
  return `/api/v1/admin/teammates?region=${scopeRegion.value}&limit=20${q ? `&q=${encodeURIComponent(q)}` : ''}`
})
const { data: tmData, error: tmError, refresh: refreshTeammates } = useLazyFetch<{ teammates: Teammate[] } | null>(
  () => teammatesUrl.value,
  {
    key: 'admin-grants-teammates',
    server: false,
    default: () => null,
    immediate: !!regionId.value,
    watch: [teammatesUrl],
  },
)
const teammatesSkeleton = computed(() => !tmError.value && tmData.value == null)

const selected = ref<Teammate | null>(null)
watch(scopeRegion, () => { selected.value = null })

const grantsUrl = computed(() =>
  selected.value ? `/api/v1/admin/grants?teammate_id=${selected.value.id}` : '',
)
const { data: grantsData, error: grantsError, refresh } = useLazyFetch<{ teammate_id: string; grants: GrantRow[] } | null>(
  () => grantsUrl.value,
  {
    key: 'admin-grants-list',
    server: false,
    default: () => null,
    immediate: false,
    watch: [grantsUrl],
  },
)
const grants = computed(() =>
  grantsData.value && grantsData.value.teammate_id === selected.value?.id ? grantsData.value.grants : null,
)
const grantsSkeleton = computed(() => !grantsError.value && grants.value == null)

function selectTeammate(t: Teammate) {
  selected.value = t
}

const { toast, flashToast, dismissToast } = useResultToast()

const revoking = ref<Set<string>>(new Set())
async function revokeGrant(g: GrantRow) {
  const who = selected.value?.email ?? 'this teammate'
  const msg = g.is_emit
    ? `Revoke ${who}'s emit connection? It stops their device emitting immediately.`
    : `Revoke ${who}'s connection? It logs that client out.`
  if (!confirm(msg)) return
  revoking.value = new Set([...revoking.value, g.id])
  try {
    await $fetch(`/api/v1/admin/grants/${g.id}/revoke`, { method: 'POST', body: {} })
    flashToast('ok', `Connection revoked: ${sanitizeClientNameForDisplay(g.client_name)}`)
    await refresh()
  } catch (err) {
    flashToast('err', apiErrorDetail(err, 'Revoke refused.'))
    consola.warn('grant revoke failed', err)
  } finally {
    const next = new Set(revoking.value)
    next.delete(g.id)
    revoking.value = next
  }
}

function grantBadge(g: GrantRow): { kind: 'hunger' | 'rag-amber' | 'rag-green'; label: string } {
  switch (g.state) {
    case 'revoked': return { kind: 'hunger', label: 'Revoked' }
    case 'expired': return { kind: 'rag-amber', label: 'Expired' }
    case 'inactive': return { kind: 'rag-amber', label: 'Inactive' }
    default: return { kind: 'rag-green', label: 'Active' }
  }
}
function fmtTs(v: string | null): string {
  return blankIfEmpty(fmtInstant(v, viewerZone.value))
}
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-grants" data-admin-page="/admin/grants">
    <UiPageHead
      eyebrow="People"
      title="Connections"
      sub="Authorized connections (OAuth/MCP grants) per teammate. Revoke a connection to log a client out — emit grants also stop the device emitting."
    />

    <AdminResultToast :toast="toast" testid="admin-grants-toast" @dismiss="dismissToast" />

    <div class="grid grid-cols-1 lg:grid-cols-[320px_1fr] gap-6">
      <UiCard>
        <UiEyebrow>Teammate</UiEyebrow>
        <div v-if="isOrgWide">
          <select
            v-model="viewRegionId"
            :disabled="!regionsData"
            class="mt-2 w-full px-3 py-2 text-sm border border-calm-2 rounded-md bg-white disabled:bg-calm/40 disabled:cursor-not-allowed"
            data-testid="admin-grants-region-view"
            :title="regionsError ? 'The region list could not be loaded.' : 'Browse teammates in another region'"
          >
            <option v-for="r in regionsData?.regions" :key="r.id" :value="r.id">{{ r.display_name }}</option>
          </select>
          <UiAuxFetchError
            :error="regionsError"
            label="regions"
            testid="admin-grants-regions-error"
            @retry="refreshRegions"
          />
        </div>
        <input
          v-model="search"
          type="text"
          placeholder="Search by name or email"
          class="mt-2 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="admin-grants-search"
        >
        <UiFetchErrorBanner v-if="tmError" :error="tmError" label="teammates" class="mt-3" @retry="refreshTeammates" />
        <AdminPageSkeleton v-else-if="teammatesSkeleton" :rows="6" :toolbar="false" class="mt-3" />
        <ul v-else class="mt-3 divide-y divide-calm-2 max-h-[420px] overflow-auto" data-testid="admin-grants-teammates">
          <li
            v-for="t in tmData?.teammates ?? []"
            :key="t.id"
            class="py-2"
          >
            <button
              type="button"
              class="text-left w-full hover:bg-brand-harmony-sheer/30 rounded px-1 py-0.5"
              :class="selected?.id === t.id ? 'bg-brand-harmony-sheer/50' : ''"
              :data-testid="`admin-grants-teammate-${t.id}`"
              @click="selectTeammate(t)"
            >
              <div class="text-sm text-carbon font-medium truncate">{{ t.display_name ?? t.email }}</div>
              <div class="text-[11px] text-carbon-3 truncate">{{ t.email }}</div>
            </button>
          </li>
          <li v-if="!(tmData?.teammates?.length)" class="py-3 text-xs text-carbon-3">
            No teammates match.
          </li>
        </ul>
      </UiCard>

      <UiCard>
        <UiEyebrow>Authorized connections</UiEyebrow>
        <p v-if="!selected" class="text-sm text-carbon-2 mt-2" data-testid="admin-grants-noselection">
          Pick a teammate on the left to see their connections.
        </p>
        <template v-else>
          <div class="text-sm text-carbon font-medium mt-1">{{ selected.display_name ?? selected.email }}</div>
          <div class="text-[11px] text-carbon-3">{{ selected.email }}</div>

          <UiFetchErrorBanner v-if="grantsError" :error="grantsError" label="their connections" class="mt-3" @retry="refresh" />
          <AdminPageSkeleton v-else-if="grantsSkeleton" :rows="3" :toolbar="false" class="mt-3" />
          <ul
            v-else-if="grants?.length"
            class="mt-3 divide-y divide-calm-2"
            data-testid="admin-grants-list"
          >
            <li
              v-for="g in grants"
              :key="g.id"
              class="flex flex-wrap items-center gap-3 py-3"
              :data-testid="`admin-grants-row-${g.id}`"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="text-sm font-medium text-carbon truncate">{{ sanitizeClientNameForDisplay(g.client_name) }}</span>
                  <code
                    class="text-[10px] bg-calm/40 px-1 rounded text-carbon-3"
                    :title="`Client registered ${fmtTs(g.client_registered_at)}`"
                    :data-testid="`admin-grant-client-id-${g.id}`"
                  >{{ g.client_id.slice(0, 8) }}</code>
                  <UiBadge :kind="grantBadge(g).kind" :data-testid="`admin-grant-state-${g.id}`">
                    {{ grantBadge(g).label }}
                  </UiBadge>
                  <UiBadge v-if="g.is_emit" kind="rag-amber" :data-testid="`admin-grant-emit-${g.id}`">Emits</UiBadge>
                </div>
                <ul class="mt-1 space-y-0.5">
                  <li v-for="(label, i) in g.scope_labels" :key="i" class="text-[11px] text-carbon-3">· {{ label }}</li>
                </ul>
                <div class="text-[11px] text-carbon-3 mt-1">
                  connected {{ fmtTs(g.created_at) }} · last used {{ g.last_used_at ? fmtTs(g.last_used_at) : 'never' }}
                </div>
              </div>
              <UiButton
                v-if="g.state !== 'revoked'"
                kind="ghost"
                size="sm"
                :disabled="revoking.has(g.id)"
                :data-testid="`admin-grant-revoke-${g.id}`"
                title="Revoke this connection — logs the client out (and stops emission if it's an emit grant)."
                @click="revokeGrant(g)"
              >
                <span v-if="revoking.has(g.id)">…</span>
                <span v-else>Revoke</span>
              </UiButton>
            </li>
          </ul>
          <p v-else class="text-xs text-carbon-2 mt-3" data-testid="admin-grants-empty">
            No authorized connections for this teammate.
          </p>
        </template>
      </UiCard>
    </div>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/grants">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
