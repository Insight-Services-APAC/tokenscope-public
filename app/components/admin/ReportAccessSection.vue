<script setup lang="ts">
import AdminResultToast from './AdminResultToast.vue'
import { useResultToast } from '../../composables/useResultToast'
import { ref, computed } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiBadge from '../ui/Badge.vue'
import UiButton from '../ui/Button.vue'
import AdminDataTable, { type AdminColumn } from './AdminDataTable.vue'
import { useDebouncedSearch } from '../../composables/useDebouncedSearch'
import { apiErrorDetail } from '../../composables/useApiError'
import { roleLabel } from '#shared/auth/roles'
import {
  REPORT_ACCESS_PERMISSIONS,
  REPORT_ACCESS_PERMISSION_LABELS,
  REPORT_ACCESS_PERMISSION_DESCRIPTIONS,
  type ReportAccessPermission,
} from '#shared/auth/report-visibility'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { blankIfEmpty } from '#shared/admin/names'

const { timeZone: viewerZone } = useViewerZone()

export interface ReportAccessGrantRow extends Record<string, unknown> {
  id: string
  teammate_id: string
  display_name: string | null
  email: string
  role: string
  permission: ReportAccessPermission
  granted_by: string | null
  granted_by_name: string | null
  granted_at: string
  expires_at: string | null
  status: 'active' | 'expired'
}
export interface ReportAccessData {
  grants: ReportAccessGrantRow[]
}
interface TeammateHit {
  id: string
  display_name: string | null
  email: string
  role: string
  region_id: string
}

const props = defineProps<{ data: ReportAccessData | null }>()
const emit = defineEmits<{ changed: [] }>()

const grants = computed(() => props.data?.grants ?? [])

interface PersonRow extends Record<string, unknown> {
  teammate_id: string
  display_name: string | null
  email: string
  role: string
  grants: ReportAccessGrantRow[]
}
const people = computed<PersonRow[]>(() => {
  const byId = new Map<string, PersonRow>()
  for (const g of grants.value) {
    const row = byId.get(g.teammate_id)
    if (row) row.grants.push(g)
    else byId.set(g.teammate_id, { teammate_id: g.teammate_id, display_name: g.display_name, email: g.email, role: g.role, grants: [g] })
  }
  return [...byId.values()]
})
function asPerson(row: Record<string, unknown>): PersonRow {
  return row as unknown as PersonRow
}

const columns: AdminColumn[] = [
  { key: 'teammate', label: 'Teammate' },
  { key: 'role', label: 'Role' },
  { key: 'access', label: 'Can see across the company' },
]

function fmtTs(iso: string): string {
  return blankIfEmpty(fmtInstant(iso, viewerZone.value))
}
function fmtEnd(v: string | null): string {
  return v ? `Ends ${fmtTs(v)}` : 'No end date'
}

const { toast, flashToast, dismissToast } = useResultToast()

const query = ref('')
const results = ref<TeammateHit[]>([])
const searchError = ref<string | null>(null)
const picked = ref<TeammateHit | null>(null)
const permission = ref<ReportAccessPermission | null>(null)
const expiresAt = ref('')
const granting = ref(false)

const { run: runSearch, cancel: cancelSearch, pending: searching } = useDebouncedSearch<{
  results: TeammateHit[]
}>({
  search: (term) =>
    $fetch<{ results: TeammateHit[] }>('/api/v1/admin/report-access/teammate-search', {
      query: { q: term, limit: 10 },
    }),
  apply: (r) => {
    results.value = r.results ?? []
    searchError.value = null
  },
  onError: (e: unknown) => {
    searchError.value = apiErrorDetail(e, 'Search failed')
    results.value = []
  },
})

function onSearchInput() {
  const q = query.value.trim()
  if (q.length < 2) {
    cancelSearch()
    results.value = []
    searchError.value = null
    return
  }
  runSearch(q)
}

function pick(hit: TeammateHit) {
  picked.value = hit
  permission.value = null
  expiresAt.value = ''
  query.value = ''
  results.value = []
}

function backToSearch() {
  picked.value = null
  permission.value = null
  expiresAt.value = ''
}

const confirmName = computed(() => (picked.value ? picked.value.display_name ?? picked.value.email : ''))

async function submitGrant() {
  if (!picked.value || !permission.value) return
  granting.value = true
  try {
    await $fetch('/api/v1/admin/report-access', {
      method: 'POST',
      body: {
        teammate_id: picked.value.id,
        permission: permission.value,
        ...(expiresAt.value ? { expires_at: new Date(expiresAt.value).toISOString() } : {}),
      },
    })
    flashToast('ok', `${confirmName.value} can now see ${REPORT_ACCESS_PERMISSION_LABELS[permission.value]}.`)
    backToSearch()
    emit('changed')
  } catch (e: unknown) {
    flashToast('err', apiErrorDetail(e, 'Giving access failed'))
  } finally {
    granting.value = false
  }
}

const confirmingRevokeId = ref<string | null>(null)
const busyId = ref<string | null>(null)

function rowActionLabel(row: ReportAccessGrantRow): string {
  if (busyId.value === row.id) return 'Removing…'
  if (confirmingRevokeId.value === row.id) return 'Confirm removal?'
  return 'Remove access'
}

async function onRevokeClick(row: ReportAccessGrantRow) {
  if (confirmingRevokeId.value !== row.id) {
    confirmingRevokeId.value = row.id
    return
  }
  busyId.value = row.id
  const who = row.display_name ?? row.email
  try {
    await $fetch(`/api/v1/admin/report-access/${row.id}`, { method: 'DELETE' })
    flashToast('ok', `Removed ${REPORT_ACCESS_PERMISSION_LABELS[row.permission]} for ${who}.`)
    confirmingRevokeId.value = null
    emit('changed')
  } catch (e: unknown) {
    flashToast('err', apiErrorDetail(e, 'Removing access failed'))
  } finally {
    busyId.value = null
  }
}
function cancelRevoke() {
  confirmingRevokeId.value = null
}
</script>

<template>
  <UiCard accent="vision" data-testid="report-access-section">
    <UiEyebrow>Reporting</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">Report access</h2>
    <p class="text-xs text-carbon-3 mb-4 leading-relaxed">
      Everyone already sees reports by their role: an Admin sees the whole company; a Region admin sees
      every region but not the finance pack; everyone else sees their own region plus whichever
      Business Units their own position covers. Here you can give one
      teammate whose role does not reach that far company-wide reporting. Each grant is for that one
      person and can have an end date. It never changes anyone else's access or their role.
    </p>

    <AdminResultToast :toast="toast" testid="report-access-toast" @dismiss="dismissToast" />

    <div class="mb-6 p-4 rounded-lg border border-calm-2">
      <h3 class="text-sm font-bold text-carbon">Give access</h3>

      <template v-if="!picked">
        <label for="report-access-search-input" class="sr-only">Search teammates</label>
        <input
          id="report-access-search-input"
          v-model="query"
          type="search"
          placeholder="Search teammates by name or email address…"
          class="mt-2 w-full px-3 py-2 text-sm border border-calm-2 rounded-md focus:border-brand-harmony"
          data-testid="report-access-search"
          @input="onSearchInput"
        >
        <p v-if="searchError" class="text-xs text-rag-red mt-1" data-testid="report-access-search-error">
          {{ searchError }}
        </p>
        <ul v-if="results.length" class="mt-2 border border-calm-2 rounded-md divide-y divide-calm-2">
          <li v-for="hit in results" :key="hit.id" class="flex items-center justify-between gap-3 px-3 py-2">
            <div class="min-w-0">
              <div class="text-sm text-carbon truncate">{{ hit.display_name ?? hit.email }}</div>
              <div class="text-[11px] text-carbon-3 truncate">{{ hit.email }} · {{ roleLabel(hit.role) }}</div>
            </div>
            <UiButton kind="primary" size="sm" :data-testid="`report-access-hit-${hit.id}`" @click="pick(hit)">
              Pick
            </UiButton>
          </li>
        </ul>
        <p v-else-if="query.trim().length >= 2 && !searching" class="text-[12px] text-carbon-3 mt-2">
          No matching teammates.
        </p>
      </template>

      <template v-else>
        <div class="flex items-center justify-between gap-2 mt-2">
          <p class="text-sm text-carbon">
            <strong>{{ picked.display_name ?? picked.email }}</strong>
            <span class="text-carbon-3"> · {{ picked.email }} · {{ roleLabel(picked.role) }}</span>
          </p>
          <UiButton kind="ghost" size="sm" data-testid="report-access-change-teammate" @click="backToSearch">
            Change
          </UiButton>
        </div>

        <div class="flex flex-col gap-2 mt-3">
          <label
            v-for="p in REPORT_ACCESS_PERMISSIONS"
            :key="p"
            class="block rounded-md border p-3 cursor-pointer transition-colors"
            :class="permission === p ? 'border-brand-vision bg-brand-vision/5' : 'border-calm-2 hover:border-cloud'"
          >
            <div class="flex items-start gap-2.5">
              <input
                type="radio"
                name="report-access-permission"
                class="mt-1"
                :value="p"
                :checked="permission === p"
                :data-testid="`report-access-permission-${p}`"
                @change="permission = p"
              >
              <div class="min-w-0">
                <span class="text-sm font-semibold text-carbon">{{ REPORT_ACCESS_PERMISSION_LABELS[p] }}</span>
                <span class="block text-xs text-carbon-3 mt-0.5 leading-relaxed">
                  {{ REPORT_ACCESS_PERMISSION_DESCRIPTIONS[p] }}
                </span>
              </div>
            </div>
          </label>
        </div>

        <template v-if="permission">
          <label for="report-access-expiry-input" class="block text-[12px] font-semibold text-carbon mt-3">
            Ends on (optional)
          </label>
          <input
            id="report-access-expiry-input"
            v-model="expiresAt"
            type="datetime-local"
            class="mt-1 px-3 py-2 text-sm border border-calm-2 rounded-md"
            data-testid="report-access-expiry"
          >
          <p class="text-[11px] text-carbon-3 mt-0.5">Leave blank for no end date. You can remove the access at any time.</p>

          <div
            class="mt-3 p-3 rounded-md border border-brand-vision/30 bg-brand-vision/5"
            data-testid="report-access-confirm"
          >
            <p class="text-[12px] text-carbon leading-relaxed">
              <strong>{{ confirmName }}</strong> will see
              {{ REPORT_ACCESS_PERMISSION_DESCRIPTIONS[permission] }} This is company-wide. This does
              <strong>not</strong> change their platform role.
            </p>
          </div>

          <div class="flex justify-end mt-3">
            <UiButton
              kind="primary"
              size="sm"
              :disabled="granting"
              data-testid="report-access-grant-submit"
              @click="submitGrant"
            >
              {{ granting ? 'Giving access…' : 'Give access' }}
            </UiButton>
          </div>
        </template>
      </template>
    </div>

    <AdminDataTable
      :rows="people"
      :columns="columns"
      empty-headline="No one has extra access yet"
      empty-sub="Every teammate still sees whatever their role and Business Unit ownership already give them."
      data-testid="report-access-table"
    >
      <template #row="{ row }">
        <tr class="hover:bg-brand-harmony-sheer/30 align-top">
          <td class="px-5 py-3">
            <div class="text-sm text-carbon font-medium">{{ asPerson(row).display_name ?? asPerson(row).email }}</div>
            <div class="text-[11px] text-carbon-3">{{ asPerson(row).email }}</div>
          </td>
          <td class="px-5 py-3 text-sm text-carbon-2">
            <UiBadge kind="outline">{{ roleLabel(asPerson(row).role) }}</UiBadge>
          </td>
          <td class="px-5 py-3 text-sm text-carbon">
            <ul class="space-y-2">
              <li
                v-for="g in asPerson(row).grants"
                :key="g.id"
                class="flex flex-wrap items-center gap-x-3 gap-y-1"
                :class="{ 'opacity-60': g.status === 'expired' }"
              >
                <div class="min-w-0">
                  <span class="font-medium">{{ REPORT_ACCESS_PERMISSION_LABELS[g.permission] }}</span>
                  <UiBadge
                    v-if="g.status === 'expired'"
                    kind="neutral"
                    class="ml-1.5"
                    :data-testid="`report-access-status-${g.id}`"
                  >
                    Ended
                  </UiBadge>
                  <div class="text-[11px] text-carbon-3">
                    {{ fmtEnd(g.expires_at) }} · given {{ fmtTs(g.granted_at) }} by {{ g.granted_by_name ?? 'the system (migration)' }}
                  </div>
                </div>
                <span class="ml-auto whitespace-nowrap">
                  <UiButton
                    kind="ghost"
                    size="sm"
                    :disabled="busyId === g.id"
                    :data-testid="`report-access-revoke-${g.id}`"
                    @click="onRevokeClick(g)"
                  >
                    {{ rowActionLabel(g) }}
                  </UiButton>
                  <UiButton
                    v-if="confirmingRevokeId === g.id && busyId !== g.id"
                    kind="ghost"
                    size="sm"
                    class="ml-1"
                    @click="cancelRevoke"
                  >
                    Cancel
                  </UiButton>
                </span>
              </li>
            </ul>
          </td>
        </tr>
      </template>
    </AdminDataTable>
    <p class="text-[11px] text-carbon-3 mt-2">
      Access that has ended gives nothing, and is replaced automatically the next time this teammate
      is given the same access.
    </p>
  </UiCard>
</template>
