<script setup lang="ts">
import { computed } from 'vue'
import {
  countsTowardsChip,
  countsTowardsFrozenReason,
  countsTowardsLine,
  countsTowardsName,
  countsTowardsWhy,
  type CountsTowards,
} from '#shared/usage/counts-towards'

const props = defineProps<{ value: CountsTowards }>()

const split = computed(() => props.value.parts.length > 1)
const spoken = computed(() => `Counts towards: ${countsTowardsLine(props.value)}`)
const frozenReason = computed(() => countsTowardsFrozenReason(props.value))
</script>

<template>
  <div data-testid="counts-towards">
    <ul class="space-y-0.5" :aria-label="spoken">
      <li
        v-for="(p, i) in value.parts"
        :key="`${p.basis}|${p.project_id ?? ''}|${i}`"
        class="flex flex-wrap items-baseline gap-x-1.5"
        :data-basis="p.basis"
      >
        <span v-if="split" class="text-[12px] text-carbon-2" style="font-variant-numeric: tabular-nums">{{ p.pct }}%</span>
        <span :class="p.basis === 'none' ? 'text-carbon-2' : 'font-semibold text-carbon'" data-testid="counts-towards-name">{{ countsTowardsName(p) }}</span>
        <span v-if="p.project_code && p.project_display_name" class="text-[11px] text-carbon-3 font-mono">{{ p.project_code }}</span>
        <span
          v-if="countsTowardsChip(p.basis)"
          class="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded text-carbon-2"
          :class="p.basis === 'assigned' ? 'bg-brand-vision/15' : 'bg-brand-harmony-sheer'"
          :title="countsTowardsWhy(p.basis)"
          data-testid="counts-towards-chip"
        >{{ countsTowardsChip(p.basis) }}</span>
        <span
          v-else
          class="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm/50 text-carbon-3"
          title="Nothing places this on a budget yet. Tag it to put it on one."
          data-testid="counts-towards-unallocated"
        >unallocated</span>
        <span
          v-if="p.project_ended"
          class="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-calm-2 text-carbon-2"
          title="This budget has ended. Usage on it stays there."
          data-testid="counts-towards-ended"
        >ended</span>
      </li>
    </ul>
    <p v-if="frozenReason" class="mt-1 max-w-[28rem] text-[11px] text-carbon-2" data-testid="counts-towards-frozen">
      {{ frozenReason }}
    </p>
  </div>
</template>
