<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useBusyAfterMount } from '../../composables/useBusyAfterMount'
import type { ProviderRetentionData } from '../../components/admin/ProviderRetentionCard.vue'
import type { PersonalRemovalData } from '../../components/admin/PersonalRemovalCard.vue'
import { workerLabel } from '#shared/workers/worker-labels'
import { retentionCheckFailed, retentionCheckNote, retentionCheckOutcome, retentionCheckStarted, retentionCheckWindowOver, type RetentionCheckNote, type RetentionLastRun, type RetentionCheckResult } from '../../utils/retention-check-note'

definePageMeta({ layout: 'admin', middleware: 'admin' })
useHead({ title: 'Worker controls · TokenScope' })

const { session } = useSession()

const isAdmin = computed(() => {
  const r = session.value?.role
  return r === 'admin' || r === 'platform-admin'
})

const canToggle = computed(() => {
  const r = session.value?.role
  return r === 'platform-admin'
})

interface WorkerEnablementRow {
  name: string
  recommendedCron: string | null
  scheduled: boolean
  unscheduledReason: string | null
  enabled: boolean
  reason: string | null
  explicit: boolean
}

const {
  data: enablementData,
  error: enablementError,
  refresh: refreshEnablement,
  pending: enablementLoading,
} = useLazyFetch<{ workers: WorkerEnablementRow[] } | null>('/api/v1/admin/workers/enablement', {
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})
const enablementPending = useBusyAfterMount(enablementLoading)

const {
  data: summaryData,
  error: summaryError,
  refresh: refreshSummary,
} = useLazyFetch<{ summary: WorkerRunSummary[] } | null>('/api/v1/admin/worker-runs', {
  query: { summary: '24h' },
  server: false,
  default: () => null,
  immediate: isAdmin.value,
})

interface WorkerRunSummary {
  workerName: string
  runs: number
  p50Ms: number | null
  maxMs: number | null
  busyMs: number
}

const summaryByWorker = computed(
  () => new Map((summaryData.value?.summary ?? []).map((s) => [s.workerName, s])),
)

const isPlatformAdmin = computed(() => session.value?.role === 'platform-admin')
const {
  data: retentionData,
  error: retentionError,
  refresh: refreshRetention,
} = useLazyFetch<ProviderRetentionData | null>('/api/v1/admin/provider-retention', {
  server: false,
  default: () => null,
  immediate: isPlatformAdmin.value,
})

const {
  data: personalRemovalData,
  error: personalRemovalError,
  refresh: refreshPersonalRemoval,
} = useLazyFetch<PersonalRemovalData | null>('/api/v1/admin/personal-removal', {
  server: false,
  default: () => null,
  immediate: isPlatformAdmin.value,
})

const checkingRetention = ref(false)
const retentionCheckNoteShown = ref<RetentionCheckNote | null>(null)
async function checkRetention() {
  if (checkingRetention.value) return
  checkingRetention.value = true
  retentionCheckNoteShown.value = null
  try {
    const out = await $fetch<{ result?: RetentionCheckResult; started?: boolean; runId?: string | null }>(
      '/api/v1/admin/provider-retention/check',
      { method: 'POST', timeout: POST_TIMEOUT_MS },
    )
    if (out.started) {
      retentionCheckNoteShown.value = retentionCheckStarted()
      const until = Date.now() + CHECK_DEADLINE_MS
      while (Date.now() < until && !leftPage) {
        await new Promise((r) => setTimeout(r, RETENTION_POLL_MS))
        if (leftPage) return
        const [, run] = await Promise.all([readRetentionBounded(), readRunBounded(out.runId ?? null)])
        const ended = retentionCheckOutcome(out.runId ?? null, run)
        if (ended) {
          retentionCheckNoteShown.value = ended
          return
        }
      }
      retentionCheckNoteShown.value = retentionCheckWindowOver()
    } else if (out.result) {
      retentionCheckNoteShown.value = retentionCheckNote(out.result)
    }
  } catch (e: unknown) {
    retentionCheckNoteShown.value = retentionCheckFailed((e as { statusCode?: number })?.statusCode)
  } finally {
    checkingRetention.value = false
    if (!leftPage) void readRetentionBounded()
  }
}
function readRunBounded(id: string | null): Promise<RetentionLastRun | null> {
  if (!id) return Promise.resolve(null)
  return Promise.race([
    $fetch<RetentionLastRun>(`/api/v1/admin/worker-runs/${encodeURIComponent(id)}`, { timeout: RETENTION_POLL_MS }).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), RETENTION_POLL_MS)),
  ])
}
function readRetentionBounded(): Promise<unknown> {
  return Promise.race([refreshRetention().catch(() => {}), new Promise((r) => setTimeout(r, RETENTION_POLL_MS))])
}
const CHECK_DEADLINE_MS = 160_000
const RETENTION_POLL_MS = 10_000
const POST_TIMEOUT_MS = 30_000
let leftPage = false
onBeforeUnmount(() => {
  leftPage = true
})

async function refreshAll() {
  await Promise.all([refreshEnablement(), refreshSummary(), refreshRetention(), refreshPersonalRemoval()])
}

const openRunsWorker = ref<string | null>(null)
function toggleRuns(name: string) {
  openRunsWorker.value = openRunsWorker.value === name ? null : name
}

const togglingWorker = ref<string | null>(null)
async function toggleWorker(w: WorkerEnablementRow) {
  const turningOff = w.enabled
  const reason = turningOff
    ? (globalThis.prompt(`Turn off "${workerLabel(w.name)?.title ?? w.name}"? Give a reason (it is recorded):`) ?? '').trim()
    : ''
  if (turningOff && !reason) return
  togglingWorker.value = w.name
  try {
    await $fetch('/api/v1/admin/workers/enablement', {
      method: 'PUT',
      body: { workerName: w.name, enabled: !w.enabled, ...(turningOff ? { reason } : {}) },
    })
    await refreshEnablement()
  } finally {
    togglingWorker.value = null
  }
}
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20 flex flex-col gap-4" data-admin-page="/admin/workers">
    <UiPageHead eyebrow="Operations" title="Worker controls">
      <template #actions>
        <UiButton
          kind="secondary"
          size="sm"
          :disabled="enablementPending"
          data-testid="worker-controls-refresh"
          @click="refreshAll()"
        >
          {{ enablementPending ? 'Loading…' : 'Refresh' }}
        </UiButton>
      </template>
    </UiPageHead>
    <p class="-mt-4 text-xs text-carbon-3 max-w-2xl">
      Each worker does one job on a schedule. Turn one off without a deploy and it stops from its next run.
      Turning one off is recorded and needs a reason. A worker that is off still logs a "skipped" run, so it never looks like a silent gap.
      To see whether the workers are succeeding, open
      <NuxtLink to="/admin/diagnostics" class="text-brand-harmony underline">Health</NuxtLink>.
      <span class="font-bold">Recent runs</span> on a row shows that worker's history and what each run recorded.
    </p>

    <UiCard accent="vision" data-testid="admin-worker-enablement">
      <p
        v-if="summaryError"
        class="mb-2 text-xs text-rag-amber"
        data-testid="worker-summary-error"
      >
        24 h run summary unavailable ({{ summaryError.statusCode ?? 'fetch failed' }}) — the
        columns below show only enablement state.
      </p>
      <UiFetchErrorBanner v-if="enablementError" :error="enablementError" label="worker controls" @retry="refreshEnablement" />
      <AdminPageSkeleton v-else-if="enablementData == null" :rows="6" :toolbar="false" />
      <ul v-else-if="enablementData.workers.length" class="divide-y divide-calm-2">
        <AdminWorkerControlRow
          v-for="w in enablementData.workers"
          :key="w.name"
          :worker="w"
          :busy="togglingWorker === w.name"
          :can-toggle="canToggle"
          :summary="summaryByWorker.get(w.name) ?? null"
          :runs-open="openRunsWorker === w.name"
          @toggle="toggleWorker(w)"
          @toggle-runs="toggleRuns(w.name)"
        >
          <template #runs>
            <AdminWorkerRunsPanel :worker="w.name" :can-open-detail="canToggle" />
          </template>
        </AdminWorkerControlRow>
      </ul>
      <p v-else class="text-sm text-carbon-3 italic">
        No workers registered. This is a bootstrap state, not a healthy one.
      </p>
    </UiCard>

    <UiCard v-if="isPlatformAdmin" accent="vision" data-testid="admin-provider-retention-card">
      <h2 class="text-sm font-bold text-carbon mb-2">Provider data retention</h2>
      <AdminProviderRetentionCard
        v-if="retentionData"
        :data="retentionData"
        :checking="checkingRetention"
        @check="checkRetention()"
      />
      <p v-else-if="retentionError" class="text-sm text-rag-red" role="alert" data-testid="provider-retention-error">
        Could not load the retention status ({{ retentionError.statusCode ?? 'no answer' }}). Use Refresh to try again.
      </p>
      <p v-else class="text-sm text-carbon-3 italic">Loading…</p>
      <p
        v-if="retentionCheckNoteShown"
        class="text-xs mt-2"
        :class="retentionCheckNoteShown.ok ? 'text-carbon-3' : 'text-rag-red'"
        role="status"
        data-testid="provider-retention-check-note"
      >
        {{ retentionCheckNoteShown.text }}
      </p>
    </UiCard>
    <UiCard v-if="isPlatformAdmin" accent="vision" data-testid="admin-personal-removal-card">
      <h2 class="text-sm font-bold text-carbon mb-2">Personal fields of long-gone people</h2>
      <AdminPersonalRemovalCard v-if="personalRemovalData" :data="personalRemovalData" />
      <p v-else-if="personalRemovalError" class="text-sm text-rag-red" role="alert" data-testid="personal-removal-error">
        Could not load the removal status ({{ personalRemovalError.statusCode ?? 'no answer' }}). Use Refresh to try again.
      </p>
      <p v-else class="text-sm text-carbon-3 italic">Loading…</p>
    </UiCard>
  </div>
</template>
