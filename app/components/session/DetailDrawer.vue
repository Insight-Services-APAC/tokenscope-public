<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import { fmtUsd, fmtTokens, fmtProviderDayAmount, fmtTimeAgo, clientMeta } from '../../composables/useFormat'
import { modelDisplay } from '../../composables/useModelDisplay'
import { ADVISORY_INFO } from '#shared/usage/advisory-copy'
import { apiErrorDetail } from '../../composables/useApiError'
import { useModalA11y } from '../../composables/useModalA11y'
import { ECON_MIN_SESSIONS } from '#shared/usage/session-economics'
import { TOKEN_TYPES, type SessionDetail } from '#shared/schemas/usage'
import { querySourceLabel } from '#shared/usage/query-source'
import { CODEX_MIXED_MODELS, CODEX_PRICING_LABEL } from '#shared/usage/openai-surface'
import { deviceLabel } from '#shared/schemas/device-name'
import CountsTowardsParts from '../usage/CountsTowards.vue'

const props = defineProps<{
  sessionId: string | null
}>()
const emit = defineEmits<{ close: [] }>()

const detail = ref<SessionDetail | null>(null)
const fmtSessionUsd = (usd: string): string => (Number(usd) > 0 && Number(usd) < 0.005 ? 'under $0.01' : fmtUsd(usd))
const pending = ref(false)
const error = ref<string | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const closeBtn = ref<HTMLElement | null>(null)
const titleId = 'session-detail-title'

async function load(id: string) {
  pending.value = true
  error.value = null
  detail.value = null
  try {
    detail.value = await $fetch<SessionDetail>(`/api/v1/me/sessions/${encodeURIComponent(id)}`)
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Could not load this session’s detail.')
  } finally {
    pending.value = false
  }
}

watch(
  () => props.sessionId,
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
  isOpen: () => !!props.sessionId,
  dialogEl,
  firstField: closeBtn,
  onClose: () => emit('close'),
})

const durationLabel = computed(() => {
  const d = detail.value
  if (!d) return ''
  const ms = new Date(d.ts_last).getTime() - new Date(d.ts_start).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return 'single burst'
  const mins = Math.round(ms / 60000)
  if (mins < 1) return '<1 min'
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m ? `${h}h ${m}m` : `${h}h`
})

const modelMixByTokens = computed(() =>
  detail.value?.codex_pricing === 'rate-unavailable' ||
  (Number(detail.value?.tokens) > 0 && detail.value?.by_model.some((m) => m.model === CODEX_MIXED_MODELS)),
)

const modelSlices = computed(() =>
  (detail.value?.by_model ?? []).map((m) => ({
    label: modelDisplay(m.model).label,
    value: modelMixByTokens.value ? m.tokens : Number(m.cost_usd),
    title: modelMixByTokens.value
      ? `${modelDisplay(m.model).label} · ${fmtTokens(m.tokens)}`
      : `${modelDisplay(m.model).label} — ${fmtUsd(m.cost_usd)} · ${fmtTokens(m.tokens)}`,
  })),
)

const LANE_LABELS: Record<string, string> = {
  input: 'Input',
  output: 'Output',
  'cache-read': 'Cache read',
  'cache-write': 'Cache write',
}
function laneLabel(tt: string): string {
  return LANE_LABELS[tt] ?? tt
}

// why(provider): lanes carry money when the ledger recorded it or the server repriced them from the rate card.
const pricedPerLane = computed(() => {
  const p = detail.value?.lane_pricing
  return p === 'recorded' || p === 'rate-card'
})

const laneRows = computed(() => {
  const by = new Map((detail.value?.by_token_type ?? []).map((t) => [t.token_type, t]))
  return TOKEN_TYPES.map((tt) => {
    const row = by.get(tt)
    const raw = row?.cost_usd ?? null
    return {
      key: tt,
      label: laneLabel(tt),
      tokens: row?.tokens ?? 0,
      cost: raw === null ? null : Number(raw),
    }
  }).filter((r) => r.tokens > 0 || (r.cost ?? 0) > 0)
})
const laneMaxTokens = computed(() => Math.max(0, ...laneRows.value.map((r) => r.tokens)))

const matrixModels = computed(() => (detail.value?.by_model ?? []).map((m) => m.model))
const matrixLanes = computed(() =>
  TOKEN_TYPES.filter((tt) => (detail.value?.matrix ?? []).some((c) => c.token_type === tt)),
)
const matrixLookup = computed(() => {
  const map = new Map<string, { cost: number | null; tokens: number }>()
  for (const c of detail.value?.matrix ?? []) {
    map.set(`${c.model}|${c.token_type}`, {
      cost: c.cost_usd === null ? null : Number(c.cost_usd),
      tokens: c.tokens,
    })
  }
  return map
})
function cellCost(model: string, tt: string): number | null {
  return matrixLookup.value.get(`${model}|${tt}`)?.cost ?? null
}
function cellTokens(model: string, tt: string): number {
  return matrixLookup.value.get(`${model}|${tt}`)?.tokens ?? 0
}
function modelRowTotal(model: string): number {
  return Number(detail.value?.by_model.find((m) => m.model === model)?.cost_usd ?? 0)
}

const querySplit = computed(() => {
  const rows = detail.value?.by_query_source ?? []
  const total = rows.reduce((a, r) => a + Number(r.cost_usd), 0)
  const byLabel = new Map<string, { label: string; cost: number; tokens: number }>()
  for (const r of rows) {
    const label = querySourceLabel(r.query_source)
    const row = byLabel.get(label) ?? { label, cost: 0, tokens: 0 }
    row.cost += Number(r.cost_usd)
    row.tokens += r.tokens
    byLabel.set(label, row)
  }
  return [...byLabel.values()]
    .map((r) => ({ ...r, share: total > 0 ? r.cost / total : 0 }))
    .sort((a, b) => b.cost - a.cost)
})

const advisoryUsd = computed(() => Number(detail.value?.fidelity.tier2_cost_usd ?? 0))
const POSITION_WORDS = {
  'above-p90': 'This one is at or above the 90th percentile of your sessions that month.',
  'above-median': 'This one cost more than most of your sessions that month.',
  'at-or-below-median': 'This one cost no more than a typical session of yours that month.',
} as const

// why(invariant): the server says whether the session's first and last UTC days fall in different months; two cost figures differing is not evidence, since a live session grows between reads.
const spansMonths = computed(() => detail.value?.typical?.spans_months === true)

const typicalMonthLabel = computed(() => {
  const m = detail.value?.typical?.month
  return m ? new Date(`${m}-01T00:00:00Z`).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : ''
})

const hitPct = computed(() => {
  const r = detail.value?.cache.hit_ratio
  return r == null ? null : Math.round(r * 100)
})
</script>

<template>
  <div
    v-if="sessionId"
    class="fixed inset-0 z-[60] flex justify-end bg-carbon/40"
    data-testid="session-detail-drawer"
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
          <p class="text-xs font-bold uppercase tracking-[1.4px] text-brand-harmony">Session detail</p>
          <h2 :id="titleId" class="inline-flex items-center gap-1.5 text-lg font-bold text-carbon mt-0.5">
            <Icon v-if="detail" :name="clientMeta(detail.tool).icon" class="text-base" aria-hidden="true" />
            {{ detail ? clientMeta(detail.tool).name : 'Conversation' }}
            <UsageModelBadge v-if="detail" :by-model="detail.by_model" />
            <span
              v-if="detail?.backfilled"
              class="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm-2 text-carbon-2"
              title="Imported from this device's earlier history, not reported live. Its cost is advisory."
              data-testid="session-backfilled-badge"
            >backfilled</span>
          </h2>
          <p class="font-mono text-[11px] text-carbon-3 mt-0.5 truncate" :title="sessionId">{{ sessionId }}</p>
        </div>
        <UiButton ref="closeBtn" kind="ghost" size="sm" data-testid="session-detail-close" @click="emit('close')">Close</UiButton>
      </div>

      <div v-if="pending" class="px-6 py-16 text-center text-sm text-carbon-3" data-testid="session-detail-loading">
        Loading session detail…
      </div>

      <div v-else-if="error" class="px-6 py-16 text-center" data-testid="session-detail-error">
        <p class="text-sm text-rag-red">{{ error }}</p>
        <UiButton v-if="sessionId" kind="ghost" size="sm" class="mt-3" @click="load(sessionId)">Retry</UiButton>
      </div>

      <div v-else-if="detail" class="px-6 py-5 space-y-6">
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3" data-testid="session-detail-summary">
          <div class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Cost</div>
            <div class="text-lg font-bold text-carbon mt-0.5" style="font-variant-numeric: tabular-nums"><span v-if="detail.cost_note" class="text-sm" data-testid="session-detail-cost-day">priced at the day</span><template v-else>{{ detail.codex_pricing === 'rate-unavailable' ? 'not priced yet' : fmtSessionUsd(detail.cost_usd) }}</template></div>
          </div>
          <div class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Tokens</div>
            <div class="text-lg font-bold text-carbon mt-0.5" style="font-variant-numeric: tabular-nums">{{ fmtTokens(detail.tokens) }}</div>
          </div>
          <div class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Duration</div>
            <div class="text-lg font-bold text-carbon mt-0.5">{{ durationLabel }}</div>
          </div>
          <div v-if="!detail.has_codex_thread_usage" class="rounded-lg bg-white border border-calm-2 px-3 py-2.5">
            <div class="text-[10px] font-bold uppercase tracking-wide text-carbon-3">Requests</div>
            <div class="text-lg font-bold text-carbon mt-0.5" style="font-variant-numeric: tabular-nums">{{ fmtTokens(detail.record_count) }}</div>
          </div>
        </div>

        <p v-if="detail.cost_note" class="text-xs text-carbon-3 -mt-3" data-testid="session-detail-cost-note">{{ detail.cost_note }}</p>

        <section v-if="detail.typical" class="text-xs" data-testid="session-detail-typical">
          <h3 class="text-[10px] font-bold uppercase tracking-wide text-carbon-3 mb-1">Against your typical session</h3>
          <p v-if="!detail.typical.enough" class="text-carbon-2 m-0" data-testid="session-detail-typical-empty">
            Not enough sessions in {{ typicalMonthLabel }} to say what is typical yet. This needs at least {{ ECON_MIN_SESSIONS }}; you have {{ detail.typical.sessions }}.
          </p>
          <template v-else>
            <p class="text-carbon-2 m-0" data-testid="session-detail-typical-line">
              Your median session in {{ typicalMonthLabel }} cost {{ fmtSessionUsd(detail.typical.median_usd ?? '0') }} and one in ten cost {{ fmtSessionUsd(detail.typical.p90_usd ?? '0') }} or more, across {{ detail.typical.sessions }} sessions.
              <template v-if="detail.typical.position">{{ POSITION_WORDS[detail.typical.position] }}</template>
              <span v-if="spansMonths" data-testid="session-detail-typical-month-cost">
                This session ran into another month, so this compares its {{ fmtUsd(detail.typical.month_cost_usd) }} in {{ typicalMonthLabel }}, not its {{ fmtUsd(detail.cost_usd) }} in all.
              </span>
            </p>
            <p v-if="detail.typical.cache_write_dominates" class="text-carbon-2 mt-1 mb-0" data-testid="session-detail-typical-cache">
              Most of its cost is cache writes.
              <NuxtLink to="/usage/playbook#R3" class="underline">See how the cache time limit causes that</NuxtLink>
            </p>
          </template>
        </section>

        <section v-if="detail.counts_towards" class="text-xs" data-testid="session-detail-counts-towards">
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
          <span
            v-if="detail.instance_id"
            class="text-carbon-2"
            :title="detail.instance_id"
            data-testid="session-detail-device"
          >{{ deviceLabel({ instance_id: detail.instance_id, tool: detail.tool, display_name: detail.device_name }) }}</span>
          <span class="text-carbon-3">Last active {{ fmtTimeAgo(detail.ts_last) }}</span>
          <span
            v-if="advisoryUsd > 0"
            class="px-2 py-0.5 rounded bg-rag-amber/10 text-rag-amber font-semibold"
            :title="ADVISORY_INFO"
          >incl. {{ fmtUsd(detail.fidelity.tier2_cost_usd) }} indicative</span>
        </div>

        <p v-if="detail.codex_pricing" class="text-xs text-carbon-3" data-testid="codex-session-pricing">
          Local telemetry · {{ CODEX_PRICING_LABEL[detail.codex_pricing] }}.
          <template v-if="detail.openai_credit_estimate !== undefined">
            Estimated {{ fmtProviderDayAmount(0, detail.openai_credit_estimate) }}.
          </template>
          Provider reconciliation pending.
        </p>

        <section data-testid="session-detail-models">
          <UiEyebrow>Model mix</UiEyebrow>
          <div class="mt-3">
            <ChartsDonutChart :slices="modelSlices" :aria-label="modelMixByTokens ? 'Model mix by tokens for this session' : 'Model mix by cost for this session'" :center-label="modelMixByTokens ? fmtTokens(detail.tokens) : fmtUsd(detail.cost_usd)" :center-sub="modelMixByTokens ? 'tokens' : 'total'" />
          </div>
        </section>

        <section data-testid="session-detail-lanes">
          <UiEyebrow>Where the tokens went</UiEyebrow>
          <ul class="mt-3 space-y-2">
            <li v-for="l in laneRows" :key="l.key" class="text-xs" :data-testid="`session-detail-lane-${l.key}`">
              <div class="flex items-center justify-between gap-2">
                <span class="font-semibold text-carbon-2">{{ l.label }}</span>
                <span class="text-carbon-3 shrink-0" style="font-variant-numeric: tabular-nums">
                  {{ fmtTokens(l.tokens) }}
                  <template v-if="l.cost !== null"> · {{ fmtUsd(l.cost) }}</template>
                </span>
              </div>
              <div class="mt-1 h-1.5 rounded-full bg-calm-2 overflow-hidden">
                <div class="h-full rounded-full bg-brand-harmony" :style="{ width: (laneMaxTokens > 0 ? (l.tokens / laneMaxTokens) * 100 : 0) + '%' }" />
              </div>
            </li>
          </ul>
          <p
            v-if="laneRows.length && detail.lane_pricing_note"
            class="text-[11px] text-carbon-3 mt-2"
            :data-pricing="detail.lane_pricing"
            data-testid="session-detail-lanes-note"
          >
            {{ detail.lane_pricing_note }}
          </p>
          <p v-if="!laneRows.length" class="text-xs text-carbon-3 italic mt-2">No token-lane detail for this session.</p>
        </section>

        <section v-if="matrixModels.length" data-testid="session-detail-matrix">
          <UiEyebrow>{{ pricedPerLane ? 'Cost by model & lane' : 'Tokens by model & lane' }}</UiEyebrow>
          <div class="mt-3 overflow-x-auto">
            <table class="w-full text-xs">
              <thead>
                <tr class="text-[10px] uppercase tracking-wide text-carbon-3">
                  <th scope="col" class="text-left font-bold py-1.5 pr-3">Model</th>
                  <th v-for="tt in matrixLanes" :key="tt" scope="col" class="text-right font-bold py-1.5 px-2 whitespace-nowrap">{{ laneLabel(tt) }}</th>
                  <th scope="col" class="text-right font-bold py-1.5 pl-2">{{ pricedPerLane ? 'Total' : 'Cost' }}</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-calm-2">
                <tr v-for="m in matrixModels" :key="m">
                  <td class="py-1.5 pr-3 font-semibold text-carbon whitespace-nowrap">{{ modelDisplay(m).label }}</td>
                  <td v-for="tt in matrixLanes" :key="tt" class="text-right py-1.5 px-2 text-carbon-2" style="font-variant-numeric: tabular-nums">
                    <span v-if="pricedPerLane && (cellCost(m, tt) ?? 0) > 0">{{ fmtUsd(cellCost(m, tt) ?? 0) }}</span>
                    <span v-else-if="!pricedPerLane && cellTokens(m, tt) > 0">{{ fmtTokens(cellTokens(m, tt)) }}</span>
                    <span v-else class="text-carbon-3">—</span>
                  </td>
                  <td class="text-right py-1.5 pl-2 font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ fmtUsd(modelRowTotal(m)) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <section class="rounded-lg bg-white border border-calm-2 px-4 py-3" data-testid="session-detail-cache">
            <UiEyebrow>Cache economics</UiEyebrow>
            <p class="text-base font-bold text-carbon mt-1">
              <template v-if="detail.cache.savings_usd != null">Caching saved {{ fmtUsd(detail.cache.savings_usd) }}</template>
              <template v-else-if="!pricedPerLane">Cache saving not priceable</template>
              <template v-else>No cache savings measurable</template>
            </p>
            <p class="text-[11px] text-carbon-3 mt-1">
              {{ hitPct != null ? hitPct + '% hit ratio' : 'no hit ratio yet' }} ·
              {{ fmtTokens(detail.cache.read_tokens) }} read · {{ fmtTokens(detail.cache.write_tokens) }} write
            </p>
          </section>

          <section class="rounded-lg bg-white border border-calm-2 px-4 py-3" data-testid="session-detail-aux">
            <UiEyebrow>Conversation vs harness</UiEyebrow>
            <ul class="mt-1 space-y-1">
              <li v-for="q in querySplit" :key="q.label" class="flex items-center justify-between text-[11px]">
                <span class="text-carbon-2">{{ q.label }}</span>
                <span class="text-carbon-3" style="font-variant-numeric: tabular-nums">{{ Math.round(q.share * 100) }}% · {{ fmtUsd(q.cost) }}</span>
              </li>
            </ul>
            <p v-if="!querySplit.length" class="text-[11px] text-carbon-3 italic mt-1">No lane split available.</p>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>
