<script setup lang="ts">
import { computed, ref } from 'vue'
import { useChartTheme } from './useChartTheme'
import { useChartPrintFit, type PrintFitChart } from './useChartPrintFit'
import { escapeHtml } from './chart-utils'

export interface RankedRowSegment {
  key: string
  label: string
  value: number
  color: string
}

export interface RankedRow {
  label: string
  value: number
  // why(invariant): the row's own words for its value, for an amount that is a lower bound.
  valueText?: string
  meta?: unknown
  segments?: RankedRowSegment[]
}

const props = withDefaults(
  defineProps<{
    rows: RankedRow[]
    max?: number
    valueFormat?: (v: number) => string
    topN?: number
    otherLabel?: string
    clickable?: boolean
    height?: number
  }>(),
  {
    max: undefined,
    valueFormat: undefined,
    topN: undefined,
    otherLabel: 'Other',
    clickable: false,
    height: undefined,
  },
)

const emit = defineEmits<{ select: [row: RankedRow] }>()

const { baseOption, magnitudeColor, readVar } = useChartTheme()

const fmt = (v: number) => (props.valueFormat ? props.valueFormat(v) : String(v))

const rowText = (r: RankedRow | undefined) => r?.valueText ?? fmt(r?.value ?? 0)

const displayRows = computed<RankedRow[]>(() => {
  const rows = props.rows
  if (!props.topN || rows.length <= props.topN) return rows
  const sorted = [...rows].sort((a, b) => b.value - a.value)
  const head = sorted.slice(0, props.topN)
  const tail = sorted.slice(props.topN)
  const otherValue = tail.reduce((a, r) => a + (r.value || 0), 0)
  return otherValue > 0
    ? [...head, { label: props.otherLabel, value: otherValue, meta: undefined }]
    : head
})

const hasData = computed(
  () => displayRows.value.length > 0 && displayRows.value.some((r) => r.value > 0),
)

const isStacked = computed(() => displayRows.value.some((r) => (r.segments?.length ?? 0) > 0))

const segmentKeys = computed<{ key: string; label: string; color: string }[]>(() => {
  const color = magnitudeColor()
  const seen = new Map<string, { key: string; label: string; color: string }>()
  for (const r of displayRows.value) {
    for (const s of rowSegments(r, color)) {
      if (!seen.has(s.key)) seen.set(s.key, { key: s.key, label: s.label, color: s.color })
    }
  }
  return [...seen.values()]
})

const resolvedHeight = computed(
  () => props.height ?? Math.max(96, displayRows.value.length * 34 + 16),
)

function rowSegments(r: RankedRow, fallbackColor: string): RankedRowSegment[] {
  if (r.segments?.length) return r.segments
  return [{ key: '__unsegmented', label: r.label, value: r.value, color: fallbackColor }]
}

const option = computed<ECOption>(() => {
  const rows = displayRows.value
  const color = magnitudeColor()
  const carbon = readVar('--carbon')
  const carbon2 = readVar('--carbon-2')

  const yAxis = {
    type: 'category' as const,
    inverse: true,
    data: rows.map((r) => r.label),
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: {
      color: carbon2,
      fontSize: 12,
      width: 160,
      overflow: 'truncate' as const,
    },
  }
  const xAxis = {
    type: 'value' as const,
    max: props.max,
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { show: false },
    splitLine: { show: false },
  }

  if (isStacked.value) {
    const keys = segmentKeys.value
    const series = keys.map((seg, i) => ({
      type: 'bar' as const,
      name: seg.label,
      stack: 'total',
      data: rows.map((r) => rowSegments(r, color).find((s) => s.key === seg.key)?.value ?? 0),
      barMaxWidth: 22,
      itemStyle: { color: seg.color },
      label:
        i === keys.length - 1
          ? {
              show: true,
              position: 'right' as const,
              color: carbon,
              fontSize: 12,
              formatter: (p: { dataIndex?: number }) => rowText(rows[p.dataIndex ?? -1]),
            }
          : { show: false },
      cursor: props.clickable ? 'pointer' : 'default',
      emphasis: { focus: 'series' as const },
    }))
    return {
      ...baseOption({ tooltipTrigger: 'axis' }),
      grid: { top: 8, right: 56, bottom: 8, left: 8, containLabel: true },
      tooltip: {
        ...(baseOption({ tooltipTrigger: 'axis' }).tooltip as Record<string, unknown>),
        formatter: (raw: unknown) => {
          const arr = Array.isArray(raw) ? raw : [raw]
          const first = arr[0] as { dataIndex?: number; name?: string }
          const row = rows[first?.dataIndex ?? -1]
          if (!row) return ''
          const segLines = rowSegments(row, color)
            .filter((s) => s.value !== 0)
            .map(
              (s) =>
                `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${s.color};margin-right:4px"></span>` +
                `${escapeHtml(s.label)}&nbsp;&nbsp;<b>${escapeHtml(fmt(s.value))}</b>`,
            )
            .join('<br/>')
          return (
            `<b>${escapeHtml(row.label)}</b><br/>${segLines}` +
            `<br/><b>Total&nbsp;&nbsp;${escapeHtml(rowText(row))}</b>`
          )
        },
      },
      xAxis,
      yAxis,
      series,
    }
  }

  return {
    ...baseOption({ tooltipTrigger: 'item' }),
    grid: { top: 8, right: 56, bottom: 8, left: 8, containLabel: true },
    tooltip: {
      ...(baseOption({ tooltipTrigger: 'item' }).tooltip as Record<string, unknown>),
      formatter: (raw: unknown) => {
        const p = raw as { name?: string; value?: unknown; marker?: string; dataIndex?: number }
        const v = typeof p.value === 'number' ? (rows[p.dataIndex ?? -1]?.valueText ?? fmt(p.value)) : ''
        return (
          `${p.marker ?? ''}${escapeHtml(p.name ?? '')}` +
          `&nbsp;&nbsp;<b>${escapeHtml(v)}</b>`
        )
      },
    },
    xAxis,
    yAxis,
    series: [
      {
        type: 'bar',
        data: rows.map((r) => r.value),
        barMaxWidth: 22,
        itemStyle: { color, borderRadius: [0, 4, 4, 0] },
        label: {
          show: true,
          position: 'right',
          color: carbon,
          fontSize: 12,
          formatter: (p) => rows[p.dataIndex]?.valueText ?? fmt(Number(p.value ?? 0)),
        },
        cursor: props.clickable ? 'pointer' : 'default',
        emphasis: { focus: 'self' },
      },
    ],
  }
})

function onClick(params: unknown) {
  if (!props.clickable) return
  const p = params as { componentType?: string; dataIndex?: number }
  if (p.componentType !== 'series') return
  const row = displayRows.value[p.dataIndex ?? -1]
  if (row) emit('select', row)
}

const chartRef = ref<PrintFitChart | null>(null)
useChartPrintFit(chartRef)
</script>

<template>
  <ClientOnly>
    <VChart
      v-if="hasData"
      ref="chartRef"
      :option="option"
      :style="{ height: `${resolvedHeight}px`, width: '100%' }"
      autoresize
      :aria-label="
        isStacked
          ? `Ranked bars, stacked by surface — ${displayRows.length} rows, top: ${displayRows[0]?.label ?? 'none'}`
          : `Ranked bars — ${displayRows.length} rows, top: ${displayRows[0]?.label ?? 'none'}`
      "
      data-testid="chart-ranked-bar"
      @click="onClick"
    />
    <p
      v-else
      class="text-xs text-carbon-3 italic py-8 text-center"
      data-testid="chart-ranked-bar-empty"
    >
      No data to rank yet.
    </p>
    <template #fallback>
      <div
        :style="{ height: `${resolvedHeight ?? 160}px` }"
        class="w-full animate-pulse bg-calm-1/40 rounded-lg"
      />
    </template>
  </ClientOnly>
</template>
