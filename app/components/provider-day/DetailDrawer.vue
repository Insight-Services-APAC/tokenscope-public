<script setup lang="ts">
import { type ComponentPublicInstance, ref, computed, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { fmtUsd, fmtTokens, clientMeta } from '../../composables/useFormat'
import { modelDisplay } from '../../composables/useModelDisplay'
import { apiErrorDetail } from '../../composables/useApiError'
import { useModalA11y } from '../../composables/useModalA11y'
import CountsTowardsParts from '../usage/CountsTowards.vue'
import {
  PROVIDER_DAY_TOKEN_LANES,
  type ProviderDayDetail,
  type ProviderDayNullModelReason,
} from '#shared/schemas/provider-day'

const props = defineProps<{
  recordId: string | null
}>()
const emit = defineEmits<{ close: [] }>()

const detail = ref<ProviderDayDetail | null>(null)
const pending = ref(false)
const error = ref<string | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const closeBtn = ref<ComponentPublicInstance | null>(null)
const titleId = 'provider-day-detail-title'

async function load(id: string) {
  pending.value = true
  error.value = null
  detail.value = null
  try {
    detail.value = await $fetch<ProviderDayDetail>(
      `/api/v1/me/unaccounted/${encodeURIComponent(id)}`,
    )
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Could not load this day’s detail.')
  } finally {
    pending.value = false
  }
}

watch(
  () => props.recordId,
  (id) => {
    if (id) void load(id)
    else {
      detail.value = null
      error.value = null
    }
  },
  { immediate: true },
)

useModalA11y({
  isOpen: () => !!props.recordId,
  dialogEl,
  firstField: closeBtn,
  onClose: () => emit('close'),
})

const NULL_MODEL_LABELS: Record<ProviderDayNullModelReason, string> = {
  'provider-reports-day-grain': 'Reported at day grain',
  'provider-carried-no-model': 'No model on the provider record',
  'awaiting-provider-detail': 'Awaiting provider detail',
  retired: 'Detail retired',
}
function modelLabel(model: string | null, reason: ProviderDayNullModelReason | null): string {
  if (model !== null) return modelDisplay(model).label
  return reason ? NULL_MODEL_LABELS[reason] : 'No model on the provider record'
}

const isRetired = computed(() => detail.value?.detail_state === 'retired')

const modelRows = computed(() =>
  (detail.value?.by_model ?? []).map((m) => ({
    key: m.model ?? `bucket:${m.null_model_reason ?? 'none'}`,
    label: modelLabel(m.model, m.null_model_reason),
    isBucket: m.model === null,
    cost: m.cost_usd == null ? null : Number(m.cost_usd),
    tokens: m.tokens,
    requests: m.requests,
  })),
)

const modelSlices = computed(() =>
  modelRows.value
    .filter((m): m is typeof m & { cost: number } => m.cost != null)
    .map((m) => ({
      label: m.label,
      value: m.cost,
      title: `${m.label} — ${fmtUsd(m.cost)}${m.tokens ? ` · ${fmtTokens(m.tokens)}` : ''}`,
    })),
)

const sliceTotal = computed(() => modelRows.value.reduce((a, m) => a + (m.cost ?? 0), 0))

const LANE_LABELS: Record<string, string> = {
  input: 'Input',
  output: 'Output',
  'cache-read': 'Cache read',
  'cache-write': 'Cache write',
}
function laneLabel(tt: string): string {
  return LANE_LABELS[tt] ?? tt
}

const laneRows = computed(() => {
  const by = new Map((detail.value?.by_token_type ?? []).map((t) => [t.token_type, t]))
  return PROVIDER_DAY_TOKEN_LANES.filter((tt) => by.has(tt)).map((tt) => ({
    key: tt,
    label: laneLabel(tt),
    tokens: by.get(tt)?.tokens ?? 0,
  }))
})
const laneMaxTokens = computed(() => Math.max(0, ...laneRows.value.map((r) => r.tokens)))

const showProviderTotal = computed(
  () =>
    detail.value?.provider_cost_usd != null &&
    detail.value.provider_cost_usd !== detail.value.unallocated_cost_usd,
)

const webSearches = computed(() => detail.value?.web_search_requests ?? 0)
</script>

<template>
  <div
    v-if="recordId"
    class="fixed inset-0 z-[60] flex justify-end bg-carbon/40"
    data-testid="provider-day-detail-drawer"
    @click.self="emit('close')"
  >
    <div
      ref="dialogEl"
      class="w-full max-w-xl h-full bg-paper shadow-2xl overflow-y-auto"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
    >
      <div class="sticky top-0 z-10 bg-white/95 backdrop-blur border-b border-calm-2 px-6 py-4 flex items-start justify-between gap-4">
        <div class="min-w-0">
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Provider-recorded day</p>
          <h2 :id="titleId" class="inline-flex items-center gap-1.5 text-lg font-bold text-carbon mt-0.5">
            <Icon v-if="detail" :name="clientMeta(detail.tool).icon" class="text-base" aria-hidden="true" />
            {{ detail ? detail.day : 'Day' }}
          </h2>
          <p v-if="detail" class="text-[11px] text-carbon-3 mt-0.5">{{ clientMeta(detail.tool).name }}</p>
        </div>
        <UiButton ref="closeBtn" kind="ghost" size="sm" data-testid="provider-day-detail-close" @click="emit('close')">Close</UiButton>
      </div>

      <div v-if="pending" class="px-6 py-16 text-center text-sm text-carbon-3" data-testid="provider-day-detail-loading">
        Loading day detail…
      </div>

      <div v-else-if="error" class="px-6 py-16 text-center" data-testid="provider-day-detail-error">
        <p class="text-sm text-rag-red">{{ error }}</p>
        <UiButton v-if="recordId" kind="ghost" size="sm" class="mt-3" @click="load(recordId)">Retry</UiButton>
      </div>

      <div v-else-if="detail" class="px-6 py-5 space-y-6">
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3" data-testid="provider-day-detail-summary">
          <div class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Unallocated</div>
            <div
              class="text-lg font-bold text-carbon mt-0.5"
              style="font-variant-numeric: tabular-nums"
              data-testid="provider-day-unallocated"
            >{{ fmtUsd(detail.unallocated_cost_usd) }}</div>
          </div>
          <div v-if="showProviderTotal" class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Provider recorded</div>
            <div
              class="text-lg font-bold text-carbon mt-0.5"
              style="font-variant-numeric: tabular-nums"
              data-testid="provider-day-provider-total"
            >{{ fmtUsd(detail.provider_cost_usd ?? 0) }}</div>
          </div>
          <div v-if="detail.tokens > 0" class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Tokens</div>
            <div class="text-lg font-bold text-carbon mt-0.5" style="font-variant-numeric: tabular-nums">{{ fmtTokens(detail.tokens) }}</div>
          </div>
          <div v-if="detail.requests > 0" class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Requests</div>
            <div
              class="text-lg font-bold text-carbon mt-0.5"
              style="font-variant-numeric: tabular-nums"
              data-testid="provider-day-requests"
            >{{ fmtTokens(detail.requests) }}</div>
          </div>
          <div v-if="webSearches > 0" class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Web searches</div>
            <div
              class="text-lg font-bold text-carbon mt-0.5"
              style="font-variant-numeric: tabular-nums"
              data-testid="provider-day-web-searches"
            >{{ fmtTokens(webSearches) }}</div>
          </div>
        </div>

        <section v-if="detail.counts_towards" class="text-xs" data-testid="provider-day-counts-towards">
          <h3 class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mb-1">Counts towards</h3>
          <CountsTowardsParts :value="detail.counts_towards" />
        </section>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <template v-if="!detail.counts_towards">
            <span
              v-if="detail.project_code"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-brand-harmony-sheer text-brand-harmony font-semibold"
            >{{ detail.project_code }}<span class="text-carbon-3 font-normal">· {{ detail.project_display_name }}</span></span>
            <span v-else class="px-2 py-0.5 rounded bg-calm/60 text-carbon-3 font-semibold">Unallocated</span>
          </template>
          <span v-if="detail.activity" class="px-2 py-0.5 rounded bg-brand-zeal-lite/60 text-carbon-2 font-medium">{{ detail.activity }}</span>
          <span v-if="detail.dismissed" class="px-2 py-0.5 rounded bg-calm-2 text-carbon-2 font-semibold">Dismissed</span>
          <span
            v-if="detail.source_count > 1"
            class="px-2 py-0.5 rounded bg-calm/60 text-carbon-2 font-semibold"
            data-testid="provider-day-source-count"
          >{{ detail.source_count }} provider orgs</span>
        </div>

        <!-- why(invariant): a day older than the archive floor keeps its amount and decision and shows the retention note where the model and token lanes were, never an empty chart. -->
        <p v-if="isRetired" class="text-xs text-carbon-3" data-testid="provider-day-detail-retired">{{ detail.detail_note }}</p>

        <section v-if="!isRetired" data-testid="provider-day-detail-models">
          <UiEyebrow>Model mix</UiEyebrow>
          <div class="mt-3">
            <ChartsDonutChart
              :slices="modelSlices"
              aria-label="Model mix by cost for this provider-recorded day"
              :center-label="fmtUsd(sliceTotal)"
              center-sub="total"
            />
          </div>
        </section>

        <section v-if="!isRetired && laneRows.length" data-testid="provider-day-detail-lanes">
          <UiEyebrow>Where the tokens went</UiEyebrow>
          <ul class="mt-3 space-y-2">
            <li v-for="l in laneRows" :key="l.key" class="text-xs">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold text-carbon-2">{{ l.label }}</span>
                <span class="text-carbon-3 shrink-0" style="font-variant-numeric: tabular-nums">{{ fmtTokens(l.tokens) }}</span>
              </div>
              <div class="mt-1 h-1.5 rounded-full bg-calm-2 overflow-hidden">
                <div
                  class="h-full rounded-full bg-brand-harmony"
                  :style="{ width: (laneMaxTokens > 0 ? (l.tokens / laneMaxTokens) * 100 : 0) + '%' }"
                />
              </div>
            </li>
          </ul>
        </section>

        <!-- why(provider): tokens come from the token rows' own aggregate, never the cost share: the two sit in disjoint rows. -->
        <section v-if="!isRetired && modelRows.length" data-testid="provider-day-detail-model-table">
          <UiEyebrow>Cost by model</UiEyebrow>
          <div class="mt-3 overflow-x-auto">
            <table class="w-full text-xs">
              <thead>
                <tr class="text-[10px] uppercase tracking-wide text-carbon-3">
                  <th scope="col" class="text-left font-bold py-1.5 pr-3">Model</th>
                  <th scope="col" class="text-right font-bold py-1.5 px-2">Tokens</th>
                  <th scope="col" class="text-right font-bold py-1.5 px-2">Requests</th>
                  <th scope="col" class="text-right font-bold py-1.5 pl-2">Cost</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-calm-2">
                <tr v-for="m in modelRows" :key="m.key" :data-testid="`provider-day-model-${m.key}`">
                  <td
                    class="py-1.5 pr-3 font-semibold whitespace-nowrap"
                    :class="m.isBucket ? 'text-carbon-3 italic' : 'text-carbon'"
                  >{{ m.label }}</td>
                  <td class="text-right py-1.5 px-2 text-carbon-2" style="font-variant-numeric: tabular-nums">
                    <span v-if="m.tokens != null">{{ fmtTokens(m.tokens) }}</span>
                    <span v-else class="text-carbon-3">—</span>
                  </td>
                  <td class="text-right py-1.5 px-2 text-carbon-2" style="font-variant-numeric: tabular-nums">
                    <span v-if="m.requests != null">{{ fmtTokens(m.requests) }}</span>
                    <span v-else class="text-carbon-3">—</span>
                  </td>
                  <td class="text-right py-1.5 pl-2 font-bold text-carbon" style="font-variant-numeric: tabular-nums">
                    <span v-if="m.cost != null">{{ fmtUsd(m.cost) }}</span>
                    <span v-else class="text-carbon-3" title="No cost row derived for this model yet">&mdash;</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
