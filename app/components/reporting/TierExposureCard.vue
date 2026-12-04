<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartTrend, { type TrendSeries } from './charts/ChartTrend.client.vue'
import { useChartTheme } from './charts/useChartTheme'
import {
  buildExposureView,
  contextBandToken,
  CONTEXT_REMAINDER_TOKEN,
  TIER_BAND_TOKENS,
} from './build-tier-exposure'
import { fmtUsd, fmtPct, fmtTokens } from '../../composables/useFormat'
import {
  TIER_BANDS,
  TIER_BAND_LABELS,
  type TierExposure,
  type TierExposureArm,
} from '#shared/reports/tier-exposure'
import { CONTEXT_UNBANDED_REASON_LABELS } from '#shared/reports/context-window'
import { vendorLabel } from '#shared/reports/types'

const props = defineProps<{
  exposure: TierExposure | null
  windowLabel?: string
}>()

const { readVar } = useChartTheme()
const colour = (token: string) => readVar(token) || 'transparent'

const TIER_KEY = 'tier'
const CONTEXT_KEY = 'context-window'
const selected = ref<string>(TIER_KEY)
const chips = computed(() => [
  { key: TIER_KEY, label: 'Model tier' },
  { key: CONTEXT_KEY, label: 'Context tier' },
])

const arms = computed<TierExposureArm[]>(() => props.exposure?.providers ?? [])
const views = computed(() =>
  arms.value.map((arm) => ({ arm, view: buildExposureView(arm) })),
)

const contextArms = computed(() =>
  arms.value.filter(
    (arm): arm is TierExposureArm & { contextWindow: NonNullable<TierExposureArm['contextWindow']> } =>
      arm.contextWindow !== null,
  ),
)

const trendArm = computed(() => views.value.find((v) => v.arm.bandedSpendUsd > 0)?.arm ?? null)
const trendSeries = computed<TrendSeries[]>(() => {
  const arm = trendArm.value
  if (!arm) return []
  const byDay = new Map<string, Map<string, number>>()
  const dayTotals = new Map<string, number>()
  for (const cell of arm.series) {
    const row = byDay.get(cell.day) ?? new Map<string, number>()
    row.set(cell.band, (row.get(cell.band) ?? 0) + cell.spendUsd)
    byDay.set(cell.day, row)
    dayTotals.set(cell.day, (dayTotals.get(cell.day) ?? 0) + cell.spendUsd)
  }
  const days = [...byDay.keys()].sort()
  return TIER_BANDS.filter((band) => arm.bands.some((b) => b.band === band && b.spendUsd !== 0)).map(
    (band) => ({
      name: TIER_BAND_LABELS[band],
      key: band,
      color: colour(TIER_BAND_TOKENS[band]),
      data: days
        .filter((day) => (dayTotals.get(day) ?? 0) > 0)
        .map((day) => ({
          x: day,
          y: (byDay.get(day)?.get(band) ?? 0) / (dayTotals.get(day) ?? 1),
        })),
    }),
  )
})

const pctAxis = (v: number) => fmtPct(v)

function consumptionLabel(arm: TierExposureArm, value: number | null): string {
  if (value === null) return 'not counted'
  return arm.unit === 'tokens' ? `${fmtTokens(value)} tokens` : `${value.toLocaleString('en-US')} interactions`
}
</script>

<template>
  <UiCard data-testid="tier-exposure-card">
    <div class="text-sm font-semibold text-carbon-1">Behavioural exposure</div>
    <div class="text-[11px] text-carbon-3 mb-3">
      Billed spend banded by the choice, not the product — each band is one thing a developer or a
      policy can change<template v-if="windowLabel"> · {{ windowLabel }}</template>
    </div>
    <p v-if="exposure?.detailNote" class="text-[11px] text-carbon-3 italic mb-3" data-testid="tier-exposure-detail-note">
      {{ exposure.detailNote }}
    </p>
    <p v-if="exposure?.detailFrom" class="text-[11px] text-carbon-3 italic mb-2" data-testid="tier-exposure-detail-from">
      <template v-if="exposure.detailRetired">Everything in this period is older than the detail kept (before {{ exposure.detailFrom }}), so no breakdown is shown.</template>
      <template v-else>Showing {{ exposure.detailFrom }} onward.</template>
    </p>

    <div class="flex flex-wrap gap-1.5 mb-3">
      <button
        v-for="c in chips"
        :key="c.key"
        type="button"
        class="text-[11px] px-2 py-1 rounded-full border transition-colors"
        :class="
          c.key === selected
            ? 'border-carbon-3 bg-carbon-1 text-white'
            : 'border-calm text-carbon-3 hover:border-carbon-3'
        "
        :data-testid="`exposure-chip-${c.key}`"
        @click="selected = c.key"
      >
        {{ c.label }}
      </button>
    </div>

    <div v-if="selected === CONTEXT_KEY" data-testid="exposure-context-window">
      <p v-if="!exposure" class="text-xs text-carbon-3 italic py-8 text-center">
        Loading behavioural exposure…
      </p>

      <div v-for="arm in contextArms" v-else :key="arm.provider" class="mb-5 last:mb-0">
        <div class="flex items-baseline justify-between gap-2 mb-1.5 flex-wrap">
          <div class="text-xs font-semibold text-carbon-2">
            {{ vendorLabel(arm.provider) }}
          </div>
          <div
            v-if="arm.availability === 'ok' && arm.contextWindow.bandedSpendUsd > 0"
            class="text-[11px] text-carbon-3 tabular-nums"
          >
            {{ fmtUsd(arm.contextWindow.bandedSpendUsd) }} banded
          </div>
        </div>

        <p
          v-if="arm.availability === 'no-data-yet'"
          class="text-[11px] text-carbon-2 border border-dashed border-calm rounded px-2 py-2"
          :data-testid="`exposure-no-data-${arm.provider}`"
        >
          Not banded yet — no {{ vendorLabel(arm.provider) }} rows in the normalised layer.
          This is not $0.
        </p>

        <p
          v-else-if="!arm.contextWindow.bands.length && arm.contextWindow.unbandedSpendUsd === 0"
          class="text-[11px] text-carbon-2"
          :data-testid="`exposure-context-empty-${arm.provider}`"
        >
          No {{ vendorLabel(arm.provider) }} rows in this window.
        </p>

        <template v-else>
          <div v-if="arm.contextWindow.bands.some((b) => b.spendSharePct !== null && b.spendUsd !== 0)" class="mb-2">
            <div class="text-[11px] text-carbon-3 mb-1">Billed spend</div>
            <div class="flex h-3 rounded overflow-hidden" :data-testid="`exposure-context-money-${arm.provider}`">
              <template v-for="(b, i) in arm.contextWindow.bands" :key="b.band">
                <i
                  v-if="b.spendSharePct !== null && b.spendUsd !== 0"
                  class="block h-full"
                  :style="{ width: `${(b.spendSharePct * 100).toFixed(1)}%`, background: colour(contextBandToken(i)) }"
                  :title="`${b.band} · ${fmtPct(b.spendSharePct)}`"
                />
              </template>
            </div>
          </div>

          <div v-if="arm.contextWindow.bands.some((b) => b.tokensSharePct !== null)" class="mb-2">
            <div class="text-[11px] text-carbon-3 mb-1">Tokens</div>
            <div class="flex h-3 rounded overflow-hidden" :data-testid="`exposure-context-volume-${arm.provider}`">
              <template v-for="(b, i) in arm.contextWindow.bands" :key="b.band">
                <i
                  v-if="b.tokensSharePct !== null"
                  class="block h-full"
                  :style="{ width: `${(b.tokensSharePct * 100).toFixed(1)}%`, background: colour(contextBandToken(i)) }"
                  :title="`${b.band} · ${fmtPct(b.tokensSharePct)}`"
                />
              </template>
            </div>
          </div>

          <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-carbon-2 mt-2">
            <li v-for="(b, i) in arm.contextWindow.bands" :key="b.band" class="flex items-center gap-1.5">
              <span
                class="inline-block w-2 h-2 rounded-full shrink-0"
                :style="{ background: colour(contextBandToken(i)) }"
              />
              <span>
                {{ b.band }}
                · {{ fmtUsd(b.spendUsd) }}
                <template v-if="b.spendSharePct !== null"> · {{ fmtPct(b.spendSharePct) }} spend</template>
                · {{ b.tokens === null ? 'not counted' : `${fmtTokens(b.tokens)} tokens` }}
              </span>
            </li>
          </ul>

          <p
            v-if="arm.contextWindow.unbandedReason !== null"
            class="mt-2 text-[11px] text-carbon-3 leading-snug flex items-center gap-1.5"
            :data-testid="`exposure-context-remainder-${arm.provider}`"
          >
            <span
              class="inline-block w-2 h-2 rounded-full shrink-0"
              :style="{ background: colour(CONTEXT_REMAINDER_TOKEN) }"
            />
            {{ fmtUsd(arm.contextWindow.unbandedSpendUsd) }}
            {{ CONTEXT_UNBANDED_REASON_LABELS[arm.contextWindow.unbandedReason] }}
          </p>
        </template>
      </div>
    </div>

    <template v-else>
      <p v-if="!exposure" class="text-xs text-carbon-3 italic py-8 text-center">
        Loading behavioural exposure…
      </p>

      <div v-for="{ arm, view } in views" v-else :key="arm.provider" class="mb-5 last:mb-0">
        <div class="flex items-baseline justify-between gap-2 mb-1.5 flex-wrap">
          <div class="text-xs font-semibold text-carbon-2">
            {{ vendorLabel(arm.provider) }}
          </div>
          <div v-if="arm.availability === 'ok' && arm.bandedSpendUsd > 0" class="text-[11px] text-carbon-3 tabular-nums">
            {{ fmtUsd(arm.bandedSpendUsd) }} banded
          </div>
        </div>

        <p
          v-if="arm.availability === 'no-data-yet'"
          class="text-[11px] text-carbon-2 border border-dashed border-calm rounded px-2 py-2"
          :data-testid="`exposure-no-data-${arm.provider}`"
        >
          Not banded yet — no {{ vendorLabel(arm.provider) }} rows in the normalised layer.
          This is not $0.
        </p>

        <template v-else>
          <div v-if="view.bars.money.length" class="mb-2">
            <div class="text-[11px] text-carbon-3 mb-1">Billed spend</div>
            <div class="flex h-3 rounded overflow-hidden" :data-testid="`exposure-money-${arm.provider}`">
              <i
                v-for="s in view.bars.money"
                :key="s.band"
                class="block h-full"
                :style="{ width: `${(s.sharePct * 100).toFixed(1)}%`, background: colour(s.token) }"
                :title="`${s.label} · ${fmtPct(s.sharePct)}`"
              />
            </div>
          </div>
          <p
            v-else-if="arm.kind === 'mix-only'"
            class="text-[11px] text-carbon-2 mb-2"
            :data-testid="`exposure-unbanded-${arm.provider}`"
          >
            {{ fmtUsd(arm.unbandedSpendUsd) }} of credits, reported whole.
            {{ arm.unbandedNote }}
          </p>

          <div v-if="view.bars.volume.length" class="mb-2">
            <div class="text-[11px] text-carbon-3 mb-1">
              {{ arm.unit === 'tokens' ? 'Tokens' : 'User-initiated interactions' }}
            </div>
            <div class="flex h-3 rounded overflow-hidden" :data-testid="`exposure-volume-${arm.provider}`">
              <i
                v-for="s in view.bars.volume"
                :key="s.band"
                class="block h-full"
                :style="{ width: `${(s.sharePct * 100).toFixed(1)}%`, background: colour(s.token) }"
                :title="`${s.label} · ${fmtPct(s.sharePct)}`"
              />
            </div>
          </div>

          <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-carbon-2 mt-2">
            <li v-for="row in view.legend" :key="row.band" class="flex items-center gap-1.5">
              <span
                class="inline-block w-2 h-2 rounded-full shrink-0"
                :style="{ background: colour(row.token) }"
              />
              <span>
                {{ row.label }}
                <template v-if="arm.kind === 'cost-and-tokens'">
                  · {{ fmtUsd(row.spendUsd) }}
                  <template v-if="row.spendSharePct !== null"> · {{ fmtPct(row.spendSharePct) }} spend</template>
                </template>
                · {{ consumptionLabel(arm, row.consumption) }}
              </span>
            </li>
          </ul>

          <p v-if="view.volumeCoverageNote" class="mt-2 text-[11px] text-carbon-3 leading-snug">
            {{ view.volumeCoverageNote }}
          </p>
        </template>
      </div>

      <div v-if="trendSeries.length" class="mt-4">
        <div class="text-[11px] text-carbon-3 mb-1">
          Share of billed spend<template v-if="windowLabel"> · {{ windowLabel }}</template>
        </div>
        <ClientOnly>
          <ChartTrend :series="trendSeries" :value-format="pctAxis" :stacked="true" :height="180" />
        </ClientOnly>
      </div>
    </template>
  </UiCard>
</template>
