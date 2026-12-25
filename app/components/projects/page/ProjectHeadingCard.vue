<script setup lang="ts">
import { computed } from 'vue'
import { isSpendFloor } from '#shared/projects/spend-floor'
import KitCard from '../../kit/KitCard.vue'
import KitMonthLine from '../../kit/KitMonthLine.vue'
import OutlookChart from '../OutlookChart.vue'
import { monthDays } from './model'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'

const props = defineProps<{ outlook: ProjectOutlookResponse }>()

const month = computed(() => monthDays(props.outlook))
const title = computed(() => {
  const f = props.outlook.frame
  if (f.closed_month) return 'How the month went'
  return f.kind === 'month' ? 'Where the month is heading' : 'Where the project is heading'
})
</script>

<template>
  <KitCard :title="title" class="h-full" data-testid="outlook-chart-card">
    <KitMonthLine
      v-if="month"
      class="flex-1"
      :month="outlook.frame.from.slice(0, 7)"
      :days="month.days"
      :days-in-month="outlook.frame.days_total"
      :partial-last="month.partialLast"
      :forecast="outlook.forecast_end_usd === null ? null : Number(outlook.forecast_end_usd)"
      :budget="outlook.budget_usd === null ? null : Number(outlook.budget_usd)"
      :at-least="isSpendFloor(outlook)"
    />
    <!-- why(invariant): a frame of several months, or a budget that changed in it, is drawn with its budget history. -->
    <OutlookChart v-else wide :chart="outlook.chart" :used-usd="outlook.used_usd" :budget-usd="outlook.budget_usd" :lower-bound="isSpendFloor(outlook)" />
  </KitCard>
</template>
