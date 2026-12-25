<script setup lang="ts">
import { computed } from 'vue'
import type { VelocityState } from '#shared/schemas/usage'
import KitCard from '../../kit/KitCard.vue'
import { kitFloorUsd, kitUsd, shortPointName } from '../../kit/format'
import KitAtLeast from '../../kit/KitAtLeast.vue'
import { goingFromCube, previousMonthFigure, type Going } from './model'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'

const props = defineProps<{ outlook: ProjectOutlookResponse | null; velocity: VelocityState; mover?: string | null }>()

// why(invariant): without the cube only the two figures the velocity check works from are known, and they are about now, so a closed month has none.
const recent = computed<Going[]>(() => {
  if (props.outlook?.cube) return goingFromCube(props.outlook.cube)
  if (!props.outlook || props.outlook.frame.closed_month) return []
  const week = Number(props.velocity.current_week_usd)
  // why(invariant): a week with no price in it is a floor, and no average is made from one.
  return [
    ...(props.velocity.current_unpriced && week <= 0 ? [] : [{ label: 'Last 7 days', value: week, atLeast: props.velocity.current_unpriced }]),
    ...(props.velocity.baseline_unpriced ? [] : [{ label: 'A usual week of the last 4', value: Number(props.velocity.trailing_mean_usd) }]),
  ]
})
const items = computed<Going[]>(() => [...previousMonthFigure(props.outlook), ...recent.value])
const rising = computed(() => props.velocity.is_flagged && !props.outlook?.frame.closed_month)
</script>

<template>
  <KitCard v-if="items.length || rising || mover" title="How it is going" data-testid="project-going">
    <dl class="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
      <div v-for="i in items" :key="i.label">
        <dt class="text-[12px] text-carbon-3">{{ i.label }}</dt>
        <dd class="m-0 whitespace-nowrap text-[15px] font-bold tabular-nums text-carbon">{{ i.atLeast ? kitFloorUsd(i.value) : kitUsd(i.value) }}<KitAtLeast v-if="i.atLeast" /><span v-if="i.day" class="font-semibold">, {{ shortPointName(i.day) }}</span></dd>
      </div>
    </dl>
    <p v-if="rising" class="mt-3 text-[13px] text-rag-amber" data-testid="velocity-flag">
      Rising fast: the last 7 settled days are {{ Math.round((velocity.delta_pct ?? 0) * 100) }}% above the 4-week average.
    </p>
    <div v-if="mover" class="mt-2 flex flex-wrap items-center justify-between gap-3 text-[13px] text-carbon-2">
      <span data-testid="team-mover-sentence">{{ mover }}</span>
      <slot />
    </div>
  </KitCard>
</template>
