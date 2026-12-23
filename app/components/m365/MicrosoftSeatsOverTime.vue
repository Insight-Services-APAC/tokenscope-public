<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartsViewSwitch from '../charts/ViewSwitch.vue'
import type { MicrosoftPageBody } from '#shared/reports/microsoft-page'
import { daysBetween, lastKnown, polylineRuns, separateLabels } from '../../utils/finops-campaign-chart'
import { formatDay, formatDayShort } from '../../utils/finops-format'
import { zeroScale } from '../../utils/m365-page'

const props = defineProps<{ history: MicrosoftPageBody['seatHistory'] }>()

const VW = 300
const VH = 200
const L = 40
const R = 210
const T = 12
const B = 170

const view = ref<'chart' | 'table'>('chart')
const days = computed(() => props.history.days)
const known = computed(() => days.value.filter((d) => d.active !== null && d.idle !== null))
const first = computed(() => days.value[0])
const last = computed(() => days.value[days.value.length - 1])
const span = computed(() => (first.value && last.value ? daysBetween(first.value.day, last.value.day) : 0))
const x = (day: string) => (span.value > 0 ? L + (daysBetween(first.value!.day, day) / span.value) * (R - L) : R)
const scale = computed(() => zeroScale(known.value.flatMap((d) => [d.active, d.idle]), 2))
const y = (v: number) => B - (v / scale.value.max) * (B - T)

const LINES = [
  { key: 'active', stroke: 'var(--lane-m365)' },
  { key: 'idle', stroke: 'var(--rag-amber)' },
] as const
const lines = computed(() =>
  LINES.map((l) => {
    const runs = polylineRuns(days.value, l.key, x, y)
    return {
      ...l,
      runs: runs.filter((r) => r.includes(' ')),
      dots: runs.filter((r) => !r.includes(' ')).map((r) => r.split(',')),
      end: lastKnown(days.value, l.key),
    }
  }),
)
const labelY = computed(() => {
  const [a = 0, i = 0] = lines.value.map((l) => (l.end ? y(l.end.value) + 4 : 0))
  return separateLabels(a, i, 16)
})
const latestKnown = computed(() => known.value[known.value.length - 1])
const count = (n: number | null) => (n === null ? 'Not known' : n.toLocaleString('en-US'))

const summary = computed(() => {
  const a = known.value[0]
  const z = latestKnown.value
  if (!a || !z) return ''
  const now = `${count(z.active)} active and ${count(z.idle)} idle on ${formatDay(z.day)}`
  return a.day === z.day ? `Copilot seats: ${now}.` : `Copilot seats, daily: ${count(a.active)} active and ${count(a.idle)} idle on ${formatDay(a.day)}, ${now}. Switch to the table for every day.`
})
</script>

<template>
  <UiCard class="!px-5 !py-4" data-testid="microsoft-seat-history">
    <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
      <h3 class="text-base font-bold text-carbon m-0">Over time<small v-if="history.since" class="ml-2 text-sm font-medium text-carbon-2">since {{ formatDay(history.since) }}</small></h3>
      <ChartsViewSwitch v-if="days.length" v-model="view" label="Show seats over time as" />
    </div>

    <p v-if="!first || !last" class="text-sm text-carbon-2 m-0" data-testid="microsoft-history-none">
      No daily counts yet. The first one comes with the next complete directory read. Microsoft keeps no history for licensed users, so the lines start there.
    </p>
    <template v-else>
      <template v-if="view === 'chart'">
        <svg v-if="latestKnown" :viewBox="`0 0 ${VW} ${VH}`" class="w-full max-w-[440px] h-auto block text-[12.5px]" role="img" :aria-label="summary" data-testid="microsoft-history-chart">
          <template v-for="t in scale.ticks" :key="t">
            <line :x1="L" :x2="R" :y1="y(t)" :y2="y(t)" stroke="var(--calm-2)" />
            <text :x="L - 8" :y="y(t) + 4" text-anchor="end" class="fill-carbon-3">{{ t.toLocaleString('en-US') }}</text>
          </template>
          <text v-if="span > 0" :x="L" :y="B + 20" class="fill-carbon-3">{{ formatDayShort(first.day) }}</text>
          <text :x="R" :y="B + 20" text-anchor="end" class="fill-carbon-3">{{ formatDayShort(last.day) }}</text>
          <g v-for="(l, i) in lines" :key="l.key">
            <polyline v-for="(r, n) in l.runs" :key="n" :points="r" fill="none" :stroke="l.stroke" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" :data-testid="`microsoft-history-${l.key}`" />
            <circle v-for="(d, n) in l.dots" :key="`dot-${n}`" :cx="d[0]" :cy="d[1]" r="3" :fill="l.stroke" :data-testid="`microsoft-history-${l.key}-dot`" />
            <text v-if="l.end" :x="R + 8" :y="labelY[i]" class="fill-carbon font-bold">{{ count(l.end.value) }} {{ l.key }}</text>
          </g>
        </svg>
        <p v-else class="text-sm text-carbon-2 m-0" data-testid="microsoft-history-unknown">
          Seats are counted each day ({{ count(last.seats) }} on {{ formatDay(last.day) }}), but how many were used is not known: Microsoft gave no use by person for any of these days.
        </p>
      </template>
      <div v-else class="relative overflow-auto max-h-64" tabindex="0" role="region" aria-label="Seats, every day counted" data-testid="microsoft-history-table">
        <table class="w-full text-[12px]">
          <caption class="sr-only">Copilot seats, every day counted (UTC)</caption>
          <thead class="sticky top-0 bg-white">
            <tr class="border-b border-calm-2 text-carbon-3">
              <th scope="col" class="text-left font-bold px-2 py-1.5">Day (UTC)</th>
              <th scope="col" class="text-right font-bold px-2 py-1.5">Seats</th>
              <th scope="col" class="text-right font-bold px-2 py-1.5">Active</th>
              <th scope="col" class="text-right font-bold px-2 py-1.5">Idle</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-calm-2">
            <tr v-for="d in days" :key="d.day">
              <th scope="row" class="text-left font-normal px-2 py-1 tabular-nums whitespace-nowrap">{{ formatDay(d.day) }}</th>
              <td class="text-right px-2 py-1 tabular-nums">{{ count(d.seats) }}</td>
              <td class="text-right px-2 py-1 tabular-nums">{{ count(d.active) }}</td>
              <td class="text-right px-2 py-1 tabular-nums">{{ count(d.idle) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="latestKnown && latestKnown.day !== last.day" class="text-sm text-carbon-2 mt-2 mb-0" data-testid="microsoft-history-stale">
        Use was last known on {{ formatDay(latestKnown.day) }}: since then Microsoft has given no use by person.
      </p>
      <p class="text-sm text-carbon-2 mt-2 mb-0" data-testid="microsoft-history-note">
        Counted daily since this was switched on; Microsoft keeps no history for licensed users.
        <template v-if="known.length === 1">Use is known for one day so far, so there is no line yet.</template>
        <template v-else-if="known.length">A break in the line means more than three days with no reading.</template>
      </p>
    </template>
  </UiCard>
</template>
