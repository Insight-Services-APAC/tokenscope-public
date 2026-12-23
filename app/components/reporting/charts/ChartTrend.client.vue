<script setup lang="ts">
import { computed, ref } from 'vue'
import { useChartTheme } from './useChartTheme'
import { useChartPrintFit, type PrintFitChart } from './useChartPrintFit'
import { categoryUnion, escapeHtml, shortDay, trailingMean } from './chart-utils'

// why(invariant): y is null on a day nobody knows the amount of, drawn as a gap and never as 0; text says it, or "at least", in the tooltip.
export interface TrendPoint {
  x: string
  y: number | null
  text?: string
}
export interface TrendSeries {
  name: string
  key: string
  data: TrendPoint[]
  color?: string
  mean?: TrendPoint[]
}

const props = withDefaults(
  defineProps<{
    series: TrendSeries[]
    emptyLabel?: string
    forecastFrom?: string
    stacked?: boolean
    smooth?: boolean
    valueFormat?: (v: number) => string
    height?: number
    legend?: boolean
    totalTail?: TrendPoint[]
    trailingMeanDays?: number
    integerAxis?: boolean
  }>(),
  {
    forecastFrom: undefined,
    stacked: false,
    smooth: false,
    valueFormat: undefined,
    height: 260,
    legend: true,
    totalTail: undefined,
    trailingMeanDays: 0,
    integerAxis: false,
  },
)

const { baseOption, colorForKey, readVar } = useChartTheme()

const fmt = (v: number) => (props.valueFormat ? props.valueFormat(v) : String(v))

const categories = computed(() =>
  categoryUnion([...props.series.map((s) => s.data), props.totalTail ?? []]),
)

const forecastIdx = computed(() =>
  props.forecastFrom ? categories.value.indexOf(props.forecastFrom) : -1,
)

const hasData = computed(
  () =>
    props.series.length > 0 &&
    categories.value.length > 0 &&
    props.series.some((s) => s.data.some((p) => p.y === null || p.y > 0)),
)

const showLegend = computed(() => props.legend && props.series.length >= 2)

const meanDays = computed(() =>
  !props.stacked && props.trailingMeanDays >= 2 ? props.trailingMeanDays : 0,
)

const meanByIndex = computed<Array<Array<number | null> | null>>(() => {
  const w = meanDays.value
  if (!w) return props.series.map(() => null)
  const cats = categories.value
  const fi = forecastIdx.value
  return props.series.map((ser) => {
    const map = new Map(ser.data.map((p) => [p.x, p.y]))
    const actual = cats.map((c, i) =>
      fi >= 0 && i >= fi ? null : map.has(c) ? (map.get(c) as number | null) : 0,
    )
    const supplied = ser.mean ? new Map(ser.mean.map((p) => [p.x, p.y])) : null
    const d = supplied
      ? cats.map((c) => supplied.get(c) ?? null)
      : trailingMean(actual, w)
    return d.some((v) => v != null) ? d : null
  })
})

const textOf = (name: string, day: string | undefined): string | undefined =>
  props.series.find((s) => s.name === name)?.data.find((p) => p.x === day)?.text

const meanDrawn = computed(() => meanByIndex.value.some((d) => d !== null))

const option = computed<ECOption>(() => {
  const cats = categories.value
  const fi = forecastIdx.value
  const stacked = props.stacked
  const carbon3 = readVar('--carbon-3')
  const calm2 = readVar('--calm-2')

  const series: NonNullable<ECOption['series']> = []
  let bandPlaced = false

  props.series.forEach((ser, si) => {
    const color = ser.color ?? colorForKey(ser.key)
    const map = new Map(ser.data.map((p) => [p.x, p.y]))
    const aligned = cats.map((c) => (map.has(c) ? (map.get(c) as number | null) : 0))

    const actual = aligned.map((v, i) => (fi < 0 || i < fi ? v : null))
    const hasProjection = fi >= 0 && fi < cats.length
    const meanData = meanByIndex.value[si] ?? null

    series.push({
      name: ser.name,
      type: 'line',
      data: actual,
      smooth: props.smooth,
      showSymbol: false,
      symbol: 'circle',
      symbolSize: 8,
      connectNulls: false,
      lineStyle: meanData ? { width: 1, color, opacity: 0.3 } : { width: 2, color },
      itemStyle: { color },
      emphasis: { focus: 'series' },
      ...(stacked ? { stack: 'total', areaStyle: { color, opacity: 0.1 } } : {}),
      ...(!bandPlaced && hasProjection
        ? {
            markArea: {
              silent: true,
              itemStyle: { color: carbon3, opacity: 0.05 },
              data: [[{ xAxis: cats[fi] as string }, { xAxis: cats[cats.length - 1] as string }]],
            },
          }
        : {}),
    })
    if (!bandPlaced && hasProjection) bandPlaced = true

    if (hasProjection && !stacked) {
      const start = Math.max(0, fi - 1)
      const forecast = aligned.map((v, i) => (i >= start ? v : null))
      series.push({
        name: ser.name,
        type: 'line',
        data: forecast,
        smooth: props.smooth,
        showSymbol: false,
        connectNulls: false,
        lineStyle: { width: 2, color, type: 'dashed', opacity: 0.65 },
        itemStyle: { color, opacity: 0.65 },
        emphasis: { focus: 'series' },
      })
    }

    if (meanData) {
      series.push({
        name: ser.name,
        type: 'line',
        data: meanData,
        smooth: props.smooth,
        showSymbol: false,
        connectNulls: true,
        lineStyle: { width: 2.4, color },
        itemStyle: { color },
        emphasis: { focus: 'series' },
      })
    }
  })

  if (props.totalTail?.length) {
    const tailMap = new Map(props.totalTail.map((p) => [p.x, p.y]))
    series.push({
      name: 'Projected total',
      type: 'line',
      data: cats.map((c) => tailMap.get(c) ?? null),
      smooth: props.smooth,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { width: 2, color: carbon3, type: 'dashed', opacity: 0.8 },
      itemStyle: { color: carbon3, opacity: 0.8 },
      emphasis: { focus: 'series' },
    })
  }

  return {
    ...baseOption({ tooltipTrigger: 'axis' }),
    ...(showLegend.value
      ? {
          legend: {
            top: 0,
            icon: 'roundRect',
            itemWidth: 10,
            itemHeight: 3,
            itemGap: 16,
            textStyle: { color: readVar('--carbon-2'), fontSize: 12 },
            data: props.series.map((s) => s.name),
          },
          grid: { top: 36, right: 16, bottom: 24, left: 16, containLabel: true },
        }
      : {}),
    tooltip: {
      ...(baseOption({ tooltipTrigger: 'axis' }).tooltip as Record<string, unknown>),
      formatter: (raw: unknown) => {
        const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{
          axisValueLabel?: string
          dataIndex?: number
          seriesName?: string
          value?: unknown
          marker?: string
        }>
        if (!arr.length) return ''
        const idx = arr[0]?.dataIndex ?? -1
        const projected = fi >= 0 && idx >= fi
        const head = `${escapeHtml(shortDay(arr[0]?.axisValueLabel ?? ''))}${
          projected ? ' · projected' : ''
        }`
        const seen = new Set<string>()
        const rows: string[] = []
        for (const p of arr) {
          const v = p.value
          const name = p.seriesName ?? ''
          const said = textOf(name, cats[idx])
          if (!said && (v == null || typeof v !== 'number')) continue
          if (seen.has(name)) continue
          seen.add(name)
          rows.push(
            `<div style="display:flex;justify-content:space-between;gap:16px;line-height:1.6">` +
              `<span>${p.marker ?? ''}${escapeHtml(name)}</span>` +
              `<b>${escapeHtml(said ?? fmt(v as number))}</b></div>`,
          )
        }
        return `<div style="font-weight:600;margin-bottom:4px">${head}</div>${rows.join('')}`
      },
    },
    xAxis: {
      type: 'category',
      data: cats,
      boundaryGap: false,
      axisLine: { lineStyle: { color: readVar('--calm') } },
      axisTick: { show: false },
      axisLabel: { color: carbon3, fontSize: 10, formatter: (v: string) => shortDay(v) },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      ...(props.integerAxis ? { minInterval: 1 } : {}),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: carbon3, fontSize: 10, formatter: (v: number) => fmt(v) },
      splitLine: { lineStyle: { color: calm2, width: 1 } },
    },
    series,
  }
})

const chartRef = ref<PrintFitChart | null>(null)
useChartPrintFit(chartRef)
</script>

<template>
  <ClientOnly>
    <template v-if="hasData">
      <VChart
        ref="chartRef"
        :option="option"
        :style="{ height: `${height}px`, width: '100%' }"
        autoresize
        :aria-label="`Trend over time — ${series.map((s) => s.name).join(', ')}${
          meanDrawn ? `; daily, with a ${trailingMeanDays}-day trailing mean drawn bold` : ''
        }`"
        data-testid="chart-trend"
      />
      <p
        v-if="meanDrawn"
        class="mt-2 text-[11px] text-carbon-3"
        data-testid="chart-trend-mean-key"
      >
        faint = daily · <b class="text-carbon-2">bold = {{ trailingMeanDays }}-day mean</b>
      </p>
    </template>
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center" data-testid="chart-trend-empty">
      {{ emptyLabel ?? 'No spend in this window yet — the chart fills in as sessions land.' }}
    </p>
    <template #fallback>
      <div :style="{ height: `${height}px` }" class="w-full animate-pulse bg-calm-1/40 rounded-lg" />
    </template>
  </ClientOnly>
</template>
