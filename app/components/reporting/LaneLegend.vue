<script setup lang="ts">
import { computed } from 'vue'
import { vendorLaneColor, VENDOR_LANE_COLORS } from '../../composables/useChartScale'
import type { Vendor } from '#shared/usage/vendor'
import { FOLDED_LANE_ID } from './charts/fold-lanes'

export interface LaneLegendEntry {
  lane: string
  label: string
}

const props = defineProps<{ lanes: LaneLegendEntry[] }>()

function laneSwatch(lane: string): string {
  if (lane === FOLDED_LANE_ID) return 'var(--carbon-3)'
  if (lane in VENDOR_LANE_COLORS) return vendorLaneColor(lane as Vendor)
  return 'var(--carbon-3)'
}

const entries = computed(() =>
  props.lanes.map((l) => ({ ...l, color: laneSwatch(l.lane) })),
)
</script>

<template>
  <div
    v-if="entries.length >= 2"
    class="flex flex-wrap gap-x-4 gap-y-1.5"
    data-testid="lane-legend"
    role="list"
    aria-label="Lane colour legend"
  >
    <span
      v-for="e in entries"
      :key="e.lane"
      role="listitem"
      class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2"
      :data-testid="`lane-legend-${e.lane}`"
    >
      <span
        class="inline-block w-2 h-2 rounded-sm shrink-0"
        :style="{ background: e.color }"
        aria-hidden="true"
      />
      {{ e.label }}
    </span>
  </div>
</template>
