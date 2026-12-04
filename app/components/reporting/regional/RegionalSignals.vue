<script setup lang="ts">
import UiCard from '../../ui/Card.vue'
import UiBadge from '../../ui/Badge.vue'
import DrillName from '../DrillName.vue'
import { teammateDrillTarget, NO_DRILL_GRANTS, type DrillFrame, type DrillGrants } from '../drill-contract'
import { fmtUsd, signedPct } from '../../../composables/useFormat'

interface Exception {
  teammateId: string
  name: string
  currentWeekUsd: number
  baselineMeanUsd: number
  deltaPct: number
  // why(rbac): the drill facts are optional; an absent one stays unknown and the shared drill contract fails closed
  isActive?: boolean
  isProvisional?: boolean
}

const props = withDefaults(
  defineProps<{
    exceptions: Exception[]
    velocityThreshold: number
    drillGrants?: DrillGrants
    drillFrame?: DrillFrame
  }>(),
  { drillGrants: () => NO_DRILL_GRANTS, drillFrame: () => ({ src: null }) },
)

function targetFor(e: Exception) {
  return teammateDrillTarget(
    props.drillGrants,
    {
      id: e.teammateId,
      isActive: e.isActive,
      isProvisional: e.isProvisional,
    },
    props.drillFrame,
  )
}

function isOver(deltaPct: number): boolean {
  return deltaPct >= 2 * (props.velocityThreshold ?? 0.25)
}
</script>

<template>
  <UiCard data-testid="regional-signals">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Signals</div>
      <div class="text-[11px] text-carbon-3">Current-week usage over the 4-week baseline by ≥ the governance dial</div>
    </div>

    <ul class="mt-2 divide-y divide-calm-1">
      <li
        v-for="e in exceptions"
        :key="e.teammateId"
        class="flex items-center justify-between gap-3 py-2"
        data-testid="regional-signal-row"
      >
        <div class="min-w-0">
          <div class="text-sm truncate">
            <DrillName :target="targetFor(e)" :label="e.name" />
          </div>
          <div class="text-[11px] text-carbon-3 tabular-nums">
            {{ fmtUsd(e.currentWeekUsd) }} this week · {{ fmtUsd(e.baselineMeanUsd) }} baseline
          </div>
        </div>
        <UiBadge
          :kind="isOver(e.deltaPct) ? 'rag-red' : 'rag-amber'"
          :dot="isOver(e.deltaPct) ? 'red' : 'amber'"
        >{{ signedPct(e.deltaPct) }}</UiBadge>
      </li>
    </ul>
  </UiCard>
</template>
