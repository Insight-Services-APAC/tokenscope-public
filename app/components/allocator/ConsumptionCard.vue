<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import UiPbar from '../ui/Pbar.vue'
import UiBadge from '../ui/Badge.vue'
import { ragOf, ragLabel } from '../../composables/useRagState'
import { fmtUsd } from '../../composables/useFormat'
import { codexUsdText, lowerBoundPctText } from '../ai-budget/view-state'

const props = withDefaults(
  defineProps<{
    usedUsd: number
    totalUsd: number
    reconciledUsd?: number
    lowerBound?: boolean
  }>(),
  { reconciledUsd: 0, lowerBound: false },
)

const pct = computed(() => (props.totalUsd > 0 ? props.usedUsd / props.totalUsd : 0))
const sev = computed(() => ragOf(pct.value))
const isOver = computed(() => pct.value > 1)
// why(invariant): a total that leaves out unpriced usage can show it is near or over budget, never that it is under, so the green state is withheld.
const showStatus = computed(() => !props.lowerBound || sev.value !== 'green')
const statusLabel = computed(() => ragLabel(pct.value))
const overByUsd = computed(() => Math.max(0, props.usedUsd - props.totalUsd))
</script>

<template>
  <UiCard
    :accent="sev === 'red' ? 'hunger' : sev === 'amber' ? 'hunger' : 'harmony'"
    data-testid="consumption-card"
  >
    <div class="flex items-center justify-between">
      <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3">
        Consumption to date
      </div>
      <UiBadge
        v-if="showStatus"
        :kind="sev === 'red' ? 'rag-red' : sev === 'amber' ? 'rag-amber' : 'rag-green'"
        data-testid="consumption-status"
      >
        {{ statusLabel }}
      </UiBadge>
    </div>
    <div
      class="text-[32px] font-bold text-carbon mt-2 leading-[1]"
      style="font-variant-numeric: tabular-nums"
    >
      {{ codexUsdText(usedUsd, lowerBound) }}
    </div>
    <div class="text-xs text-carbon-2 mt-1" style="font-variant-numeric: tabular-nums">
      of {{ fmtUsd(totalUsd) }} ({{ lowerBound && totalUsd > 0 ? lowerBoundPctText(usedUsd, totalUsd) : `${Math.round(pct * 100)}%` }})
    </div>
    <div v-if="lowerBound" class="text-[11px] text-carbon-3 mt-1" data-testid="consumption-lower-bound">
      Some OpenAI Codex usage has no price yet, so it is not in this total.
    </div>
    <div
      v-if="reconciledUsd > 0"
      class="text-[11px] text-carbon-3 mt-1"
      data-testid="consumption-reconciled-share"
      title="Reconciled from provider usage rather than emitted telemetry: counted in full, and the same figure the project page shows."
    >
      incl. {{ fmtUsd(reconciledUsd) }} reconciled from provider usage
    </div>
    <UiPbar
      :pct="pct"
      size="lg"
      class="mt-4"
      :neutral="!showStatus"
      :value-text="lowerBound && totalUsd > 0 ? lowerBoundPctText(usedUsd, totalUsd) : undefined"
    />
    <div
      v-if="isOver"
      class="mt-4 p-3 rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 text-xs text-brand-heart leading-relaxed"
      data-testid="consumption-over-banner"
    >
      <span class="font-bold">{{ codexUsdText(overByUsd, lowerBound) }} over.</span>
      Project is over budget. Add a top-up below, or talk to the team.
      TokenScope won't block sessions.
    </div>
  </UiCard>
</template>
