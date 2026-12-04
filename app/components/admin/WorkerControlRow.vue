<script setup lang="ts">
import { computed } from 'vue'
import { workerLabel, scheduleInWords } from '#shared/workers/worker-labels'
import { UNSCHEDULED_FALLBACK_SENTENCE } from '#shared/workers/unscheduled'

export interface WorkerControlRowData {
  name: string
  scheduled: boolean
  unscheduledReason: string | null
  recommendedCron: string | null
  enabled: boolean
  reason: string | null
}

export interface WorkerDutyCycleSummary {
  runs: number
  p50Ms: number | null
  maxMs: number | null
  busyMs: number
}

function fmtMs(ms: number | null): string {
  if (ms == null) return 'None'
  const total = Math.round(ms / 1000)
  if (total < 60) return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${total}s`
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const props = withDefaults(
  defineProps<{
    worker: WorkerControlRowData
    busy?: boolean
    runsOpen?: boolean
    canToggle?: boolean
    summary?: WorkerDutyCycleSummary | null
  }>(),
  { busy: false, runsOpen: false, canToggle: true, summary: null },
)
defineEmits<{ toggle: [], 'toggle-runs': [] }>()

const label = computed(() => workerLabel(props.worker.name))
const scheduleText = computed(() => scheduleInWords(props.worker.recommendedCron))
</script>

<template>
  <li
    class="py-2"
    :data-testid="`admin-worker-toggle-${worker.name}`"
  >
    <div class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <UiBadge
            v-if="worker.scheduled"
            :kind="worker.enabled ? 'harmony' : 'hunger'"
            data-testid="worker-state-badge"
          >
            {{ worker.enabled ? 'On' : 'Off' }}
          </UiBadge>
          <UiBadge v-else kind="vision" data-testid="worker-unscheduled-badge">Not scheduled</UiBadge>
          <span class="text-sm font-semibold text-carbon truncate" data-testid="worker-title">{{ label?.title ?? worker.name }}</span>
          <span
            v-if="worker.scheduled && worker.recommendedCron"
            class="text-[11px] text-carbon-3"
            :title="worker.recommendedCron"
            data-testid="worker-cron"
          >{{ scheduleText }}</span>
          <span class="font-mono text-[10px] text-carbon-3" data-testid="worker-code-name">{{ worker.name }}</span>
        </div>
        <p v-if="label" class="text-xs text-carbon-2 mt-0.5 max-w-3xl" data-testid="worker-summary">{{ label.summary }}</p>
        <p v-if="!worker.scheduled" class="text-[11px] text-carbon-3 mt-0.5">
          {{ worker.unscheduledReason ?? UNSCHEDULED_FALLBACK_SENTENCE }}
        </p>
        <p v-if="worker.scheduled && !worker.enabled && worker.reason" class="text-[11px] text-carbon-2 mt-0.5" data-testid="worker-off-reason">
          {{ worker.reason }}
        </p>
      </div>
      <div class="flex items-center gap-4 shrink-0">
        <div
          class="hidden sm:flex items-center gap-3 text-[11px] font-mono text-carbon-3"
          data-testid="worker-duty-cycle"
        >
          <span
            class="w-16 text-right whitespace-nowrap"
            title="Completed runs started in the trailing 24 h"
            data-testid="worker-runs-24h"
          >{{ summary ? `${summary.runs} run${summary.runs === 1 ? '' : 's'}` : 'No runs' }}</span>
          <span
            class="w-28 text-right whitespace-nowrap"
            title="Median run duration over the trailing 24 h"
            data-testid="worker-p50-24h"
          >{{ summary ? `typical ${fmtMs(summary.p50Ms)}` : '' }}</span>
          <span
            class="w-28 text-right whitespace-nowrap"
            title="Slowest single run over the trailing 24 h"
            data-testid="worker-max-24h"
          >{{ summary ? `slowest ${fmtMs(summary.maxMs)}` : '' }}</span>
          <span
            class="w-28 text-right whitespace-nowrap"
            title="Total time spent running over the last 24 hours"
            data-testid="worker-busy-24h"
          >{{ summary ? `${fmtMs(summary.busyMs)} in total` : '' }}</span>
        </div>
        <button
          type="button"
          class="text-[11px] font-bold text-brand-vision-ink hover:underline whitespace-nowrap cursor-pointer"
          :aria-expanded="runsOpen"
          data-testid="worker-runs-toggle"
          @click="$emit('toggle-runs')"
        >
          {{ runsOpen ? 'Hide runs' : 'Recent runs' }}
        </button>
        <UiButton
          v-if="worker.scheduled && canToggle"
          :kind="worker.enabled ? 'secondary' : 'primary'"
          size="sm"
          :disabled="busy"
          data-testid="worker-toggle-button"
          @click="$emit('toggle')"
        >
          {{ busy ? '…' : worker.enabled ? 'Disable' : 'Enable' }}
        </UiButton>
      </div>
    </div>
    <slot v-if="runsOpen" name="runs" />
  </li>
</template>
