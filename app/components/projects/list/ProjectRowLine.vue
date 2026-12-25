<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectRow } from './model'
import KitAtLeast from '../../kit/KitAtLeast.vue'
import KitStatePill from '../../kit/KitStatePill.vue'
import { CLICK_NAME, CLICK_ROW } from '../../kit/clickable'
import { hatch, kitFloorUsd, kitUsd } from '../../kit/format'
import TotalsFreshnessChip from '../TotalsFreshnessChip.vue'
import ProjectPageLink from './ProjectPageLink.vue'
import ProjectRowNotes from './ProjectRowNotes.vue'

const props = defineProps<{ row: ProjectRow; scale: number }>()
const p = computed(() => props.row.card)
const pct = (v: number) => `${props.scale > 0 ? Math.min(100, (v / props.scale) * 100) : 0}%`
const ahead = computed(() => (props.row.forecast !== null && props.row.forecast > props.row.used ? props.row.forecast - props.row.used : 0))
const aheadFill = hatch('var(--use-hatch)', 'var(--use-hatch-bg)')
</script>

<template>
  <li
    class="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2.5 tabular-nums lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_6rem_6rem_6rem_13rem_7.5rem]"
    :class="CLICK_ROW"
    :data-testid="`project-row-${p.code}`"
  >
    <div class="min-w-0">
      <p class="truncate font-semibold text-carbon" :class="CLICK_NAME" :title="p.display_name">{{ p.display_name }}</p>
      <p class="text-[11px] text-carbon-3">{{ p.code }} · me {{ !row.atLeast ? kitUsd(row.mine) : row.mine > 0 ? `at least ${kitFloorUsd(row.mine)}` : 'Unknown' }}</p>
      <ProjectRowNotes :row="row" />
    </div>
    <div class="relative col-span-full h-2 rounded-sm bg-track lg:col-span-1" aria-hidden="true">
      <span class="absolute inset-y-0 left-0 rounded-l-sm bg-use" :style="{ width: pct(row.used) }" />
      <span v-if="ahead > 0" class="absolute inset-y-0" :style="{ left: pct(row.used), width: pct(ahead), background: aheadFill }" />
      <span v-if="row.budget !== null" class="absolute -inset-y-1 w-0.5 bg-carbon" :style="{ left: pct(row.budget) }" />
    </div>
    <span class="font-semibold lg:text-right" :data-testid="`spend-line-${p.code}`">{{ row.atLeast && row.used <= 0 ? 'No price yet' : row.atLeast ? kitFloorUsd(row.used) : kitUsd(row.used) }}<KitAtLeast v-if="row.atLeast && row.used > 0" /></span>
    <span class="text-[13px] text-carbon-3 lg:text-right"><template v-if="row.forecast !== null && row.forecast > 0"><span class="lg:sr-only">Month end </span>{{ kitUsd(row.forecast) }}</template></span>
    <span class="text-[13px] text-carbon-3 lg:text-right">{{ row.budget === null ? 'no budget' : `of ${kitUsd(row.budget)}` }}</span>
    <span class="flex flex-wrap items-center gap-1">
      <KitStatePill v-if="row.rising" state="rising" data-testid="velocity-flag" />
      <KitStatePill :state="row.standing.state" :label="row.standing.label" :data-testid="`pace-${p.code}`" />
      <TotalsFreshnessChip :freshness="p.totals_freshness" show="chip" />
    </span>
    <ProjectPageLink :code="p.code" :name="p.display_name" stretched class="justify-self-end" />
  </li>
</template>
