<script setup lang="ts">
import { computed } from 'vue'
import ChartRankedBar, { type RankedRow } from '../charts/ChartRankedBar.client.vue'
import UiCard from '../../ui/Card.vue'
import UiBadge from '../../ui/Badge.vue'
import UnallocatedRemediationLink from '../UnallocatedRemediationLink.vue'
import UnmatchedOpenAiLink from './UnmatchedOpenAiLink.vue'
import { fmtUsd, fmtSharePct } from '../../../composables/useFormat'
import { allocateCents } from '#shared/usage/allocate-cents'
import { vendorLaneColor } from '../../../composables/useChartScale'
import { VENDOR_LANES, type Vendor } from '#shared/usage/vendor'
import { GITHUB_ALL_CHARGEBACK_LANES, COPILOT_UNCLASSIFIED_LANE } from '#shared/usage/github-surface'
import type { FinanceCouRow, FinancePricedLane } from '../finance-report-types'
import type { FinanceOpenAiLine } from '#shared/reports/finance-openai'
import { chargeText, gapNote, type Gap } from '../charge-text'
import { unmatchedAmount } from './openai-words'

const COPILOT_CHARGEBACK_LANE_SET = new Set<string>(GITHUB_ALL_CHARGEBACK_LANES)

const props = withDefaults(
  defineProps<{
    cous: FinanceCouRow[]
    copilotPending: boolean
    canFixHoming?: boolean
    openaiUnmatched?: FinanceOpenAiLine | null
    // why(invariant): the server's word on whether the whole OpenAI amount is known, null when it gave none. The rows can lack prices while the total is whole, because the remainder makes up for the people, and can have every price while a day was never read.
    openaiTotalComplete?: boolean | null
  }>(),
  { canFixHoming: false, openaiUnmatched: null, openaiTotalComplete: null },
)

const emit = defineEmits<{ drill: [couId: string] }>()

const hasRows = computed(() => props.cous.length > 0)

const nameOf = (c: FinanceCouRow): string => (c.couId ? c.displayName : 'No Business Unit')
const partial = (c: FinanceCouRow): Gap => (c.openaiMayFall ? 'may-fall' : c.openaiComplete === false)
const chargeableText = (c: FinanceCouRow): string => chargeText(c.chargeableUsd, partial(c))
const copilotText = (c: Pick<FinanceCouRow, 'copilotUsd' | 'copilotPending'>): string =>
  c.copilotPending ? `${fmtUsd(c.copilotUsd)} (pending)` : fmtUsd(c.copilotUsd)

// why(provider): the server sends the OpenAI amount only while OpenAI is charged, so the column appears with it.
const hasOpenai = computed(() => props.cous.some((c) => c.openaiUsd !== undefined))
const partialNote = computed(() => gapNote(props.cous.map(partial)))
const totalPartial = computed(() => (props.openaiTotalComplete === null ? props.cous.some((c) => Boolean(partial(c))) : !props.openaiTotalComplete))
const openaiText = (c: FinanceCouRow): string => chargeText(c.openaiUsd ?? null, partial(c))

const total = computed(() => {
  const sum = (of: (c: FinanceCouRow) => number | null | undefined) => props.cous.reduce((a, c) => a + (of(c) ?? 0), 0)
  // why(invariant): a total holding an unknown amount is a lower bound, or itself unknown when nothing in it is priced.
  const floor = (usd: number) => (totalPartial.value && usd === 0 ? null : usd)
  const openaiUsd = floor(sum((c) => c.openaiUsd))
  const chargeableUsd = floor(sum((c) => c.chargeableUsd))
  return {
    anthropic: fmtUsd(sum((c) => c.anthropicUsd)),
    copilot: copilotText({ copilotUsd: sum((c) => c.copilotUsd), copilotPending: props.copilotPending }),
    openai: chargeText(openaiUsd, totalPartial.value),
    chargeable: chargeText(chargeableUsd, totalPartial.value),
  }
})

const unmatchedText = computed(() => {
  const line = props.openaiUnmatched
  return line ? `Includes ${unmatchedAmount(line)} of OpenAI usage not matched to a person` : null
})

const barRows = computed<RankedRow[]>(() =>
  props.cous
    .flatMap((c) => (c.chargeableUsd === null ? [] : [{ c, value: c.chargeableUsd }]))
    .sort((a, b) => b.value - a.value)
    .map(({ c, value }) => ({ label: nameOf(c), value, meta: c.couId, ...(partial(c) ? { valueText: chargeableText(c) } : {}) })),
)
const notRanked = computed(() => props.cous.filter((c) => c.chargeableUsd === null).map(nameOf))

function onBarSelect(row: RankedRow) {
  if (typeof row.meta === 'string') emit('drill', row.meta)
}

interface LaneSeg extends FinancePricedLane {
  color: string
  share: number
}

function laneSegments(c: FinanceCouRow): LaneSeg[] {
  const lanes = (c.lanes ?? []).filter((l): l is FinancePricedLane => {
    if (l.usd === null) return false
    if (l.lane === COPILOT_UNCLASSIFIED_LANE) return false
    return !(c.copilotPending && COPILOT_CHARGEBACK_LANE_SET.has(l.lane))
  })
  const total = lanes.reduce((a, l) => a + l.usd, 0)
  const alloc = allocateCents(lanes.map((l) => l.usd))
  return lanes.map((l, i) => ({
    ...l,
    usd: alloc[i]!,
    color: vendorLaneColor(l.lane as Vendor),
    share: total > 0 ? l.usd / total : 0,
  }))
}

const segmentsByRow = computed<Map<string, LaneSeg[]>>(
  () => new Map(props.cous.map((c) => [c.couId ?? 'unallocated', laneSegments(c)])),
)
const rowSegments = (c: FinanceCouRow): LaneSeg[] => segmentsByRow.value.get(c.couId ?? 'unallocated') ?? []

function unclassifiedUsd(c: FinanceCouRow): number {
  return (c.lanes ?? []).find((l) => l.lane === COPILOT_UNCLASSIFIED_LANE)?.usd ?? 0
}

const legendLanes = computed<LaneSeg[]>(() => {
  const seen = new Map<string, FinancePricedLane>()
  for (const segs of segmentsByRow.value.values()) {
    for (const l of segs) if (!seen.has(l.lane)) seen.set(l.lane, l)
  }
  return (VENDOR_LANES as readonly string[])
    .filter((lane) => seen.has(lane))
    .map((lane) => ({ ...seen.get(lane)!, color: vendorLaneColor(lane as Vendor), share: 0 }))
})

</script>

<template>
  <UiCard data-testid="finance-cou-table">
    <div class="flex items-center justify-between gap-2 mb-1 flex-wrap">
      <div class="text-sm font-semibold text-carbon-1">Chargeback by Business Unit</div>
      <UiBadge
        v-if="copilotPending"
        kind="rag-amber"
        dot="amber"
        data-testid="finance-copilot-pending-chip"
        title="Copilot pooled chargeback is not yet validated against the bill, so it is held back from the chargeable total."
      >Copilot chargeback pending</UiBadge>
      <UiBadge v-else kind="vision" dot="vision" data-testid="finance-copilot-chargeback-chip">Copilot pooled net included</UiBadge>
    </div>
    <div class="text-[11px] text-carbon-3 mb-4">Ranked by chargeable · select a unit to drill into its charges.</div>

    <template v-if="hasRows">
      <ClientOnly>
        <ChartRankedBar
          :rows="barRows"
          :value-format="(v) => fmtUsd(v)"
          clickable
          @select="onBarSelect"
        />
      </ClientOnly>
      <p v-if="notRanked.length" class="mt-2 text-[12px] text-carbon-2" data-testid="finance-cou-not-ranked">
        Not in the chart, because the amount is unknown: {{ notRanked.join(', ') }}.
      </p>

      <div
        v-if="legendLanes.length"
        class="mt-5 flex flex-wrap gap-x-4 gap-y-1.5"
        data-testid="finance-lane-legend"
      >
        <span
          v-for="l in legendLanes"
          :key="l.lane"
          class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2"
        >
          <span class="inline-block w-2 h-2 rounded-sm shrink-0" :style="{ background: l.color }" aria-hidden="true" />
          {{ l.label }}
        </span>
      </div>

      <ul class="mt-3 list-none p-0 m-0 sm:hidden print:hidden" data-testid="finance-cou-blocks">
        <li
          v-for="c in cous"
          :key="c.couId ?? 'unallocated'"
          class="border-b border-calm-2 py-3 text-sm"
          :data-testid="`finance-cou-block-${c.code ?? 'unallocated'}`"
        >
          <div class="flex items-baseline justify-between gap-3">
            <button
              v-if="c.couId"
              type="button"
              class="min-h-6 font-semibold text-left text-carbon-1 hover:text-brand-harmony hover:underline"
              @click="emit('drill', c.couId!)"
            >{{ nameOf(c) }}</button>
            <span v-else class="font-semibold text-carbon-1">{{ nameOf(c) }}</span>
            <span class="shrink-0 font-semibold tabular-nums text-carbon-1"><span class="sr-only">Chargeable </span>{{ chargeableText(c) }}</span>
          </div>
          <div class="mt-1 text-[12px] text-carbon-2 tabular-nums">
            <div>Anthropic {{ fmtUsd(c.anthropicUsd) }}</div>
            <div>Copilot {{ copilotText(c) }}<template v-if="unclassifiedUsd(c) !== 0"> · {{ fmtUsd(unclassifiedUsd(c)) }} needs mapping</template></div>
            <div v-if="hasOpenai">OpenAI {{ openaiText(c) }}</div>
          </div>
          <template v-if="!c.couId">
            <p v-if="unmatchedText" class="mt-1 text-[12px] text-carbon-2">{{ unmatchedText }}</p>
            <div class="mt-1 flex flex-wrap gap-x-4 gap-y-1">
              <UnmatchedOpenAiLink v-if="unmatchedText" :can-fix="props.canFixHoming" />
              <UnallocatedRemediationLink :can-fix="props.canFixHoming" />
            </div>
          </template>
        </li>
        <li class="py-3 text-sm" data-testid="finance-cou-block-total">
          <div class="flex items-baseline justify-between gap-3 font-bold text-carbon">
            <span>Total</span>
            <span class="tabular-nums"><span class="sr-only">Chargeable </span>{{ total.chargeable }}</span>
          </div>
          <div class="mt-1 text-[12px] text-carbon-2 tabular-nums">
            <div>Anthropic {{ total.anthropic }}</div>
            <div>Copilot {{ total.copilot }}</div>
            <div v-if="hasOpenai">OpenAI {{ total.openai }}</div>
          </div>
        </li>
      </ul>

      <div class="mt-3 hidden sm:block print:block overflow-x-auto">
        <table class="w-full text-sm min-w-[680px]">
          <caption class="sr-only">Chargeback by Business Unit</caption>
          <thead>
            <tr class="text-[11px] uppercase tracking-wide text-carbon-3 border-b border-calm-2">
              <th scope="col" class="text-left font-semibold py-2">Business Unit</th>
              <th scope="col" class="text-left font-semibold py-2 pl-4 min-w-[180px]">Surface mix</th>
              <th scope="col" class="text-right font-semibold py-2">Anthropic</th>
              <th scope="col" class="text-right font-semibold py-2">Copilot</th>
              <th v-if="hasOpenai" scope="col" class="text-right font-semibold py-2" data-testid="finance-cou-openai-head">OpenAI</th>
              <th scope="col" class="text-right font-semibold py-2">Chargeable</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="c in cous"
              :key="c.couId ?? 'unallocated'"
              class="border-b border-calm-1 hover:bg-calm-1/40"
              :data-testid="`finance-cou-row-${c.code ?? 'unallocated'}`"
            >
              <th scope="row" class="py-2.5 text-left font-normal">
                <button
                  v-if="c.couId"
                  type="button"
                  class="font-medium text-left text-carbon-1 hover:text-brand-harmony hover:underline"
                  :data-testid="`finance-cou-drill-${c.code ?? 'x'}`"
                  @click="emit('drill', c.couId!)"
                >{{ c.displayName }}</button>
                <span
                  v-else
                  class="font-medium text-carbon-2 italic"
                  title="Charges that reach no Business Unit. They are always shown and never dropped."
                >{{ nameOf(c) }}</span>
                <UnallocatedRemediationLink v-if="!c.couId" class="ml-2 align-middle" :can-fix="props.canFixHoming" />
                <span v-if="c.regionCode" class="text-carbon-3 text-[11px]"> · {{ c.regionCode.toUpperCase() }}</span>
                <span v-if="!c.couId && unmatchedText" class="block text-[12px] text-carbon-2" data-testid="finance-cou-openai-unmatched">
                  {{ unmatchedText }}
                  <UnmatchedOpenAiLink class="ml-1" :can-fix="props.canFixHoming" />
                </span>
              </th>
              <td class="py-2.5 pl-4">
                <div
                  v-if="rowSegments(c).length"
                  class="flex gap-[2px] h-3.5 items-stretch"
                  role="img"
                  :aria-label="`${nameOf(c)} chargeback by surface: ${rowSegments(c).map((s) => `${s.label} ${fmtUsd(s.usd)}`).join(', ')}`"
                  :data-testid="`finance-lane-bar-${c.code ?? 'unallocated'}`"
                >
                  <div
                    v-for="seg in rowSegments(c)"
                    :key="seg.lane"
                    class="h-full min-w-[3px] first:rounded-l-full last:rounded-r-full flex items-center justify-center overflow-hidden"
                    :style="{ width: `${seg.share * 100}%`, background: seg.color }"
                    :title="`${seg.label} — ${fmtUsd(seg.usd)} · ${fmtSharePct(seg.share)} of ${nameOf(c)}`"
                  >
                    <span
                      v-if="seg.share >= 0.3"
                      class="text-[9px] font-semibold leading-none text-white whitespace-nowrap"
                      style="text-shadow: 0 0 2px rgba(0, 0, 0, 0.45)"
                    >{{ fmtUsd(seg.usd) }}</span>
                  </div>
                </div>
                <span v-else class="text-[11px] text-carbon-3 italic">—</span>
              </td>
              <td class="py-2.5 text-right tabular-nums text-carbon-1">{{ fmtUsd(c.anthropicUsd) }}</td>
              <td
                class="py-2.5 text-right tabular-nums"
                :class="c.copilotPending ? 'text-carbon-3 italic' : 'text-carbon-1'"
                :title="c.copilotPending ? 'Pooled Copilot net, held back until it is validated against the bill' : undefined"
              >
                {{ copilotText(c) }}
                <UiBadge
                  v-if="unclassifiedUsd(c) !== 0"
                  kind="rag-amber"
                  dot="amber"
                  class="ml-1.5"
                  :data-testid="`finance-cou-unclassified-${c.code ?? 'unallocated'}`"
                  :title="`${fmtUsd(unclassifiedUsd(c))} of unclassified Copilot bill lines — excluded from Chargeable until the SKU is classified and the month re-run.`"
                >needs mapping</UiBadge>
              </td>
              <td v-if="hasOpenai" class="py-2.5 text-right tabular-nums text-carbon-1" data-testid="finance-cou-openai">{{ openaiText(c) }}</td>
              <td class="py-2.5 text-right tabular-nums font-semibold text-carbon-1">{{ chargeableText(c) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="border-t-2 border-calm-2 font-bold text-carbon" data-testid="finance-cou-total">
              <th scope="row" class="py-2.5 text-left">Total</th>
              <td />
              <td class="py-2.5 text-right tabular-nums">{{ total.anthropic }}</td>
              <td class="py-2.5 text-right tabular-nums">{{ total.copilot }}</td>
              <td v-if="hasOpenai" class="py-2.5 text-right tabular-nums">{{ total.openai }}</td>
              <td class="py-2.5 text-right tabular-nums">{{ total.chargeable }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p v-if="partialNote" class="mt-2 text-[12px] text-carbon-2" data-testid="finance-cou-openai-partial">{{ partialNote }}</p>
    </template>

    <div
      v-else
      class="py-10 text-center"
      data-testid="finance-cou-empty"
    >
      <div class="text-sm font-semibold text-carbon-2">No chargeback for this month</div>
      <div class="mt-1 text-[12px] text-carbon-3">As the month's bills land and home to Business Units, they appear here.</div>
    </div>
  </UiCard>
</template>
