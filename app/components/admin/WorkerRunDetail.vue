<script setup lang="ts">
import { computed, ref } from 'vue'
import { buildRunRecord, zeroLine } from '#shared/workers/run-record'
import { fmtDurationMs, fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { blankIfEmpty } from '#shared/admin/names'

const { timeZone: viewerZone } = useViewerZone()

export interface WorkerRunDetailData {
  id: string
  worker: string
  status: string
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  rowsAffected?: number | null
  error: string | null
  result: unknown
  warnings: string[]
}

export interface RunConditionEntry {
  severity: string
  count?: number
  reason?: string
  correlationId?: string
}

const props = defineProps<{ run: WorkerRunDetailData }>()

const NONE_WORD = 'None'

function isConditionEntry(v: unknown): v is RunConditionEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const e = v as Record<string, unknown>
  if (typeof e.severity !== 'string') return false
  if (e.reason !== undefined && typeof e.reason !== 'string') return false
  if (e.correlationId !== undefined && typeof e.correlationId !== 'string') return false
  if (e.count !== undefined && typeof e.count !== 'number') return false
  return true
}

function toJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? String(v)
  } catch {
    return String(v)
  }
}

const resultObject = computed<Record<string, unknown> | null>(() => {
  const r = props.run.result
  return r !== null && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : null
})

const conditionRows = computed<{ key: string, entry: RunConditionEntry }[] | null>(() => {
  const c = resultObject.value?.conditions
  if (c === null || c === undefined || typeof c !== 'object' || Array.isArray(c)) return null
  const entries = Object.entries(c as Record<string, unknown>)
  if (!entries.every(([, v]) => isConditionEntry(v))) return null
  return entries.map(([key, v]) => ({ key, entry: v as RunConditionEntry }))
})

const showKeys = ref(false)

const record = computed(() =>
  buildRunRecord(resultObject.value ?? {}, new Set(conditionRows.value !== null ? ['conditions'] : [])),
)
const zerosText = computed(() => zeroLine(record.value.zeros))
const hasRecord = computed(
  () => record.value.sections.length > 0 || record.value.zeros.length > 0 || record.value.complex.length > 0,
)

type BadgeKind = 'rag-green' | 'rag-red' | 'rag-amber' | 'neutral'
function severityKind(s: string): BadgeKind {
  if (s === 'critical') return 'rag-red'
  if (s === 'warning') return 'rag-amber'
  return 'neutral'
}

const durationLabel = computed(() => {
  const ms = props.run.durationMs
  if (ms === null) return NONE_WORD
  return ms >= 1000 ? `${fmtDurationMs(ms)} (${ms.toLocaleString('en-US')} ms)` : fmtDurationMs(ms)
})

function fmtStamp(iso: string | null): string {
  return blankIfEmpty(fmtInstant(iso, viewerZone.value))
}

const hasResult = computed(
  () => conditionRows.value !== null
    || hasRecord.value
    || (props.run.result !== null && resultObject.value === null),
)
</script>

<template>
  <div class="pb-3 pl-1 text-sm" data-testid="worker-run-detail">
    <dl class="flex flex-wrap gap-x-6 gap-y-1 text-xs text-carbon-3 mb-3">
      <div class="flex gap-1.5">
        <dt>Duration</dt>
        <dd class="font-mono font-bold text-carbon" data-testid="worker-run-duration">{{ durationLabel }}</dd>
      </div>
      <div class="flex gap-1.5">
        <dt>Started</dt>
        <dd class="text-carbon-2">{{ fmtStamp(run.startedAt) }}</dd>
      </div>
      <div class="flex gap-1.5">
        <dt>Finished</dt>
        <dd class="text-carbon-2">{{ fmtStamp(run.finishedAt) }}</dd>
      </div>
      <div v-if="run.rowsAffected !== null && run.rowsAffected !== undefined" class="flex gap-1.5">
        <dt>Rows</dt>
        <dd class="text-carbon-2">{{ run.rowsAffected }}</dd>
      </div>
    </dl>

    <div v-if="run.warnings.length" class="mb-3" data-testid="worker-run-warnings">
      <div class="text-[11px] uppercase font-bold text-carbon-3 mb-1">Warnings</div>
      <ul class="list-disc list-inside text-brand-hunger text-xs">
        <li v-for="(w, i) in run.warnings" :key="i">{{ w }}</li>
      </ul>
    </div>

    <div
      v-if="run.error"
      class="mb-3 font-mono text-xs text-brand-hunger break-all"
      data-testid="worker-run-error"
    >{{ run.error }}</div>

    <div v-if="conditionRows && conditionRows.length" class="mb-3 overflow-x-auto">
      <div class="text-[11px] uppercase font-bold text-carbon-3 mb-1">Conditions observed</div>
      <table class="w-full text-xs border-collapse" data-testid="worker-run-conditions">
        <thead>
          <tr class="text-left text-carbon-3">
            <th scope="col" class="font-bold py-1 pr-4">Condition</th>
            <th scope="col" class="font-bold py-1 pr-4">Severity</th>
            <th scope="col" class="font-bold py-1 pr-4">Reason</th>
            <th scope="col" class="font-bold py-1 text-right">Count</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="c in conditionRows" :key="c.key">
            <tr class="border-t border-calm-2" :data-testid="`worker-run-condition-${c.key}`">
              <td class="font-mono text-carbon py-1 pr-4 align-top">{{ c.key }}</td>
              <td class="py-1 pr-4 align-top">
                <UiBadge :kind="severityKind(c.entry.severity)">{{ c.entry.severity }}</UiBadge>
              </td>
              <td class="font-mono text-carbon-2 py-1 pr-4 align-top">{{ c.entry.reason ?? NONE_WORD }}</td>
              <td class="font-mono text-carbon-2 py-1 text-right align-top">{{ c.entry.count ?? NONE_WORD }}</td>
            </tr>
            <tr v-if="c.entry.correlationId" :data-testid="`worker-run-correlation-${c.key}`">
              <td colspan="4" class="pb-1 pl-1 text-[11px] text-carbon-3">
                correlation id
                <code class="font-mono text-carbon-2 select-all break-all ml-1">{{ c.entry.correlationId }}</code>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p
      v-else-if="conditionRows"
      class="mb-3 text-xs text-carbon-3 italic"
      data-testid="worker-run-conditions-empty"
    >
      No conditions raised on this run.
    </p>

    <div v-if="hasRecord" class="mb-2 flex justify-end">
      <button
        type="button"
        class="text-[11px] font-bold text-brand-vision-ink hover:underline cursor-pointer"
        :aria-pressed="showKeys"
        data-testid="worker-run-show-keys"
        @click="showKeys = !showKeys"
      >
        {{ showKeys ? 'Hide field names' : 'Show field names' }}
      </button>
    </div>
    <div v-if="record.sections.length" class="space-y-3" data-testid="worker-run-result-scalars">
      <section v-for="sec in record.sections" :key="sec.group" :data-testid="`worker-run-group-${sec.group}`">
        <div class="text-[11px] uppercase font-bold text-carbon-3 mb-1">{{ sec.group }}</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1">
          <div
            v-for="row in sec.rows"
            :key="row.key + row.label"
            class="flex items-center justify-between gap-2 border-b border-calm-2 py-1"
          >
            <span class="text-carbon-2 text-xs">
              {{ row.label }}
              <span v-if="showKeys && row.label !== row.key" class="ml-1 font-mono text-[10px] text-carbon-3">{{ row.key }}</span>
            </span>
            <span class="text-carbon text-xs font-bold tabular-nums text-right">{{ row.value }}</span>
          </div>
        </div>
      </section>
    </div>
    <p v-if="zerosText" class="mt-2 text-xs text-carbon-3" data-testid="worker-run-zeros">
      {{ zerosText }}
      <span v-if="showKeys" class="font-mono text-[10px]">({{ record.zeros.map((z) => z.key).join(', ') }})</span>
    </p>
    <div v-for="c in record.complex" :key="c.key + c.label" class="mt-2" data-testid="worker-run-result-json">
      <div class="text-[11px] uppercase font-bold text-carbon-3 mb-1">
        {{ c.label }}
        <span v-if="showKeys && c.label !== c.key" class="ml-1 font-mono normal-case text-[10px]">{{ c.key }}</span>
      </div>
      <pre class="overflow-x-auto rounded-md bg-calm-1 text-[11px] leading-relaxed font-mono px-3 py-2 text-carbon-2">{{ c.json }}</pre>
    </div>
    <pre
      v-if="run.result !== null && resultObject === null"
      class="overflow-x-auto rounded-md bg-calm-1 text-[11px] leading-relaxed font-mono px-3 py-2 text-carbon-2"
      data-testid="worker-run-result-raw"
    >{{ toJson(run.result) }}</pre>

    <p
      v-if="!hasResult && !run.error"
      class="text-carbon-3 italic text-xs"
      data-testid="worker-run-result-empty"
    >
      No per-run result recorded.
    </p>
  </div>
</template>
