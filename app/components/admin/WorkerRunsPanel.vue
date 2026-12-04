<script setup lang="ts">
import { blankIfEmpty } from '#shared/admin/names'
import { computed, onMounted, ref } from 'vue'
import { fmtDurationMs, fmtInstant } from '../../composables/useFormat'
import type { WorkerRunDetailData } from './WorkerRunDetail.vue'
import { useViewerZone } from '../../composables/useViewerZone'

const { timeZone: viewerZone } = useViewerZone()

interface WorkerRunRow {
  id: string
  worker: string
  status: string
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  hasError: boolean
  warnings: string[]
}

const props = withDefaults(defineProps<{
  worker: string
  limit?: number
  canOpenDetail?: boolean
}>(), { limit: 30, canOpenDetail: true })

const runs = ref<WorkerRunRow[] | null>(null)
const listError = ref<unknown>(null)
const listPending = ref(false)

async function loadRuns() {
  listPending.value = true
  listError.value = null
  try {
    const res = await $fetch<{ runs: WorkerRunRow[] }>('/api/v1/admin/worker-runs', {
      query: { worker: props.worker, limit: props.limit },
    })
    runs.value = res.runs
  } catch (e) {
    listError.value = e
  } finally {
    listPending.value = false
  }
}
onMounted(loadRuns)

const slowestRunId = computed<string | null>(() => {
  let best: WorkerRunRow | null = null
  for (const r of runs.value ?? []) {
    if (r.durationMs === null) continue
    if (best === null || r.durationMs > (best.durationMs ?? -1)) best = r
  }
  return best?.id ?? null
})

type BadgeKind = 'rag-green' | 'rag-red' | 'rag-amber' | 'neutral'
function statusKind(s: string): BadgeKind {
  if (s === 'success') return 'rag-green'
  if (s === 'failure') return 'rag-red'
  if (s === 'running') return 'rag-amber'
  return 'neutral'
}
function fmtStamp(iso: string | null): string {
  return blankIfEmpty(fmtInstant(iso, viewerZone.value))
}
function msTitle(ms: number | null): string {
  return ms === null ? 'No duration recorded for this run' : `${ms.toLocaleString('en-US')} ms`
}

const openRunId = ref<string | null>(null)
const detail = ref<WorkerRunDetailData | null>(null)
const detailPending = ref(false)
const detailError = ref<string | null>(null)

async function openRun(id: string) {
  if (openRunId.value === id) {
    openRunId.value = null
    detail.value = null
    return
  }
  const reqId = id
  openRunId.value = id
  detail.value = null
  detailError.value = null
  detailPending.value = true
  try {
    const d = await $fetch<WorkerRunDetailData>(`/api/v1/admin/worker-runs/${id}`)
    if (openRunId.value !== reqId) return
    detail.value = d
  } catch {
    if (openRunId.value !== reqId) return
    detailError.value = 'Failed to load run detail (it may have been cleaned up).'
  } finally {
    if (openRunId.value === reqId) detailPending.value = false
  }
}
</script>

<template>
  <div
    class="mt-2 border-t border-calm-2 pt-3"
    data-testid="worker-runs-panel"
    :aria-busy="listPending && runs === null ? 'true' : undefined"
  >
    <UiFetchErrorBanner :error="listError" label="this worker's recent runs" @retry="loadRuns()" />

    <p v-if="listError === null && runs === null" class="text-xs text-carbon-3 italic">
      Loading recent runs…
    </p>
    <p v-else-if="runs && runs.length === 0" class="text-xs text-carbon-3 italic">
      No runs recorded for this worker.
    </p>
    <ul v-else-if="runs" class="divide-y divide-calm-2">
      <li v-for="r in runs" :key="r.id" :data-testid="`worker-run-${r.id}`">
        <button
          type="button"
          class="w-full flex items-center justify-between gap-3 py-1.5 text-left cursor-pointer disabled:cursor-default"
          :aria-expanded="openRunId === r.id"
          :disabled="!props.canOpenDetail"
          @click="openRun(r.id)"
        >
          <span class="flex items-center gap-2 min-w-0">
            <UiBadge :kind="statusKind(r.status)">{{ r.status }}</UiBadge>
            <span class="text-[11px] text-carbon-3 truncate">{{ fmtStamp(r.startedAt) }}</span>
            <UiBadge v-if="r.hasError && r.status !== 'failure'" kind="rag-red">error</UiBadge>
            <UiBadge v-if="r.warnings.length" kind="rag-amber">
              {{ r.warnings.length }} warning{{ r.warnings.length === 1 ? '' : 's' }}
            </UiBadge>
          </span>
          <span class="flex items-center gap-2 shrink-0">
            <UiBadge
              v-if="r.id === slowestRunId"
              kind="vision"
              title="Slowest of the runs listed here"
              data-testid="worker-run-slowest"
            >
              slowest
            </UiBadge>
            <span class="font-mono text-xs text-carbon-2" :title="msTitle(r.durationMs)">
              {{ blankIfEmpty(fmtDurationMs(r.durationMs)) }}
            </span>
          </span>
        </button>

        <div v-if="openRunId === r.id" :data-testid="`worker-run-detail-${r.id}`">
          <p v-if="detailPending" class="text-xs text-carbon-3 italic pb-3">Loading…</p>
          <p v-else-if="detailError" class="text-xs text-brand-hunger pb-3">{{ detailError }}</p>
          <AdminWorkerRunDetail v-else-if="detail" :run="detail" />
        </div>
      </li>
    </ul>
  </div>
</template>
