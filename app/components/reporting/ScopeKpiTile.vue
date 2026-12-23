<script setup lang="ts">
import { computed } from 'vue'
import MonthSpark from '../charts/MonthSpark.vue'

const props = withDefaults(
  defineProps<{
    label: string
    value: string
    sub?: string
    note?: string
    noteSeparated?: boolean
    spark?: (number | null)[]
    sparkSpan?: number
    sparkPartial?: boolean
    sparkColor?: string
    deltaLabel?: string
    deltaBasis?: string
    deltaTrend?: 'up' | 'down' | 'flat'
    deltaEmpty?: string
    emphasis?: boolean
  }>(),
  {
    sub: undefined,
    note: undefined,
    noteSeparated: false,
    spark: undefined,
    sparkSpan: undefined,
    sparkPartial: undefined,
    sparkColor: undefined,
    deltaLabel: undefined,
    deltaBasis: undefined,
    deltaTrend: undefined,
    deltaEmpty: undefined,
    emphasis: false,
  },
)

const arrow = computed(() =>
  props.deltaTrend === 'up' ? '↑' : props.deltaTrend === 'down' ? '↓' : '',
)

const hasSparkSlot = computed(() => props.spark != null)
</script>

<template>
  <div
    class="bg-white rounded-xl border shadow-[0_1px_2px_rgba(62,51,45,0.03)] px-5 py-4 flex flex-col gap-1.5 min-w-0"
    :class="emphasis ? 'border-brand-harmony/40 ring-1 ring-brand-harmony/15' : 'border-calm-2/80'"
    data-testid="scope-kpi-tile"
  >
    <div class="flex items-center justify-between gap-2 min-w-0">
      <span class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3 truncate">
        {{ label }}
      </span>
    </div>

    <div class="flex items-baseline gap-1 text-carbon">
      <span class="text-[26px] leading-none font-bold tracking-[-0.5px] tabular-nums">
        {{ value }}
      </span>
    </div>

    <div
      v-if="sub || $slots['sub-badge']"
      class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] leading-snug text-carbon-2"
    >
      <span v-if="sub">{{ sub }}</span>
      <slot name="sub-badge" />
    </div>

    <div
      v-if="deltaLabel"
      class="text-[12px] leading-snug text-carbon-3 tabular-nums"
      data-testid="kpi-delta"
    >
      <span class="font-bold text-carbon-2">
        <span v-if="arrow" aria-hidden="true">{{ arrow }}&nbsp;</span>{{ deltaLabel }}
      </span>
      <span v-if="deltaBasis">&nbsp;{{ deltaBasis }}</span>
    </div>
    <div
      v-else-if="deltaEmpty"
      class="text-[12px] leading-snug text-carbon-3"
      data-testid="kpi-delta-empty"
    >{{ deltaEmpty }}</div>

    <div
      v-if="note"
      class="text-[11px] leading-snug text-carbon-2 tabular-nums"
      :class="noteSeparated ? 'mt-2 pt-2 border-t border-calm-2/70' : ''"
      data-testid="kpi-note"
    >{{ note }}</div>

    <div v-if="hasSparkSlot" class="pt-1 -mb-1 h-[30px]">
      <MonthSpark :data="spark!" :span="sparkSpan" :partial="sparkPartial" :color="sparkColor" :height="28" />
    </div>

    <div v-if="$slots.footer" class="mt-auto pt-2.5">
      <slot name="footer" />
    </div>
  </div>
</template>
