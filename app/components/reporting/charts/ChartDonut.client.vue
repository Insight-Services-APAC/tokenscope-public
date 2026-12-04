<script setup lang="ts">
import { computed, ref } from 'vue'
import { useChartTheme } from './useChartTheme'
import { useChartPrintFit, type PrintFitChart } from './useChartPrintFit'
import { escapeHtml } from './chart-utils'

export interface DonutSlice {
  name: string
  value: number
  key?: string
  color?: string
}

const props = withDefaults(
  defineProps<{
    slices: DonutSlice[]
    centerLabel?: string
    centerValue?: string
    valueFormat?: (v: number) => string
    height?: number
    legend?: boolean
  }>(),
  {
    centerLabel: undefined,
    centerValue: undefined,
    valueFormat: undefined,
    height: 200,
    legend: true,
  },
)

const { baseOption, colorForKey, readVar } = useChartTheme()

const fmt = (v: number) => (props.valueFormat ? props.valueFormat(v) : String(v))

const shown = computed(() => props.slices.filter((s) => s.value > 0))
const total = computed(() => shown.value.reduce((a, s) => a + s.value, 0))
const hasData = computed(() => total.value > 0)

function sliceColor(s: DonutSlice): string {
  return s.color || colorForKey(s.key ?? s.name)
}

const legendRows = computed(() =>
  shown.value.map((s) => ({
    name: s.name,
    color: sliceColor(s),
    pct: total.value > 0 ? Math.round((s.value / total.value) * 100) : 0,
  })),
)

const option = computed<ECOption>(() => {
  const surface = readVar('--paper') || '#ffffff'
  const carbon = readVar('--carbon')
  const carbon3 = readVar('--carbon-3')
  const font = readVar('--font-sans')

  return {
    ...baseOption({ tooltipTrigger: 'item' }),
    grid: undefined,
    ...(props.centerValue || props.centerLabel
      ? {
          graphic: [
            {
              type: 'text',
              left: 'center',
              top: 'center',
              z: 10,
              style: {
                text: props.centerValue ?? '',
                fill: carbon,
                font: `700 18px ${font}`,
                textAlign: 'center',
                textVerticalAlign: 'middle',
              },
            },
            {
              type: 'text',
              left: 'center',
              top: '58%',
              z: 10,
              style: {
                text: props.centerLabel ?? '',
                fill: carbon3,
                font: `400 11px ${font}`,
                textAlign: 'center',
              },
            },
          ],
        }
      : {}),
    tooltip: {
      ...(baseOption({ tooltipTrigger: 'item' }).tooltip as Record<string, unknown>),
      formatter: (raw: unknown) => {
        const p = raw as { name?: string; value?: unknown; percent?: number; marker?: string }
        const v = typeof p.value === 'number' ? fmt(p.value) : ''
        const pct = typeof p.percent === 'number' ? ` · ${p.percent}%` : ''
        return (
          `${p.marker ?? ''}${escapeHtml(p.name ?? '')}` +
          `&nbsp;&nbsp;<b>${escapeHtml(v)}</b>${escapeHtml(pct)}`
        )
      },
    },
    series: [
      {
        type: 'pie',
        radius: ['62%', '86%'],
        center: ['50%', '50%'],
        avoidLabelOverlap: false,
        label: { show: false },
        labelLine: { show: false },
        itemStyle: { borderColor: surface, borderWidth: 2, borderRadius: 4 },
        data: shown.value.map((s) => ({
          name: s.name,
          value: s.value,
          itemStyle: { color: sliceColor(s) },
        })),
      },
    ],
  }
})

const chartRef = ref<PrintFitChart | null>(null)
useChartPrintFit(chartRef)
</script>

<template>
  <div class="flex items-center gap-4" data-testid="chart-donut">
    <ClientOnly>
      <VChart
        v-if="hasData"
        ref="chartRef"
        :option="option"
        :style="{ width: `${height}px`, height: `${height}px`, flex: '0 0 auto' }"
        autoresize
        :aria-label="`Composition — ${centerValue ?? ''} ${centerLabel ?? ''}`.trim()"
        data-testid="chart-donut-svg"
      />
      <p v-else class="text-xs text-carbon-3 italic py-6" data-testid="chart-donut-empty">
        Nothing here yet.
      </p>
      <template #fallback>
        <div
          :style="{ width: `${height}px`, height: `${height}px` }"
          class="animate-pulse bg-calm-1/40 rounded-full shrink-0"
        />
      </template>
    </ClientOnly>

    <ul v-if="hasData && legend" class="space-y-1 min-w-0">
      <li
        v-for="l in legendRows"
        :key="l.name"
        class="flex items-center gap-1.5 text-[11px] text-carbon-2"
      >
        <span
          class="inline-block w-2 h-2 rounded-sm shrink-0"
          :style="{ background: l.color }"
          aria-hidden="true"
        />
        <span class="truncate">{{ l.name }}</span>
        <span class="text-carbon-3 shrink-0">{{ l.pct }}%</span>
      </li>
    </ul>
  </div>
</template>
