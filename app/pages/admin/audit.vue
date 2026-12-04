<script setup lang="ts">

import { computed, ref, watch } from 'vue'
import AdminDataTable from '../../components/admin/AdminDataTable.vue'
import {
  AUDIT_AREAS,
  auditCauseLabel,
  auditPayloadFields,
  describeAuditEvent,
} from '#shared/audit/event-catalog'
import { auditEventLabel } from '#shared/audit/event-label'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { useModalA11y } from '../../composables/useModalA11y'

const { timeZone: viewerZone } = useViewerZone()
definePageMeta({ layout: 'admin', middleware: 'admin' })

interface AuditEvent extends Record<string, unknown> {
  id: string
  eventType: string
  actorTeammateId: string | null
  actorName: string | null
  actorEmail: string | null
  actorSystem: string | null
  automatic: boolean
  subjectName: string | null
  impersonatorOid: string | null
  subjectKind: string | null
  subjectId: string | null
  payload: unknown
  tsRecorded: string
}

interface AuditResp {
  events: AuditEvent[]
  total: number
  totalCapped: boolean
  nextCursor?: string | null
  limit: number
  offset: number
}

const { session } = useSession()
const { clock } = useServerClock()

type Mode = 'people' | 'automatic'
const mode = ref<Mode>('people')
const areaFilter = ref('')
const actorFilter = ref('')
const rangeFilter = ref<'24h' | '7d' | '30d' | 'all'>('7d')
const cursors = ref<string[]>([])
const offset = computed(() => cursors.value.length * LIMIT)
const selectedId = ref<string | null>(null)
const showRaw = ref(false)
const LIMIT = 50
const COUNT_CAP = 5000
const RANGE_MS = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 } as const

const sinceIso = computed(() => {
  if (rangeFilter.value === 'all') return null
  const now = clock.value?.now
  if (!now) return null
  return new Date(Date.parse(now) - RANGE_MS[rangeFilter.value]).toISOString()
})
const ready = computed(() => rangeFilter.value === 'all' || sinceIso.value != null)

const auditUrl = computed(() => {
  const parts = [`limit=${LIMIT}`, `mode=${mode.value}`, `countCap=${COUNT_CAP}`]
  const cursor = cursors.value[cursors.value.length - 1]
  if (cursor) parts.push(`before=${encodeURIComponent(cursor)}`)
  if (areaFilter.value) parts.push(`area=${encodeURIComponent(areaFilter.value)}`)
  if (mode.value === 'people' && actorFilter.value) parts.push(`actorTeammateId=${encodeURIComponent(actorFilter.value)}`)
  if (sinceIso.value) parts.push(`since=${encodeURIComponent(sinceIso.value)}`)
  return `/api/v1/admin/audit?${parts.join('&')}`
})

const { data, error, refresh, status } = useLazyFetch<AuditResp | null>(() => auditUrl.value, {
  server: false,
  immediate: false,
  watch: false,
  default: () => null,
})
watch(
  [ready, auditUrl],
  () => {
    if (ready.value) void refresh()
  },
  { immediate: true },
)
const skeleton = computed(() => !error.value && data.value == null)

interface AuditFacets {
  actors: { teammateId: string; name: string | null; email: string | null }[]
  truncated: boolean
}
const { data: facets, error: facetsError, refresh: refreshFacets } = useLazyFetch<AuditFacets | null>(
  '/api/v1/admin/audit/facets',
  { server: false, default: () => null },
)

const columns = [
  { key: 'tsRecorded', label: 'When' },
  { key: 'line', label: 'What happened' },
  { key: 'area', label: 'Area' },
]

function setMode(m: Mode) {
  if (mode.value === m) return
  mode.value = m
  actorFilter.value = ''
  cursors.value = []
  selectedId.value = null
}

function fmtTs(iso: string): string {
  return fmtInstant(iso, viewerZone.value)
}

function asAuditEvent(row: Record<string, unknown>): AuditEvent {
  return row as unknown as AuditEvent
}

function describe(e: AuditEvent) {
  return describeAuditEvent({
    eventType: e.eventType,
    automatic: e.automatic,
    actorName: e.actorName ?? e.actorEmail,
    actorSystem: e.actorSystem,
    subjectName: e.subjectName,
    payload: e.payload,
  })
}

function lead(e: AuditEvent): { name: string; rest: string } | null {
  const name = e.actorName ?? e.actorEmail
  if (e.automatic || !name) return null
  const { line } = describe(e)
  return line.startsWith(name) ? { name, rest: line.slice(name.length) } : null
}

const selected = computed(() => data.value?.events.find((e) => e.id === selectedId.value) ?? null)
const selectedFields = computed(() => (selected.value ? auditPayloadFields(selected.value.payload) : null))
const closeBtn = ref<HTMLButtonElement | null>(null)

function openRow(id: string) {
  selectedId.value = id
  showRaw.value = false
}
function closePanel() {
  selectedId.value = null
}
const panelEl = ref<HTMLElement | null>(null)
useModalA11y({
  isOpen: () => selected.value !== null,
  dialogEl: panelEl,
  firstField: closeBtn,
  onClose: closePanel,
})

function nextPage() {
  const next = data.value?.nextCursor
  if (next && status.value !== 'pending') cursors.value = [...cursors.value, next]
}
function prevPage() {
  cursors.value = cursors.value.slice(0, -1)
}

const totalText = computed(() => {
  const t = data.value?.total ?? 0
  return data.value?.totalCapped ? `${t.toLocaleString('en-GB')}+` : t.toLocaleString('en-GB')
})

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})
</script>

<template>
  <div v-if="isAdmin" class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-audit" data-admin-page="/admin/audit">
    <UiPageHead
      eyebrow="Operations"
      title="Audit log"
      sub="Every change made in TokenScope: who, what and when. Kept for good, and nothing here can be edited or removed."
    />

    <UiFetchErrorBanner v-if="error" :error="error" label="the audit log" @retry="refresh" />
    <AdminDataTable
      v-else
      :rows="data?.events ?? []"
      :columns="columns"
      :total="data?.total"
      :loading="skeleton"
      empty-headline="Nothing to show"
      empty-sub="No entries match these filters."
    >
      <template #toolbar>
        <div class="inline-flex rounded-md border border-calm-2 overflow-hidden" role="group" aria-label="Who did it" data-testid="admin-audit-mode">
          <button
            type="button"
            class="px-3 py-2 text-sm font-semibold"
            :class="mode === 'people' ? 'bg-brand-harmony-sheer text-carbon' : 'bg-white text-carbon-2'"
            :aria-pressed="mode === 'people'"
            data-testid="admin-audit-mode-people"
            @click="setMode('people')"
          >People's actions</button>
          <button
            type="button"
            class="px-3 py-2 text-sm font-semibold border-l border-calm-2"
            :class="mode === 'automatic' ? 'bg-brand-harmony-sheer text-carbon' : 'bg-white text-carbon-2'"
            :aria-pressed="mode === 'automatic'"
            data-testid="admin-audit-mode-automatic"
            @click="setMode('automatic')"
          >Automatic</button>
        </div>
        <select
          v-model="areaFilter"
          aria-label="Kind of change"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white max-w-[220px]"
          data-testid="admin-audit-area-filter"
          @change="cursors = []"
        >
          <option value="">Any area</option>
          <option v-for="a in AUDIT_AREAS" :key="a" :value="a">{{ a }}</option>
          <option value="other">Other (not described yet)</option>
        </select>
        <select
          v-if="mode === 'people'"
          v-model="actorFilter"
          aria-label="Who"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white max-w-[240px]"
          data-testid="admin-audit-actor-filter"
          @change="cursors = []"
        >
          <option value="">Anyone</option>
          <option v-for="a in facets?.actors ?? []" :key="a.teammateId" :value="a.teammateId">{{ a.name ?? a.email ?? a.teammateId }}</option>
        </select>
        <select
          v-model="rangeFilter"
          aria-label="Time range"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="admin-audit-range"
          @change="cursors = []"
        >
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
          <option value="all">All time</option>
        </select>
        <UiAuxFetchError
          :error="facetsError"
          label="the list of people"
          testid="admin-audit-facets-error"
          @retry="refreshFacets"
        />
        <span v-if="facets?.truncated" class="text-[11px] text-carbon-3" data-testid="admin-audit-facets-truncated">
          The list of people is shortened to the first 500.
        </span>
      </template>

      <template #row="{ row }">
        <tr
          v-if="asAuditEvent(row)"
          :data-testid="`admin-audit-row-${asAuditEvent(row).id}`"
          class="hover:bg-brand-harmony-sheer/30 cursor-pointer"
          :class="selectedId === asAuditEvent(row).id ? 'bg-brand-harmony-sheer/40' : ''"
          tabindex="0"
          role="button"
          :aria-label="describe(asAuditEvent(row)).line"
          @click="openRow(asAuditEvent(row).id)"
          @keydown.enter.prevent="openRow(asAuditEvent(row).id)"
          @keydown.space.prevent="openRow(asAuditEvent(row).id)"
        >
          <td class="px-5 py-3 text-sm text-carbon-2 whitespace-nowrap align-top w-[190px]">{{ fmtTs(asAuditEvent(row).tsRecorded) }}</td>
          <td class="px-5 py-3 text-sm text-carbon break-words" :data-testid="`admin-audit-line-${asAuditEvent(row).id}`">
            <template v-if="lead(asAuditEvent(row))">
              <span :title="asAuditEvent(row).actorEmail ?? undefined" class="font-semibold">{{ lead(asAuditEvent(row))!.name }}</span>{{ lead(asAuditEvent(row))!.rest }}
            </template>
            <template v-else>{{ describe(asAuditEvent(row)).line }}</template>
            <span
              v-if="asAuditEvent(row).impersonatorOid"
              class="ml-1 text-[11px] font-semibold text-brand-hunger"
              :title="`Done by admin ${asAuditEvent(row).impersonatorOid} acting as this persona`"
              :data-testid="`admin-audit-impersonated-${asAuditEvent(row).id}`"
            >(via persona override)</span>
          </td>
          <td class="px-5 py-3 text-sm align-top w-[170px]">
            <UiBadge kind="vision">{{ describe(asAuditEvent(row)).area ?? 'Other' }}</UiBadge>
          </td>
        </tr>
      </template>
    </AdminDataTable>

    <div v-if="cursors.length > 0 || data?.nextCursor" class="mt-4 flex items-center justify-end gap-3">
      <UiButton kind="ghost" size="sm" :disabled="cursors.length === 0" @click="prevPage">← Prev</UiButton>
      <span class="text-xs text-carbon-3">
        {{ offset + 1 }}–{{ offset + (data?.events.length ?? 0) }} of {{ totalText }}
      </span>
      <UiButton kind="ghost" size="sm" :disabled="!data?.nextCursor || status === 'idle' || status === 'pending'" @click="nextPage">Next →</UiButton>
    </div>

    <aside
      v-if="selected"
      ref="panelEl"
      class="fixed top-0 right-0 bottom-0 z-40 w-full max-w-[460px] bg-white border-l border-calm-2 shadow-xl overflow-y-auto p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Audit entry"
      data-testid="admin-audit-panel"
    >
      <div class="flex items-start justify-between gap-4">
        <h2 class="text-base font-bold text-carbon" :data-testid="`admin-audit-panel-line-${selected.id}`">{{ describe(selected).line }}</h2>
        <button ref="closeBtn" type="button" class="text-sm text-carbon-2 underline shrink-0" data-testid="admin-audit-panel-close" @click="closePanel">Close</button>
      </div>
      <dl class="mt-4 grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 text-sm">
        <dt class="text-carbon-3">When</dt>
        <dd class="text-carbon">{{ fmtInstant(selected.tsRecorded, viewerZone, { seconds: true }) }}</dd>
        <dt class="text-carbon-3">Done by</dt>
        <dd class="text-carbon" data-testid="admin-audit-panel-actor">
          <template v-if="selected.automatic">Automatic: {{ auditCauseLabel(selected.actorSystem) }}</template>
          <template v-else>
            {{ selected.actorName ?? selected.actorEmail ?? auditCauseLabel(selected.actorSystem) }}
            <span v-if="selected.actorName && selected.actorEmail" class="text-carbon-3"> · {{ selected.actorEmail }}</span>
          </template>
        </dd>
        <template v-if="selected.subjectName">
          <dt class="text-carbon-3">About</dt>
          <dd class="text-carbon">{{ selected.subjectName }}</dd>
        </template>
        <dt class="text-carbon-3">Kind</dt>
        <dd class="text-carbon">{{ auditEventLabel(selected.eventType) }}</dd>
      </dl>
      <p v-if="selected.impersonatorOid" class="mt-3 text-xs text-carbon" :data-testid="`admin-audit-impersonator-${selected.id}`">
        Acting admin (persona override): <span class="font-mono">{{ selected.impersonatorOid }}</span>
      </p>

      <section v-if="selectedFields?.changes.length" class="mt-6" data-testid="admin-audit-changes">
        <h3 class="text-[11px] uppercase tracking-[1.2px] text-carbon-3 font-bold mb-2">What changed</h3>
        <table class="w-full text-sm table-fixed">
          <thead>
            <tr class="text-left text-carbon-3 text-xs"><th scope="col" class="py-1 w-[34%]">Field</th><th scope="col" class="py-1">Before</th><th scope="col" class="py-1">After</th></tr>
          </thead>
          <tbody class="divide-y divide-calm-2">
            <tr v-for="c in selectedFields.changes" :key="c.label">
              <td class="py-1.5 pr-2 text-carbon-2 break-words">{{ c.label }}</td>
              <td class="py-1.5 pr-2 text-carbon break-words">{{ c.before }}</td>
              <td class="py-1.5 text-carbon break-words">{{ c.after }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="selectedFields?.details.length" class="mt-6" data-testid="admin-audit-details">
        <h3 class="text-[11px] uppercase tracking-[1.2px] text-carbon-3 font-bold mb-2">Details</h3>
        <dl class="grid grid-cols-[130px_1fr] gap-x-3 gap-y-1.5 text-sm">
          <template v-for="f in selectedFields.details" :key="f.label">
            <dt class="text-carbon-2 break-words">{{ f.label }}</dt>
            <dd class="text-carbon break-words">{{ f.value }}</dd>
          </template>
        </dl>
      </section>

      <div class="mt-6">
        <button type="button" class="text-sm text-carbon-2 underline" :aria-expanded="showRaw" data-testid="admin-audit-raw-toggle" @click="showRaw = !showRaw">
          {{ showRaw ? 'Hide' : 'Show' }} the raw record (for support)
        </button>
        <pre
          v-if="showRaw"
          class="mt-2 text-xs text-carbon font-mono whitespace-pre-wrap break-all bg-white border border-calm-2 rounded p-3 overflow-auto max-h-96"
          data-testid="admin-audit-raw"
        >{{ JSON.stringify(selected.payload, null, 2) }}</pre>
      </div>
    </aside>
  </div>
  <div v-else class="max-w-[1600px] mx-auto px-10 py-16 text-center" data-admin-page="/admin/audit">
    <div class="text-lg font-bold text-carbon">Admin access required.</div>
  </div>
</template>
