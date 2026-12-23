<script setup lang="ts">
import { computed, ref } from 'vue'
import { sumAmounts, toolAmount } from './tool-amount'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { modelBucketNote } from '#shared/reports/model-attribution'
import { ECON_MIN_SESSIONS } from '#shared/usage/session-economics'
import type { ByToolDay, ToolDetail } from '#shared/usage/by-tool'

const props = defineProps<{ detail: ToolDetail; label: string }>()
const noteOf = (key: string): string | null => (key.startsWith('__') ? modelBucketNote(key) : null)

const NEWEST = 4
const allDays = ref(false)
const shown = computed(() => (allDays.value ? props.detail.days : props.detail.days.slice(0, NEWEST)))
const earlier = computed(() => (allDays.value ? [] : props.detail.days.slice(NEWEST)))
const made = (d: ByToolDay): string =>
  [d.sessions ? `${d.sessions} ${d.sessions === 1 ? 'session' : 'sessions'}` : '', (d.projects ?? []).join(', ')]
    .filter(Boolean)
    .map((t) => ` · ${t}`)
    .join('')
</script>

<template>
  <div class="space-y-3 text-[13px] text-carbon" data-testid="tool-breakdown">
    <div class="grid gap-4 sm:grid-cols-2">
      <div v-if="detail.models.length || detail.sessions">
        <template v-if="detail.models.length">
          <UiEyebrow>Models</UiEyebrow>
          <ul class="mt-1" data-testid="tool-models">
            <li v-for="m in detail.models" :key="m.key" class="py-0.5">
              <div class="flex justify-between gap-3">
                <span class="min-w-0 break-words">{{ m.label }}</span>
                <span class="whitespace-nowrap" style="font-variant-numeric: tabular-nums">{{ toolAmount(m) }}</span>
              </div>
              <p v-if="noteOf(m.key)" class="text-[11px] text-carbon-3">{{ noteOf(m.key) }}</p>
            </li>
          </ul>
        </template>
        <template v-if="detail.sessions">
          <UiEyebrow class="mt-3">Sessions</UiEyebrow>
          <p class="mt-1 text-carbon-2" data-testid="tool-sessions">
            {{ detail.sessions }} session{{ detail.sessions === 1 ? '' : 's' }}.<template
              v-if="detail.sessions >= ECON_MIN_SESSIONS && detail.median_usd !== null && detail.at_least_usd === undefined"
            > Half cost {{ detail.median_usd < 0.005 ? 'under $0.01' : `about ${fmtUsd(detail.median_usd)} or less` }}.</template>
          </p>
        </template>
      </div>
      <div v-if="detail.days.length">
        <UiEyebrow>Days, newest first</UiEyebrow>
        <ul class="mt-1 max-h-[220px] overflow-y-auto" tabindex="0" :aria-label="`${label} by day, newest first`" data-testid="tool-day-list">
          <li v-for="d in shown" :key="d.day" class="flex justify-between gap-3 py-0.5">
            <span class="min-w-0 break-words">{{ fmtUtcDay(d.day) }}<span v-if="d.partial" class="text-carbon-3"> (not settled)</span>{{ made(d) }}</span>
            <span class="whitespace-nowrap" style="font-variant-numeric: tabular-nums">{{ toolAmount(d) }}</span>
          </li>
          <li v-if="earlier.length" class="flex justify-between gap-3 py-0.5">
            <button type="button" class="text-brand-harmony font-semibold hover:underline" data-testid="tool-earlier-days" @click="allDays = true">
              {{ earlier.length }} earlier {{ earlier.length === 1 ? 'day' : 'days' }}
            </button>
            <span class="whitespace-nowrap" style="font-variant-numeric: tabular-nums">{{ toolAmount(sumAmounts(earlier)) }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
