<script setup lang="ts">
import { computed } from 'vue'
import ChartRankedBar from './charts/ChartRankedBar.client.vue'
import { mergeByModelLabel } from '../../composables/useModelDisplay'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { modelBucketKind, modelBucketNote } from '#shared/reports/model-attribution'
import type { BilledLaneMeta, DriverRow, MeasureLane } from '#shared/reports/types'

const props = withDefaults(
  defineProps<{
    rows: DriverRow[] | null
    denominatorUsd?: number | null
    lane?: MeasureLane
    billedLane?: BilledLaneMeta
    topN?: number
    // why(invariant): a caller whose page total also holds money no model explains (agent run cost) names the narrower base here, so the share never reads as a share of the whole page.
    denominatorWord?: string
  }>(),
  { denominatorUsd: null, lane: 'attributed', billedLane: undefined, topN: 10, denominatorWord: undefined },
)

const isBilled = computed(() => props.lane === 'billed')
const laneWord = computed(() => (isBilled.value ? 'billed' : 'attributed'))

const split = computed(() => {
  const model: DriverRow[] = []
  const remainder: DriverRow[] = []
  for (const r of props.rows ?? []) {
    ;(modelBucketKind(r.key) === 'model' ? model : remainder).push(r)
  }
  return { model, remainder }
})

const known = computed(() => split.value.model)
const knownBars = computed(() =>
  mergeByModelLabel(known.value, (r) => r.key, (r) => r.usd).map((m) => ({
    label: m.label,
    value: m.value,
    meta: m.rawIds,
  })),
)
const knownRawIds = computed(() => knownBars.value.flatMap((b) => b.meta).join(', '))

const coverage = computed(() => {
  const rows = props.rows ?? []
  if (rows.length === 0) return null
  const namedUsd = known.value.reduce((a, r) => a + r.usd, 0)
  let dayGrainUsd = 0
  let awaitingUsd = 0
  let remainderUsd = 0
  let dayGrainKey: string | null = null
  let awaitingKey: string | null = null
  let remainderKey: string | null = null
  for (const r of split.value.remainder) {
    if (r.gap_reason === 'provider-day-grain') {
      dayGrainUsd += r.usd
      dayGrainKey ??= r.key
    } else if (r.gap_reason === 'awaiting-provider-detail' || r.gap_reason === 'provider-revision-drift') {
      awaitingUsd += r.usd
      if (awaitingKey === null || r.gap_reason === 'awaiting-provider-detail') awaitingKey = r.key
    } else {
      remainderUsd += r.usd
      remainderKey ??= r.key
    }
  }
  const denom = props.denominatorUsd ?? 0
  return {
    namedUsd,
    namedShare: denom > 0 ? namedUsd / denom : 0,
    dayGrainUsd,
    awaitingUsd,
    remainderUsd,
    dayGrainNote: dayGrainKey ? modelBucketNote(dayGrainKey) : null,
    awaitingNote: awaitingKey ? modelBucketNote(awaitingKey) : null,
    remainderNote: remainderKey ? modelBucketNote(remainderKey) : null,
  }
})

const emptyCopy = computed(() => {
  if (props.billedLane?.detailNote && props.billedLane.availability !== 'present') return props.billedLane.detailNote
  if (props.rows?.length) return 'No spend in this period carries a model name — the coverage line below prices it.'
  switch (props.billedLane?.availability) {
    case 'no-data-yet':
      return 'No billed model breakdown derived for this period yet.'
    case 'none-in-scope':
      return 'No billed spend in this scope for this period.'
    default:
      return `No ${laneWord.value} spend in this period.`
  }
})
</script>

<template>
  <div data-testid="model-split">
    <p
      v-if="billedLane?.detailNote"
      class="text-[11px] text-carbon-3 italic mb-2"
      data-testid="model-split-detail-note"
    >
      {{ billedLane.detailNote }}
    </p>
    <p v-if="billedLane?.detailFrom" class="text-[11px] text-carbon-3 italic mb-2" data-testid="model-split-detail-from">
      <template v-if="billedLane.detailRetired">Everything in this period is older than the detail kept (before {{ billedLane.detailFrom }}), so no breakdown is shown.</template>
      <template v-else>Showing {{ billedLane.detailFrom }} onward.</template>
    </p>
    <p v-if="rows === null" class="text-xs text-carbon-3 italic py-8 text-center">Loading models…</p>

    <template v-else-if="known.length">
      <div :title="knownRawIds" data-testid="model-split-raw-ids">
        <ClientOnly>
          <ChartRankedBar :rows="knownBars" :top-n="topN" :value-format="(v: number) => fmtUsd(v)" />
        </ClientOnly>
      </div>
    </template>

    <p v-else class="text-xs text-carbon-3 italic py-8 text-center" data-testid="model-split-empty">
      {{ emptyCopy }}
    </p>

    <p
      v-if="coverage"
      class="mt-4 pt-3 border-t border-calm-2 text-[11px] leading-snug text-carbon-3"
      data-testid="model-split-footer"
    >
      <span data-testid="model-split-footer-named">
        Models named for <b class="text-carbon-2">{{ fmtUsd(coverage.namedUsd) }}</b>
        · {{ fmtPct(coverage.namedShare) }} of {{ denominatorWord ?? `${laneWord} spend` }}</span
      ><span
        v-if="coverage.dayGrainUsd > 0"
        data-testid="model-split-footer-day-grain"
        :title="coverage.dayGrainNote ?? undefined"
      >
        · {{ fmtUsd(coverage.dayGrainUsd) }} Copilot money is day-grain (provider reports no
        per-model dollars)</span
      ><span
        v-if="coverage.awaitingUsd > 0"
        data-testid="model-split-footer-awaiting"
        :title="coverage.awaitingNote ?? undefined"
      >
        · {{ fmtUsd(coverage.awaitingUsd) }} awaiting provider detail</span
      ><span
        v-if="coverage.remainderUsd > 0"
        data-testid="model-split-footer-remainder"
        :title="coverage.remainderNote ?? undefined"
      >
        · {{ fmtUsd(coverage.remainderUsd) }} not split by model</span
      >
    </p>

    <p
      v-if="isBilled && rows?.length && denominatorUsd != null"
      class="mt-2 text-[11px] leading-snug text-carbon-3"
      data-testid="model-split-lane-note"
    >
      Total billed <b class="text-carbon-2">{{ fmtUsd(denominatorUsd) }}</b> — the provider's bill,
      so it need not match the attributed headline above.
    </p>
  </div>
</template>
