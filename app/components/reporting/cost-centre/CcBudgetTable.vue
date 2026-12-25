<script setup lang="ts">
import { chargeText } from '../charge-text'
import { codexUsdText } from '../../ai-budget/view-state'
import { computed } from 'vue'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import { costCentreBudgetState, type CostCentreBudgetState } from '#shared/reports/types'
import type { ReportLane } from '../../../composables/useReportState'
import type { CostCentreCard } from './cost-centre-view-types'
import { BU_LABEL } from '#shared/reports/vocabulary'

const props = withDefaults(
  defineProps<{
    cards: CostCentreCard[]
    lane?: ReportLane
  }>(),
  { lane: 'usage' },
)
const emit = defineEmits<{ select: [ccId: string] }>()

const isChargeback = computed(() => props.lane === 'chargeback')
const primaryLabel = computed(() => (isChargeback.value ? 'Chargeback' : 'Burn'))

type BudgetState = CostCentreBudgetState

interface RowVm {
  card: CostCentreCard
  state: BudgetState
  statusLabel: string
  hasAlloc: boolean
  fillPct: number
  utilLabel: string
  burnLabel: string
  runRate: string | null
  exhaustion: string | null
  zeroBurnTagged: boolean
}

const STATUS_LABEL: Record<BudgetState, string> = {
  over: 'Over budget',
  warn: 'Near budget',
  ok: 'On track',
  'not-started': 'Not started',
  none: 'No budget set',
}
const BAR_CLASS: Record<BudgetState, string> = {
  over: 'bg-rag-red',
  warn: 'bg-rag-amber',
  ok: 'bg-rag-green',
  'not-started': '',
  none: '',
}
const DOT_CLASS: Record<BudgetState, string> = {
  over: 'bg-rag-red',
  warn: 'bg-rag-amber',
  ok: 'bg-rag-green',
  'not-started': 'bg-carbon-3/50',
  none: 'bg-carbon-3/50',
}
const TEXT_CLASS: Record<BudgetState, string> = {
  over: 'text-rag-red',
  warn: 'text-rag-amber',
  ok: 'text-rag-green',
  'not-started': 'text-carbon-3',
  none: 'text-carbon-3',
}
const ACCENT_CLASS: Record<BudgetState, string> = {
  over: 'border-l-rag-red',
  warn: 'border-l-rag-amber',
  ok: 'border-l-transparent',
  'not-started': 'border-l-transparent',
  none: 'border-l-transparent',
}

const rows = computed<RowVm[]>(() => {
  const mapped = props.cards.map((card) => {
    const state = card.overBudget ? 'over' : costCentreBudgetState(card.utilisation)
    const hasAlloc = card.allocationUsd > 0 && card.utilisation != null
    return {
      card,
      state,
      statusLabel: STATUS_LABEL[state],
      hasAlloc,
      fillPct: hasAlloc ? Math.min((card.utilisation ?? 0) * 100, 100) : 0,
      utilLabel: hasAlloc ? fmtPct(card.utilisation) : '',
      burnLabel: codexUsdText(card.burnUsd, !!card.burnIncomplete),
      runRate: card.forecast ? fmtUsd(card.forecast.projectedUsd) : null,
      exhaustion: card.exhaustionDate,
      zeroBurnTagged: card.allocationUsd > 0 && card.burnUsd === 0,
    }
  })
  return isChargeback.value ? [...mapped].sort((a, b) => (b.card.chargeUsd ?? -Infinity) - (a.card.chargeUsd ?? -Infinity) || 0) : mapped
})

const LEGEND: { state: BudgetState; label: string }[] = [
  { state: 'over', label: 'Over' },
  { state: 'warn', label: 'Near' },
  { state: 'ok', label: 'On track' },
  { state: 'none', label: 'No budget' },
]
</script>

<template>
  <section
    class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] overflow-hidden"
    data-testid="cc-budget-table"
  >
    <header class="px-4 sm:px-5 py-4 border-b border-calm-1 flex items-baseline justify-between gap-4 flex-wrap">
      <div class="min-w-0">
        <h3 class="text-sm font-semibold text-carbon-1">Budget tracker</h3>
        <p class="text-[11px] text-carbon-3 mt-0.5">
          <template v-if="isChargeback">Chargeback per {{ BU_LABEL }} — select one to drill in.</template>
          <template v-else>Ranked by burn · select a {{ BU_LABEL }} to drill in.</template>
        </p>
        <p
          v-if="isChargeback"
          class="text-[11px] text-carbon-3 italic mt-0.5"
          data-testid="cc-budget-scope-note"
        >Budget health (burn vs allocation) is usage-based — switch to Usage.</p>
      </div>
      <ul v-if="!isChargeback" class="flex items-center gap-x-3 gap-y-1 flex-wrap" aria-label="Budget status legend">
        <li
          v-for="l in LEGEND"
          :key="l.state"
          class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2"
        >
          <span class="w-2 h-2 rounded-full shrink-0" :class="DOT_CLASS[l.state]" aria-hidden="true" />
          {{ l.label }}
        </li>
      </ul>
    </header>

    <ul class="divide-y divide-calm-1">
      <li v-for="(row, i) in rows" :key="row.card.id">
        <button
          type="button"
          class="group w-full text-left border-l-2 px-4 sm:px-5 py-3.5 flex flex-col gap-3 transition-colors hover:bg-brand-harmony-sheer/60 focus-visible:-outline-offset-2 focus-visible:bg-brand-harmony-sheer md:grid md:items-center md:gap-x-5 md:gap-y-0 md:grid-cols-[1.5rem_minmax(8rem,1.25fr)_6.5rem_minmax(9.5rem,1.9fr)_minmax(8rem,auto)_0.6rem]"
          :class="isChargeback ? 'border-l-transparent' : ACCENT_CLASS[row.state]"
          :data-testid="`cc-row-${row.card.code}`"
          :data-state="row.state"
          @click="emit('select', row.card.id)"
        >
          <span class="hidden md:flex items-center justify-center text-[12px] font-semibold text-carbon-3 tabular-nums">
            {{ i + 1 }}
          </span>

          <div class="min-w-0">
            <div class="text-[14px] font-semibold text-carbon truncate group-hover:text-brand-harmony transition-colors">
              {{ row.card.displayName }}
            </div>
            <div class="text-[11px] uppercase tracking-[0.6px] text-carbon-3">
              {{ row.card.regionCode.toUpperCase() }}
            </div>
          </div>

          <div class="md:text-right">
            <div class="md:hidden text-[10px] font-bold uppercase tracking-[1px] text-carbon-3 mb-0.5">{{ primaryLabel }}</div>
            <div class="text-[16px] font-bold tabular-nums text-carbon leading-none">
              {{ isChargeback ? chargeText(row.card.chargeUsd, row.card.chargeIncomplete) : row.burnLabel }}
            </div>
            <div
              v-if="isChargeback"
              class="mt-1 text-[10px] text-carbon-3 uppercase tracking-[0.6px]"
            >chargeback</div>
            <div
              v-else-if="row.zeroBurnTagged"
              class="mt-1 text-[10px] text-carbon-3 italic"
              :data-testid="`cc-row-no-tagged-${row.card.code}`"
            >no tagged usage</div>
            <div
              v-if="isChargeback && row.card.m365"
              class="mt-1 text-[10px] text-carbon-3 normal-case tracking-normal md:whitespace-nowrap"
              :data-testid="`cc-row-m365-${row.card.code}`"
              :title="row.card.m365.dollarsIncomplete"
            >
              <span class="inline-block w-1.5 h-1.5 rounded-full mr-1" style="background: var(--lane-m365)" aria-hidden="true" />
              Microsoft 365 Copilot
              <template v-if="row.card.m365.dollarsIncomplete">{{ Math.round(row.card.m365.credits).toLocaleString('en-US') }} credits, {{ row.card.m365.dollarsIncomplete }}</template>
              <template v-else>{{ fmtUsd(row.card.m365.indicativeUsd) }}</template>
              (indicative, not charged)
            </div>
          </div>

          <div class="min-w-0">
            <div
              v-if="!isChargeback && row.card.burnIncomplete"
              class="text-[11px] text-carbon-3"
              :data-testid="`cc-row-incomplete-${row.card.code}`"
            >
              <span v-if="row.card.overBudget" class="block font-semibold text-rag-red">Over budget</span>
              <template v-else>No budget status: </template>{{ row.card.burnIncomplete }}.
              <template v-if="row.card.allocationUsd > 0">{{ fmtUsd(row.card.allocationUsd) }} allocated.</template>
            </div>
            <template v-else-if="!isChargeback">
              <div class="flex items-center justify-between gap-2 mb-1">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold" :class="TEXT_CLASS[row.state]">
                  <span class="w-1.5 h-1.5 rounded-full shrink-0" :class="DOT_CLASS[row.state]" aria-hidden="true" />
                  {{ row.statusLabel }}
                </span>
                <span v-if="row.hasAlloc" class="text-[11px] font-semibold tabular-nums" :class="TEXT_CLASS[row.state]">
                  {{ row.utilLabel }}
                </span>
              </div>

              <div v-if="row.hasAlloc" class="h-2 rounded-full bg-calm-1 overflow-hidden" role="presentation">
                <div class="h-full rounded-full" :class="BAR_CLASS[row.state]" :style="{ width: `${row.fillPct}%` }" />
              </div>
              <div v-else class="h-2 rounded-full border border-dashed border-calm" />

              <div class="mt-1 text-[11px] text-carbon-3 truncate">
                <template v-if="row.hasAlloc">of {{ fmtUsd(row.card.allocationUsd) }} allocated</template>
                <template v-else>Set an allocation to track burn against budget</template>
              </div>
            </template>
            <div
              v-else
              class="text-[11px] text-carbon-3 truncate"
              :data-testid="`cc-row-alloc-${row.card.code}`"
            >
              <template v-if="row.hasAlloc">of {{ fmtUsd(row.card.allocationUsd) }} allocated</template>
              <template v-else>No budget set</template>
            </div>
          </div>

          <div class="md:text-right space-y-1">
            <template v-if="!isChargeback">
              <div v-if="row.runRate" class="tabular-nums">
                <span class="md:hidden text-[10px] font-bold uppercase tracking-[1px] text-carbon-3 mr-1">Run-rate</span>
                <span class="text-[13px] text-carbon-2">on track for </span>
                <span class="text-[13px] font-semibold text-carbon">{{ row.runRate }}</span>
              </div>
              <div
                v-if="row.exhaustion"
                class="inline-flex items-center gap-1 text-[11px] font-semibold text-rag-amber"
                :data-testid="`cc-row-exhaustion-${row.card.code}`"
              >
                <span aria-hidden="true">⚠</span> budget runs out ~{{ row.exhaustion }}
              </div>
              <div v-else-if="!row.runRate && !row.card.burnIncomplete" class="text-[11px] text-carbon-3 italic">actual for the month</div>
            </template>
          </div>

          <span class="hidden md:flex items-center justify-center text-carbon-3 group-hover:text-brand-harmony transition-colors" aria-hidden="true">
            ›
          </span>
        </button>
      </li>
    </ul>
  </section>
</template>
