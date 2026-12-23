<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import UiBadge from '../../ui/Badge.vue'
import PreviewBadge from '../../m365/PreviewBadge.vue'
import { fmtUsd } from '../../../composables/useFormat'
import { vendorLaneColor, VENDOR_LANE_COLORS } from '../../../composables/useChartScale'
import { foldLaneTotals, FOLDED_LANE_ID } from '../charts/fold-lanes'
import { COPILOT_UNCLASSIFIED_LANE } from '#shared/usage/github-surface'
import type { Vendor } from '#shared/usage/vendor'
import type { FinanceBillCheck, FinancePricedLane } from '../finance-report-types'
import type { FinanceOpenAiPanel } from '#shared/reports/finance-openai'
import { chargeText } from '../charge-text'
import { openaiCharged, unmatchedLine } from './openai-words'

const props = defineProps<{
  check: FinanceBillCheck
  copilotPending: boolean
  openai?: FinanceOpenAiPanel
}>()

const openaiRow = computed(() => {
  const panel = props.openai
  if (panel?.state !== 'read' || !openaiCharged(props.check)) return null
  const bill = props.check.openai!
  return {
    usd: bill.chargedUsd,
    text: chargeText(bill.chargedUsd, !bill.chargedComplete),
    lines: panel.lines.map((l) => `${l.label} ${chargeText(l.usd, !l.complete)}`),
    unmatched: unmatchedLine(panel.unmatched),
    provisional: panel.provisionalUntil !== null,
  }
})

interface CompareRow {
  key: string
  label: string
  hue: 'hunger' | 'vision'
  billUsd: number
  chargebackUsd: number
  unsettled: boolean
  pending: boolean
}

const rows = computed<CompareRow[]>(() => {
  const c = props.check
  const billFor = (provider: string) =>
    c.providers.find((p) => p.provider === provider)?.billUsd ?? 0
  const unsettledFor = (provider: string) =>
    c.providers.find((p) => p.provider === provider)?.unsettled ?? false
  const anthropicChargeback = c.chargebackUsd - c.copilotChargebackUsd
  return [
    {
      key: 'anthropic',
      label: 'Anthropic',
      hue: 'hunger' as const,
      billUsd: billFor('anthropic'),
      chargebackUsd: anthropicChargeback,
      unsettled: unsettledFor('anthropic'),
      pending: false,
    },
    {
      key: 'copilot',
      label: 'GitHub Copilot',
      hue: 'vision' as const,
      billUsd: billFor('github'),
      chargebackUsd: c.copilotChargebackUsd,
      unsettled: unsettledFor('github'),
      pending: props.copilotPending,
    },
  ].filter((r) => hasMoney(r) || r.pending)
})

const max = computed(() =>
  rows.value.reduce((m, r) => Math.max(m, r.billUsd, r.chargebackUsd), openaiRow.value?.usd ?? 0),
)
const hasData = computed(() => rows.value.length > 0 || openaiRow.value !== null || !!props.check.microsoft)

const ms = computed(() => props.check.microsoft ?? null)
const msCredits = (n: number) => `${Math.round(n).toLocaleString('en-US')} credits`

function pct(v: number): string {
  const p = max.value > 0 ? Math.min(100, (v / max.value) * 100) : 0
  return `${p.toFixed(2)}%`
}
function hasMoney(r: { billUsd: number; chargebackUsd: number }): boolean {
  return r.billUsd > 0.005 || r.chargebackUsd > 0.005
}
function delta(r: CompareRow): number {
  return r.chargebackUsd - r.billUsd
}
function matched(r: CompareRow): boolean {
  return Math.abs(delta(r)) < 0.005 && !r.unsettled
}

interface RenderedLane extends FinancePricedLane {
  foldedTitle?: string
}

function foldGroup(rows: FinancePricedLane[]): RenderedLane[] {
  const live = rows.filter((l) => l.usd !== 0)
  const folded = foldLaneTotals(
    live.map((l) => ({ lane: l.lane, label: l.label, value: l.usd })),
    { max: 5 },
  )
  const foldedTitle = folded.folded.map((f) => `${f.label} ${fmtUsd(f.total)}`).join(' · ')
  return folded.totals.map((t) => ({
    lane: t.lane,
    label: t.label,
    usd: t.value,
    ...(t.lane === FOLDED_LANE_ID ? { foldedTitle } : {}),
  }))
}

const copilotLanes = computed<RenderedLane[]>(() => foldGroup(props.check.copilotLanes ?? []))
const anthropicLanes = computed<RenderedLane[]>(() => foldGroup(props.check.anthropicLanes ?? []))
const lanesFor = (key: string): RenderedLane[] =>
  key === 'copilot' ? copilotLanes.value : anthropicLanes.value
const isUnclassified = (l: FinancePricedLane) => l.lane === COPILOT_UNCLASSIFIED_LANE

function laneSwatch(lane: string): string {
  if (lane === FOLDED_LANE_ID) return 'var(--carbon-3)'
  return lane in VENDOR_LANE_COLORS ? vendorLaneColor(lane as Vendor) : 'var(--carbon-3)'
}

const SOLID: Record<'hunger' | 'vision', string> = {
  hunger: 'bg-brand-hunger',
  vision: 'bg-brand-vision',
}
const DOT = SOLID
const TRACK: Record<'hunger' | 'vision', string> = {
  hunger: 'bg-brand-hunger/20',
  vision: 'bg-brand-vision/20',
}
</script>

<template>
  <UiCard
    v-if="hasData"
    data-testid="finance-bill-compare"
  >
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Bill vs chargeback by provider</div>
      <div class="text-[11px] text-carbon-3">What the vendor invoices vs what we charge back · this period</div>
    </div>

    <div class="mt-5 space-y-6">
      <div v-for="r in rows" :key="r.key" data-testid="finance-compare-row" :data-provider="r.key">
        <div class="flex items-center justify-between gap-3 mb-2.5">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0" :class="DOT[r.hue]" aria-hidden="true" />
            <span class="text-[13px] font-semibold text-carbon-1 truncate">{{ r.label }}</span>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span
              v-if="r.pending"
              class="px-1.5 py-px rounded bg-rag-amber/12 text-[#92400E] text-[10px] font-bold uppercase tracking-wide"
              title="Copilot pooled chargeback is held back from the per-Business Unit column until it is validated against the bill."
            >pending cutover</span>
            <template v-if="hasMoney(r)">
              <span
                v-if="matched(r)"
                class="inline-flex items-center gap-1 text-[11px] text-carbon-3 font-semibold tabular-nums"
              >
                <svg viewBox="0 0 20 20" fill="none" class="w-3 h-3" aria-hidden="true">
                  <path d="M4 10.5l4 4 8-9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                matched
              </span>
              <span
                v-else-if="r.unsettled"
                class="text-[11px] text-rag-amber font-bold"
              >unsettled</span>
              <span
                v-else
                class="text-[11px] text-rag-red font-bold tabular-nums"
              >Δ {{ fmtUsd(delta(r)) }}</span>
            </template>
          </div>
        </div>

        <div class="space-y-2">
          <div class="flex items-center gap-3">
            <span class="w-[86px] shrink-0 text-[10.5px] font-semibold uppercase tracking-[0.6px] text-carbon-3">Chargeback</span>
            <div class="flex-1 h-2.5 rounded-full bg-calm-2/60 overflow-hidden">
              <div class="h-full rounded-full" :class="SOLID[r.hue]" :style="{ width: pct(r.chargebackUsd) }" />
            </div>
            <span class="w-[68px] shrink-0 text-right text-[12px] font-semibold text-carbon tabular-nums">{{ fmtUsd(r.chargebackUsd) }}</span>
          </div>
          <div class="flex items-center gap-3">
            <span class="w-[86px] shrink-0 text-[10.5px] font-semibold uppercase tracking-[0.6px] text-carbon-3">Bill</span>
            <div class="flex-1 h-2.5 rounded-full bg-calm-2/60 overflow-hidden">
              <div class="h-full rounded-full" :class="TRACK[r.hue]" :style="{ width: pct(r.billUsd) }" />
            </div>
            <span class="w-[68px] shrink-0 text-right text-[12px] text-carbon-2 tabular-nums">{{ fmtUsd(r.billUsd) }}</span>
          </div>
        </div>

        <div
          v-if="lanesFor(r.key).length"
          class="mt-2.5 ml-[86px] flex flex-wrap gap-x-4 gap-y-1.5"
          :data-testid="`finance-compare-${r.key}-lanes`"
        >
          <span
            v-for="l in lanesFor(r.key)"
            :key="l.lane"
            class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2 tabular-nums"
            :class="{ 'cursor-help': l.foldedTitle }"
            :data-testid="`finance-compare-lane-${l.lane}`"
            :title="l.foldedTitle"
          >
            <span
              class="inline-block w-2 h-2 rounded-sm shrink-0"
              :style="{ background: laneSwatch(l.lane) }"
              aria-hidden="true"
            />
            {{ l.label }} · {{ fmtUsd(l.usd) }}
            <UiBadge
              v-if="isUnclassified(l)"
              kind="rag-amber"
              dot="amber"
              data-testid="finance-compare-unclassified-badge"
              title="Copilot bill lines matching no SKU classifier — in the bill total but excluded from every chargeable total until classified."
            >needs mapping</UiBadge>
          </span>
        </div>
      </div>

      <div v-if="openaiRow" data-testid="finance-compare-openai" data-provider="openai">
        <div class="flex items-center justify-between gap-3 mb-2.5">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0" style="background: var(--lane-openai)" aria-hidden="true" />
            <span class="text-[13px] font-semibold text-carbon-1 truncate">OpenAI</span>
          </div>
          <span class="text-[11px] text-carbon-2 font-semibold">{{ openaiRow.provisional ? 'provisional' : 'no invoice to compare' }}</span>
        </div>
        <div class="flex items-center gap-3">
          <span class="w-[86px] shrink-0 text-[10.5px] font-semibold uppercase tracking-[0.6px] text-carbon-3">Chargeback</span>
          <div v-if="openaiRow.usd !== null" class="flex-1 h-2.5 rounded-full bg-calm-2/60 overflow-hidden" data-testid="finance-compare-openai-bar">
            <div class="h-full rounded-full" :style="{ width: pct(openaiRow.usd), background: 'var(--lane-openai)' }" />
          </div>
          <span v-else class="flex-1 text-[11px] text-carbon-2">OpenAI gave no price for this period.</span>
          <span class="shrink-0 text-right text-[12px] font-semibold text-carbon tabular-nums">{{ openaiRow.text }}</span>
        </div>
        <div class="mt-2.5 sm:ml-[86px] text-[11px] text-carbon-2 leading-snug space-y-1">
          <p>
            This is priced usage, not an invoice.
            <span v-if="openaiRow.lines.length" class="tabular-nums">{{ openaiRow.lines.join(' · ') }}</span>
          </p>
          <p>{{ openaiRow.unmatched }}</p>
        </div>
      </div>

      <div v-if="ms" data-testid="finance-compare-microsoft" data-provider="microsoft">
        <div class="flex items-center justify-between gap-3 mb-2.5">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-sm shrink-0" style="background: var(--lane-m365)" aria-hidden="true" />
            <span class="text-[13px] font-semibold text-carbon-1 truncate">Microsoft 365 Copilot</span>
            <PreviewBadge />
          </div>
          <span class="text-[11px] text-carbon-3 font-semibold">counted, never charged</span>
        </div>
        <div class="space-y-1 text-[12px] text-carbon-2 tabular-nums">
          <div class="flex justify-between gap-3" data-testid="finance-microsoft-counted">
            <span>Counted from people's use ({{ msCredits(ms.countedCredits) }})</span>
            <span class="text-carbon font-semibold">
              <template v-if="ms.countedUsd !== null">{{ fmtUsd(ms.countedUsd) }} estimated</template>
              <template v-else>{{ ms.countedIncomplete }}</template>
            </span>
          </div>
          <div class="flex justify-between gap-3" data-testid="finance-microsoft-funding">
            <span>Company line from the funding report</span>
            <span class="text-carbon font-semibold">
              <template v-if="ms.fundingUsd !== null">{{ fmtUsd(ms.fundingUsd) }} estimated</template>
              <template v-else>dollars incomplete: {{ ms.fundingIncomplete.join(', ') }}</template>
            </span>
          </div>
          <div v-if="ms.gapUsd !== null" class="flex justify-between gap-3" data-testid="finance-microsoft-gap">
            <span>Funding not yet matched to named people</span>
            <span class="text-carbon font-semibold">{{ fmtUsd(ms.gapUsd) }}</span>
          </div>
          <p
            v-if="ms.fundingCaughtUp === false"
            class="text-[11px] text-carbon-3"
            data-testid="finance-microsoft-not-caught-up"
          >The funding report has not caught up: it is below what people's use counts so far, so the gap shows $0.00.</p>
        </div>
      </div>
    </div>
  </UiCard>
</template>
