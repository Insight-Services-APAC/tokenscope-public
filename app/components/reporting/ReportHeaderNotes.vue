<script setup lang="ts">
import { computed } from 'vue'
import UiBadge from '../ui/Badge.vue'
import SettlingStateChip from './SettlingStateChip.vue'
import CoverageMarker from './CoverageMarker.vue'
import { PLACEMENT_NOTE, REPORT_LANE_CAPTIONS } from './lane-captions'
import type { ReportLane } from '../../composables/useReportState'
import type { ProviderState, ReportCoverageMeta } from '#shared/reports/types'

const props = withDefaults(
  defineProps<{
    providerStates?: ProviderState[]
    coverage?: ReportCoverageMeta | null
    placementNote?: boolean
    lane?: ReportLane
  }>(),
  { providerStates: () => [], coverage: null, placementNote: false, lane: 'usage' },
)

const settlingWord = computed<string | null>(() => {
  const states = props.providerStates.map((p) => p.state)
  if (states.length === 0) return null
  if (states.includes('estimated')) return 'Estimated'
  if (states.includes('settling')) return 'Settling'
  return 'Provisional'
})

const coverageWord = computed<string | null>(() => {
  const c = props.coverage
  if (!c || c.applicable !== true || c.denominator != null) return null
  return c.stale ? 'Coverage out of date' : 'Coverage unknown'
})

const chipWord = computed(() => settlingWord.value ?? coverageWord.value)

const laneCaption = computed(() => REPORT_LANE_CAPTIONS[props.lane])
</script>

<template>
  <details v-if="chipWord" class="group" data-testid="report-header-notes">
    <summary
      class="inline-flex items-center cursor-pointer list-none rounded
             focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
      data-testid="report-header-notes-trigger"
    >
      <UiBadge
        kind="rag-amber"
        dot="amber"
        class="underline decoration-dotted underline-offset-2 group-open:decoration-solid"
      >{{ chipWord }}</UiBadge>
    </summary>

    <div
      class="mt-2 max-w-[46rem] rounded-lg border border-calm-2 bg-paper px-3 py-2.5 space-y-2"
      data-testid="report-header-notes-panel"
    >
      <div v-if="providerStates.length" class="flex flex-col gap-1">
        <SettlingStateChip
          v-for="p in providerStates"
          :key="p.vendor"
          :state="p.state"
          :horizon-date="p.settlesAt"
          :vendor="p.vendor"
          :data-testid="`notes-settling-${p.vendor}`"
        />
      </div>

      <CoverageMarker :coverage="coverage" />

      <p v-if="placementNote" class="text-[11px] leading-snug text-carbon-3" data-testid="notes-placement">
        {{ PLACEMENT_NOTE }}
      </p>

      <p v-if="laneCaption" class="text-[11px] leading-snug text-carbon-3" data-testid="notes-lane-caption">
        {{ laneCaption }}
      </p>
    </div>
  </details>
</template>

<style scoped>
summary::-webkit-details-marker {
  display: none;
}
</style>
