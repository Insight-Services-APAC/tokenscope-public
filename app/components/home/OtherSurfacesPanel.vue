<script setup lang="ts">
import { computed } from 'vue'
import { vendorLaneColor } from '../../composables/useChartScale'
import { fmtUsd, fmtSharePct } from '../../composables/useFormat'
import type { Vendor } from '#shared/usage/vendor'
import { useServerClock } from '../../composables/useServerClock'

export interface SurfaceRow {
  tool: string
  label: string
  mtd_usd: string
  days: { day: string; usd: string }[]
}

const props = defineProps<{
  surfaces: SurfaceRow[]
  monthToDate: string
}>()

const totalUsd = computed(() => props.surfaces.reduce((a, s) => a + Number(s.mtd_usd), 0))

const MULTI_LANE_MIN_LANES = 2
const MULTI_LANE_MIN_SHARE = 0.05

const shareOf = (s: SurfaceRow): number =>
  totalUsd.value > 0 ? Number(s.mtd_usd) / totalUsd.value : 0

const multiLane = computed(
  () => props.surfaces.filter((s) => shareOf(s) >= MULTI_LANE_MIN_SHARE).length >= MULTI_LANE_MIN_LANES,
)

const { today } = useServerClock()

function lastDayWithSpend(rows: SurfaceRow[], month: string): number {
  const days = rows.flatMap((s) => s.days.map((d) => d.day)).filter((d) => d.startsWith(month))
  return days.length ? Math.max(...days.map((d) => Number(d.slice(8, 10)))) : 0
}

const dayAxis = computed<string[]>(() => {
  const [yStr, mStr] = props.monthToDate.split('-')
  const y = Number(yStr)
  const m = Number(mStr)
  if (!y || !m) return []
  // why(invariant): the last drawn day is the server's today, never the browser clock, so server and browser draw the same bars; a day with spend is always drawn, so a clock read before UTC midnight never hides spend refreshed after it.
  const month = props.monthToDate.slice(0, 7)
  const t = today.value
  const withSpend = lastDayWithSpend(props.surfaces, month)
  const monthEnd = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const lastDay = t && t.slice(0, 7) > month ? monthEnd : Math.max(withSpend, t && t.slice(0, 7) === month ? Number(t.slice(8, 10)) : 0)
  return Array.from({ length: lastDay }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1, i + 1))
    return d.toISOString().slice(0, 10)
  })
})

interface Spark {
  day: string
  usd: number
  h: number
}

function sparkOf(s: SurfaceRow): Spark[] {
  const byDay = new Map(s.days.map((d) => [d.day, Number(d.usd)]))
  const max = Math.max(...s.days.map((d) => Number(d.usd)), 0)
  return dayAxis.value.map((day) => {
    const usd = byDay.get(day) ?? 0
    return { day, usd, h: max > 0 ? usd / max : 0 }
  })
}

function laneColor(tool: string): string {
  return vendorLaneColor(tool as Vendor)
}

interface StackedDay {
  day: string
  totalUsd: number
  h: number
  segments: { tool: string; label: string; usd: number }[]
}

const stackedDays = computed<StackedDay[]>(() => {
  const bySurface = props.surfaces.map((s) => ({
    tool: s.tool,
    label: s.label,
    byDay: new Map(s.days.map((d) => [d.day, Number(d.usd)])),
  }))
  const days = dayAxis.value.map((day) => {
    const segments = bySurface
      .map((s) => ({ tool: s.tool, label: s.label, usd: s.byDay.get(day) ?? 0 }))
      .filter((seg) => seg.usd > 0)
    return { day, totalUsd: segments.reduce((a, seg) => a + seg.usd, 0), segments }
  })
  const max = Math.max(...days.map((d) => d.totalUsd), 0)
  return days.map((d) => ({ ...d, h: max > 0 ? d.totalUsd / max : 0 }))
})

function stackTitle(d: StackedDay): string {
  if (d.totalUsd <= 0) return `${d.day}: ${fmtUsd(0)}`
  return `${d.day}: ${fmtUsd(d.totalUsd)} · ${d.segments.map((s) => `${s.label} ${fmtUsd(s.usd)}`).join(' · ')}`
}
</script>

<template>
  <UiCard v-if="surfaces.length" flush data-testid="other-surfaces-panel" class="mt-6">
    <div class="px-6 pt-6 pb-4 border-b border-calm-2 flex items-end justify-between gap-4">
      <div>
        <div class="text-lg font-bold text-carbon">Other Claude surfaces</div>
        <div class="text-xs text-carbon-3 mt-1">
          counts under your Business Unit; cannot be tagged to a project
        </div>
      </div>
      <span
        class="text-lg font-bold text-carbon shrink-0"
        style="font-variant-numeric: tabular-nums"
        data-testid="other-surfaces-total"
      >{{ fmtUsd(totalUsd) }}</span>
    </div>

    <div
      v-if="multiLane"
      class="px-6 pt-5 pb-1"
      data-testid="other-surfaces-stack"
    >
      <div
        class="flex items-end gap-[2px] h-16"
        role="img"
        aria-label="Daily spend across Claude surfaces this month, stacked by surface"
      >
        <div
          v-for="d in stackedDays"
          :key="d.day"
          class="flex-1 min-w-[2px] max-w-[12px] h-full flex flex-col justify-end"
          :title="stackTitle(d)"
        >
          <div
            v-if="d.totalUsd > 0"
            class="w-full flex flex-col justify-end rounded-t-[2px] overflow-hidden"
            :style="{ height: `${Math.max(8, d.h * 100)}%` }"
          >
            <div
              v-for="seg in d.segments"
              :key="seg.tool"
              class="w-full"
              :style="{ height: `${(seg.usd / d.totalUsd) * 100}%`, background: laneColor(seg.tool) }"
            />
          </div>
          <div v-else class="w-full rounded-t-[2px]" style="height: 2px; background: var(--calm)" />
        </div>
      </div>
    </div>

    <ul class="divide-y divide-calm-2">
      <li
        v-for="s in surfaces"
        :key="s.tool"
        class="px-6 py-3.5 flex items-center gap-4"
        :data-testid="`surface-${s.tool}`"
      >
        <span
          class="inline-block w-2 h-2 rounded-sm shrink-0"
          :style="{ background: laneColor(s.tool) }"
          aria-hidden="true"
        />
        <div class="min-w-0 w-44 shrink-0">
          <div class="text-sm font-semibold text-carbon truncate">{{ s.label }}</div>
          <div class="text-[11px] text-carbon-3 mt-0.5">
            {{ s.days.length }} {{ s.days.length === 1 ? 'day' : 'days' }} active
          </div>
        </div>
        <div
          v-if="multiLane"
          class="flex-1 min-w-0 text-right text-[12px] text-carbon-3 tabular-nums"
          :data-testid="`surface-${s.tool}-share`"
        >{{ fmtSharePct(shareOf(s)) }} of surfaces</div>
        <div
          v-else
          class="flex-1 flex items-end gap-[2px] h-6 min-w-0"
          role="img"
          :aria-label="`${s.label} daily spend this month`"
        >
          <div
            v-for="b in sparkOf(s)"
            :key="b.day"
            class="flex-1 min-w-[2px] max-w-[10px] rounded-t-[2px]"
            :style="{
              height: b.usd > 0 ? `${Math.max(8, b.h * 100)}%` : '2px',
              background: b.usd > 0 ? laneColor(s.tool) : 'var(--calm)',
            }"
            :title="`${b.day}: ${fmtUsd(b.usd)}`"
          />
        </div>
        <span
          class="text-sm font-bold text-carbon shrink-0"
          style="font-variant-numeric: tabular-nums"
          :data-testid="`surface-${s.tool}-mtd`"
        >{{ fmtUsd(s.mtd_usd) }}</span>
      </li>
    </ul>

    <div class="px-6 py-3 border-t border-calm-2 text-[11px] text-carbon-3 italic">
      Informational: these surfaces don't emit sessions, so there's nothing to tag. Spend is
      charged back to your Business Unit from the provider bill.
    </div>
  </UiCard>
</template>
