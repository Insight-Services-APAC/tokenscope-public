<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import UiBadge from '../ui/Badge.vue'
import ChartDonut from './charts/ChartDonut.client.vue'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { chargeText, OPENAI_CAN_CHANGE, OPENAI_PARTLY_PRICED, sumCharges, type Gap } from './charge-text'
import type { ChargebackProviderSplit } from '#shared/reports/types'
import type { BuiltChargebackDonut } from './build-chargeback-trend'

const props = defineProps<{
  split: ChargebackProviderSplit
  donut?: BuiltChargebackDonut | null
  laneMode?: boolean
  openaiProvisional?: boolean
}>()

const copilotPartial = computed(() => props.split.partialMonthUnavailable === true)
const copilotPending = computed(() => props.split.copilotUsd == null && !copilotPartial.value)
const hasOpenai = computed(() => props.split.openaiUsd !== undefined)
const incomplete = computed<Gap>(() => props.split.chargeIncomplete ?? false)
const total = computed(() =>
  sumCharges([
    { usd: props.split.anthropicUsd },
    { usd: props.split.openaiUsd === undefined ? 0 : props.split.openaiUsd, incomplete: incomplete.value },
    { usd: props.split.copilotUsd ?? 0 },
  ]),
)
// why(invariant): no share is worked from a total that is only a floor.
const showShares = computed(() => !copilotPending.value && !copilotPartial.value && !total.value.incomplete)
const share = (v: number) => ((total.value.usd ?? 0) > 0 ? v / total.value.usd! : 0)

const hasDonut = computed(() => (props.laneMode ?? true) && (props.donut?.slices.length ?? 0) > 0)
const donutSlices = computed(() =>
  (props.donut?.slices ?? []).map((s) => ({ name: s.label, key: s.lane, value: s.value })),
)
const unclassifiedUsd = computed(() => props.donut?.unclassifiedUsd ?? 0)
</script>

<template>
  <UiCard data-testid="chargeback-split-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Chargeback by surface</div>
      <div class="text-[11px] text-carbon-3">
        Cost-of-record split · {{ hasOpenai ? 'Anthropic and OpenAI' : 'Anthropic' }} per-teammate vs Copilot pooled · this period
      </div>
    </div>

    <div class="mt-4 flex flex-col lg:flex-row lg:items-center gap-6">
      <div v-if="hasDonut" class="shrink-0" data-testid="chargeback-split-donut">
        <ClientOnly>
          <ChartDonut
            :slices="donutSlices"
            :center-value="chargeText(donut!.chargeableUsd, incomplete)"
            center-label="chargeable"
            :legend="false"
            :value-format="(v) => fmtUsd(v)"
            :height="176"
          />
        </ClientOnly>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 flex-1 min-w-0" :class="hasOpenai ? 'xl:grid-cols-3' : ''">
        <div
          class="rounded-xl border border-calm-2/80 bg-calm-1/30 px-4 py-3 flex flex-col gap-1.5 min-w-0"
          data-testid="chargeback-split-anthropic"
        >
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0 bg-brand-hunger" aria-hidden="true" />
            <span class="text-[12px] font-semibold text-carbon-1 truncate">Anthropic</span>
            <span
              v-if="showShares"
              class="ml-auto text-[11px] text-carbon-3 tabular-nums shrink-0"
            >{{ fmtPct(share(split.anthropicUsd)) }}</span>
          </div>
          <div class="text-[22px] leading-none font-bold tabular-nums text-carbon">
            {{ fmtUsd(split.anthropicUsd) }}
          </div>
          <div class="text-[12px] text-carbon-2">per-teammate chargeback</div>
        </div>

        <div
          v-if="hasOpenai"
          class="rounded-xl border border-calm-2/80 bg-calm-1/30 px-4 py-3 flex flex-col gap-1.5 min-w-0"
          data-testid="chargeback-split-openai"
        >
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0" style="background: var(--lane-openai)" aria-hidden="true" />
            <span class="text-[12px] font-semibold text-carbon-1 truncate">OpenAI</span>
            <UiBadge v-if="openaiProvisional" kind="rag-amber">provisional</UiBadge>
            <span
              v-if="showShares"
              class="ml-auto text-[11px] text-carbon-3 tabular-nums shrink-0"
            >{{ fmtPct(share(split.openaiUsd ?? 0)) }}</span>
          </div>
          <div class="text-[22px] leading-none font-bold tabular-nums text-carbon">
            {{ chargeText(split.openaiUsd, incomplete) }}
          </div>
          <div class="text-[12px] text-carbon-2">per-teammate chargeback, and usage not matched to a person</div>
        </div>

        <div
          class="rounded-xl border border-calm-2/80 bg-calm-1/30 px-4 py-3 flex flex-col gap-1.5 min-w-0"
          data-testid="chargeback-split-copilot"
        >
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0 bg-brand-vision" aria-hidden="true" />
            <span class="text-[12px] font-semibold text-carbon-1 truncate">GitHub Copilot</span>
            <span
              v-if="showShares"
              class="ml-auto text-[11px] text-carbon-3 tabular-nums shrink-0"
            >{{ fmtPct(share(split.copilotUsd ?? 0)) }}</span>
          </div>
          <div
            v-if="copilotPartial"
            class="text-[15px] leading-tight font-semibold text-carbon-3 italic"
            data-testid="chargeback-split-copilot-partial"
          >
            Not shown — partial-month range
          </div>
          <div v-else-if="copilotPending" class="text-[15px] leading-tight font-semibold text-carbon-3 italic">
            Pending validation
          </div>
          <div v-else class="text-[22px] leading-none font-bold tabular-nums text-carbon">
            {{ fmtUsd(split.copilotUsd ?? 0) }}
          </div>
          <div class="text-[12px] text-carbon-2">
            pooled per Business Unit
            <UiBadge
              v-if="unclassifiedUsd !== 0"
              kind="rag-amber"
              dot="amber"
              class="ml-1.5"
              data-testid="chargeback-split-unclassified"
              :title="`${fmtUsd(unclassifiedUsd)} of unclassified Copilot bill lines — excluded from the chargeable total until the SKU is classified and the month re-run.`"
            >needs mapping</UiBadge>
          </div>
        </div>
      </div>
    </div>

    <p class="mt-3 text-[11px] text-carbon-3 leading-snug" data-testid="chargeback-split-caveat">
      <template v-if="copilotPartial">
        {{ hasOpenai ? 'Anthropic and OpenAI' : 'Anthropic' }} only — Copilot pooled chargeback is monthly, not shown for a partial-month range.
      </template>
      <template v-else>
        {{ hasOpenai ? 'Anthropic and OpenAI' : 'Anthropic' }} per-teammate chargeback · Copilot is pooled per Business Unit.
      </template>
      <span v-if="hasOpenai && (incomplete || openaiProvisional)" class="block" data-testid="chargeback-split-openai-note">
        {{ [...(incomplete ? [OPENAI_PARTLY_PRICED] : []), ...(openaiProvisional ? [OPENAI_CAN_CHANGE] : [])].join(' ') }}
      </span>
    </p>
  </UiCard>
</template>
