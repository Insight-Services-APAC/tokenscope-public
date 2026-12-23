<script setup lang="ts">
import { computed } from 'vue'
import UsageDayPanel from './DayPanel.vue'
import { useDayPanel } from '../../composables/useDayPanel'

const props = defineProps<{
  series: { day: string; cost_usd: string }[]
  windows: number[]
  windowDays: number
  endDay: string | null
  partialDay?: string | null
  incomplete?: boolean
  emptyLabel: string
}>()
const emit = defineEmits<{ 'update:windowDays': [days: number] }>()

const { openDay, chartEl, open, close } = useDayPanel()
const stillFilling = computed(() => openDay.value === props.partialDay)
</script>

<template>
  <UiCard data-testid="trend-card">
    <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
      <slot name="title" />
      <div class="flex items-center gap-2 print:hidden" role="group" aria-label="Days shown">
        <button
          v-for="w in windows"
          :key="w"
          type="button"
          class="text-[12px] px-2.5 py-1 rounded border"
          :class="windowDays === w ? 'border-brand-harmony text-brand-harmony font-bold' : 'border-calm-2 text-carbon-3'"
          :aria-pressed="windowDays === w"
          :data-testid="`window-${w}`"
          @click="emit('update:windowDays', w)"
        >{{ w }} days</button>
      </div>
    </div>
    <slot name="summary" />
    <div ref="chartEl">
      <ChartsTrendArea
        v-if="endDay"
        :series="series"
        :window-days="windowDays"
        :end-day="endDay"
        :partial-day="partialDay"
        :open-day="openDay"
        offer-table
        selectable
        :peak-label="!incomplete"
        :empty-label="incomplete ? 'The usage on these days has no price yet.' : emptyLabel"
        @select-day="open"
      />
    </div>
    <p v-if="incomplete" class="text-[12px] text-carbon-3 mt-1" data-testid="series-incomplete">
      Some usage on these days has no price yet, so it isn't in these amounts.
    </p>
    <p class="text-[12px] text-carbon-3 mt-1">Choose a day to see what made it. <slot name="foot" /></p>
    <UsageDayPanel v-if="openDay" :day="openDay" :still-filling="stillFilling" @close="close" />
  </UiCard>
</template>
