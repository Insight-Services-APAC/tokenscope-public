<script setup lang="ts">
import { computed, ref } from 'vue'
import { useChartTheme } from './useChartTheme'
import { useChartPrintFit, type PrintFitChart } from './useChartPrintFit'
import { escapeHtml, shortDay } from './chart-utils'
import { FOLDED_LANE_ID } from './fold-lanes'
import type { WeeklyLaneSeries } from './weekly-lanes'

const props = withDefaults(
  defineProps<{
    weeks: string[]
    series: WeeklyLaneSeries[]
    shareSeries?: WeeklyLaneSeries[]
    mode?: 'dual' | 'usd' | 'share'
    inProgressWeek?: string | null
    remainderItems?: Record<string, Array<{ lane: string; label: string; usd: number }>>
    valueFormat?: (v: number) => string
    height?: number
  }>(),
  {
    shareSeries: undefined,
    mode: 'usd',
    inProgressWeek: null,
    remainderItems: undefined,
    valueFormat: undefined,
    height: undefined,
  },
)

const { baseOption, colorForKey, readVar } = useChartTheme()

const GRID_LEFT = 56

const fmtUsdV = (v: number) => (props.valueFormat ? props.valueFormat(v) : String(v))
const fmtShare = (v: number) => `${v.toFixed(v % 1 === 0 ? 0 : 2)}%`

const isDual = computed(() => props.mode === 'dual')
const chartHeight = computed(() => props.height ?? (isDual.value ? 340 : 300))

const hasData = computed(
  () => props.weeks.length > 0 && props.series.some((s) => s.data.some((p) => p.y !== 0)),
)

function barData(s: WeeklyLaneSeries, color: string) {
  const byX = new Map(s.data.map((p) => [p.x, p.y]))
  return props.weeks.map((w) => {
    const value = byX.get(w) === null ? null : (byX.get(w) ?? 0)
    if (value === null || w !== props.inProgressWeek) return value
    return {
      value,
      itemStyle: { opacity: 0.45, borderColor: color, borderWidth: 1, borderType: 'dashed' as const },
    }
  })
}

const option = computed<ECOption>(() => {
  const carbon3 = readVar('--carbon-3')
  const calm = readVar('--calm')
  const calm2 = readVar('--calm-2')

  const activeMode = props.mode
  const shareAvailable = (props.shareSeries?.length ?? 0) > 0
  const showUsd = activeMode !== 'share'
  const showShare = (activeMode === 'dual' || activeMode === 'share') && shareAvailable

  const axisLabel = {
    color: carbon3,
    fontSize: 10,
    formatter: (v: string) => shortDay(v),
  }
  const grids: Record<string, unknown>[] = []
  const xAxes: Record<string, unknown>[] = []
  const yAxes: Record<string, unknown>[] = []
  const series: NonNullable<ECOption['series']> = []

  let gridIdx = -1
  if (showUsd) {
    gridIdx++
    grids.push(
      showShare && activeMode === 'dual'
        ? { top: 8, right: 16, bottom: '44%', left: GRID_LEFT }
        : { top: 16, right: 16, bottom: 28, left: GRID_LEFT },
    )
    xAxes.push({
      type: 'category',
      gridIndex: gridIdx,
      data: props.weeks,
      axisLine: { lineStyle: { color: calm } },
      axisTick: { show: false },
      axisLabel: showShare && activeMode === 'dual' ? { show: false } : axisLabel,
      splitLine: { show: false },
    })
    yAxes.push({
      type: 'value',
      gridIndex: gridIdx,
      min: 0,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: carbon3, fontSize: 10, formatter: (v: number) => fmtUsdV(v) },
      splitLine: { lineStyle: { color: calm2, width: 1 } },
    })
    for (const s of props.series) {
      const color = colorForKey(s.key)
      series.push({
        name: s.name,
        type: 'bar',
        stack: 'usd',
        xAxisIndex: gridIdx,
        yAxisIndex: gridIdx,
        data: barData(s, color),
        itemStyle: { color },
        barMaxWidth: 36,
        emphasis: { focus: 'series' },
      })
    }
  }
  if (showShare) {
    gridIdx++
    grids.push(
      activeMode === 'dual'
        ? { top: '62%', right: 16, bottom: 28, left: GRID_LEFT }
        : { top: 16, right: 16, bottom: 28, left: GRID_LEFT },
    )
    xAxes.push({
      type: 'category',
      gridIndex: gridIdx,
      data: props.weeks,
      axisLine: { lineStyle: { color: calm } },
      axisTick: { show: false },
      axisLabel,
      splitLine: { show: false },
    })
    yAxes.push({
      type: 'value',
      gridIndex: gridIdx,
      min: 0,
      max: 100,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: carbon3, fontSize: 10, formatter: (v: number) => `${v}%` },
      splitLine: { lineStyle: { color: calm2, width: 1 } },
    })
    for (const s of props.shareSeries ?? []) {
      const color = colorForKey(s.key)
      series.push({
        name: s.name,
        type: 'bar',
        stack: 'share',
        xAxisIndex: gridIdx,
        yAxisIndex: gridIdx,
        data: barData(s, color),
        itemStyle: { color },
        barMaxWidth: 36,
        emphasis: { focus: 'series' },
      })
    }
  }

  const shareByKeyWeek = new Map<string, number>()
  for (const s of props.shareSeries ?? []) {
    for (const p of s.data) if (p.y !== null) shareByKeyWeek.set(`${s.key} ${p.x}`, p.y)
  }

  return {
    ...baseOption({ tooltipTrigger: 'axis' }),
    grid: grids as ECOption['grid'],
    xAxis: xAxes as ECOption['xAxis'],
    yAxis: yAxes as ECOption['yAxis'],
    tooltip: {
      ...(baseOption({ tooltipTrigger: 'axis' }).tooltip as Record<string, unknown>),
      formatter: (raw: unknown) => {
        const arr = (Array.isArray(raw) ? raw : [raw]) as Array<{ dataIndex?: number }>
        const idx = arr[0]?.dataIndex ?? -1
        const week = props.weeks[idx]
        if (!week) return ''
        const inProgress = week === props.inProgressWeek
        const head = `Week of ${escapeHtml(shortDay(week))}${inProgress ? ' · in progress' : ''}`
        const rows: string[] = []
        for (const s of props.series) {
          const point = s.data.find((p) => p.x === week)
          const y = point?.y ?? 0
          if (y === 0 && !point?.text) continue
          const share = shareByKeyWeek.get(`${s.key} ${week}`)
          const marker = `<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${colorForKey(s.key)};margin-right:6px"></span>`
          rows.push(
            `<div style="display:flex;justify-content:space-between;gap:16px;line-height:1.6">` +
              `<span>${marker}${escapeHtml(s.name)}</span>` +
              `<b>${escapeHtml(point?.text ?? fmtUsdV(y))}${share != null ? ` · ${escapeHtml(fmtShare(share))}` : ''}</b></div>`,
          )
          if (s.key === FOLDED_LANE_ID) {
            for (const item of props.remainderItems?.[week] ?? []) {
              rows.push(
                `<div style="display:flex;justify-content:space-between;gap:16px;line-height:1.5;padding-left:14px;color:${readVar('--carbon-3')}">` +
                  `<span>${escapeHtml(item.label)}</span>` +
                  `<span>${escapeHtml(fmtUsdV(item.usd))}</span></div>`,
              )
            }
          }
        }
        return `<div style="font-weight:600;margin-bottom:4px">${head}</div>${rows.join('')}`
      },
    },
    series,
  }
})

const chartRef = ref<PrintFitChart | null>(null)
useChartPrintFit(chartRef)
</script>

<template>
  <ClientOnly>
    <VChart
      v-if="hasData"
      ref="chartRef"
      :option="option"
      :style="{ height: `${chartHeight}px`, width: '100%' }"
      autoresize
      :aria-label="`Weekly lane stack — ${series.map((s) => s.name).join(', ')}`"
      data-testid="chart-weekly-lanes"
    />
    <p v-else class="text-xs text-carbon-3 italic py-8 text-center" data-testid="chart-weekly-lanes-empty">
      No billed spend in this window yet — the chart fills in as bills land.
    </p>
    <template #fallback>
      <div :style="{ height: `${chartHeight}px` }" class="w-full animate-pulse bg-calm-1/40 rounded-lg" />
    </template>
  </ClientOnly>
</template>
