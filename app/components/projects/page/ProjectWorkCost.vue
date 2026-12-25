<script setup lang="ts">
import { computed, ref } from 'vue'
import type { WorkItemsResponse } from '#shared/work/report'
import { fmtPct } from '../../../composables/useFormat'
import KitCard from '../../kit/KitCard.vue'
import KitDrawer from '../../kit/KitDrawer.vue'
import { kitFloorUsd, kitUsd } from '../../kit/format'
import KitAtLeast from '../../kit/KitAtLeast.vue'
import KitStatePill from '../../kit/KitStatePill.vue'
import ProjectWorkItems from '../ProjectWorkItems.vue'

const props = defineProps<{ report: Extract<WorkItemsResponse, { has_work_items: true }>; base: string; windowQuery: Record<string, string | undefined>; spendUsd: number }>()
const emit = defineEmits<{ retry: [] }>()

const SHOWN = 4
const items = computed(() => props.report.items.slice(0, SHOWN))
const all = computed(() => props.report.items.length + props.report.items_hidden)
const biggest = computed(() => Math.max(0, ...items.value.filter((i) => !i.unpriced).map((i) => Number(i.cost_usd))))
const open = ref(false)
</script>

<template>
  <KitCard title="What each piece of work cost" data-testid="project-work-cost">
    <template #actions>
      <button type="button" class="rounded-lg border border-rule bg-white px-3 py-1.5 text-[13px] font-semibold text-brand-harmony hover:bg-brand-harmony-sheer" data-testid="work-cost-all" @click="open = true">All {{ all }}</button>
    </template>
    <table class="w-full table-fixed text-[13px] tabular-nums">
      <thead>
        <tr class="text-left text-[12px] text-carbon-3">
          <th scope="col" class="py-1 font-semibold sm:w-[34%]">Work item</th>
          <th scope="col" class="hidden sm:table-cell"><span class="sr-only">Share of the biggest</span></th>
          <th scope="col" class="w-14 text-right font-semibold sm:w-16">Rework</th>
          <th scope="col" class="w-[5.5rem] text-right font-semibold sm:w-28"><span class="sr-only">Delivered</span></th>
          <th scope="col" class="w-14 text-right font-semibold sm:w-20">Cost</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="i in items" :key="i.work_item" class="border-t border-calm-2" :data-testid="`work-cost-${i.work_item}`">
          <th scope="row" class="break-words py-2 text-left font-semibold text-carbon sm:truncate" :title="i.work_item">{{ i.work_item }}</th>
          <td class="hidden pr-3 sm:table-cell" aria-hidden="true"><span v-if="!i.unpriced" class="block h-2 rounded-sm bg-use" :style="{ width: `${biggest > 0 ? (Number(i.cost_usd) / biggest) * 100 : 0}%` }" /></td>
          <td class="text-right" :class="i.rework_warn ? 'font-bold text-rag-amber' : 'text-carbon-3'">{{ i.rework_share === null ? 'n/a' : fmtPct(i.rework_share) }}</td>
          <td class="text-right text-carbon-3"><KitStatePill v-if="i.delivered" state="on-budget" label="Delivered" class="px-2! text-[12px]!" /><template v-else>Open</template></td>
          <td class="text-right font-semibold"><template v-if="i.unpriced && Number(i.cost_usd) <= 0">No price yet</template><template v-else>{{ i.unpriced ? kitFloorUsd(Number(i.cost_usd)) : kitUsd(Number(i.cost_usd)) }}<KitAtLeast v-if="i.unpriced" /></template></td>
        </tr>
      </tbody>
    </table>
    <p class="mt-2 text-[12px] text-carbon-3">
      <template v-if="report.unpriced && Number(report.work_item_total_usd) <= 0">No price yet for what names a work item.</template>
      <template v-else-if="report.unpriced">At least {{ kitFloorUsd(Number(report.work_item_total_usd)) }} names a work item.</template>
      <template v-else>{{ kitUsd(Number(report.work_item_total_usd)) }} of {{ kitUsd(spendUsd) }} names a work item.</template>
      Everyone's work is shown.
    </p>
    <KitDrawer :open="open" title="Cost per work item" @close="open = false">
      <ProjectWorkItems :report="report" :base="base" :window-query="windowQuery" initially-open @retry="emit('retry')" />
    </KitDrawer>
  </KitCard>
</template>
