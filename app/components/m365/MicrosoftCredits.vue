<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartsViewSwitch from '../charts/ViewSwitch.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import { CREDIT_CHART_DAYS, type MicrosoftCreditDay, type MicrosoftCreditsBody } from '#shared/reports/microsoft-page'
import { formatDay, formatDayShort, usdWhole } from '../../utils/finops-format'
import { compactCredits, gapSentence, markerFlags, sharePct, zeroScale } from '../../utils/m365-page'
import { monthLabel } from '../reporting/window-labels'
import { formatCredits } from './types'

const props = defineProps<{ credits: MicrosoftCreditsBody }>()

const PLOT_PX = 130
const FLAG_PX = 20
const TICK_EVERY_DAYS = 14
const HATCH = 'repeating-linear-gradient(45deg, var(--lane-m365) 0 3px, transparent 3px 6px)'
const SERVICE_COLOURS = ['var(--lane-m365)', 'var(--brand-harmony)', 'var(--lane-copilot-license)', 'var(--brand-heart)', 'var(--rag-amber)', 'var(--carbon-3)']

const view = ref<'chart' | 'table'>('chart')
const month = computed(() => monthLabel(props.credits.month))

const serviceTotal = computed(() => props.credits.services.reduce((a, s) => a + s.credits, 0))
const services = computed(() =>
  props.credits.services
    .filter((s) => s.credits > 0)
    .map((s, i) => ({
      ...s,
      width: `${(s.credits / serviceTotal.value) * 100}%`,
      pct: sharePct(s.credits, serviceTotal.value),
      colour: SERVICE_COLOURS[Math.min(i, SERVICE_COLOURS.length - 1)],
    })),
)

const days = computed(() => props.credits.days)
const reported = computed(() => days.value.some((d) => d.credits !== null))
const scale = computed(() => zeroScale(days.value.map((d) => d.credits), 2))
const flags = computed(() => markerFlags(days.value, props.credits.markers))
const lanes = computed(() => flags.value.reduce((a, f) => Math.max(a, f.lane + 1), 0))
const gaps = computed(() => gapSentence(days.value))
const anySettling = computed(() => days.value.some((d) => d.settling && d.credits !== null))
const at = (i: number) => `${(i / days.value.length) * 100}%`
const ticks = computed(() => {
  const n = days.value.length
  const every = days.value.map((d, i) => ({ day: d.day, i })).filter(({ i }) => (i === 0 ? n > 1 : i % TICK_EVERY_DAYS === 0 && n - 1 - i >= TICK_EVERY_DAYS / 2))
  return every.map((t) => ({ day: t.day, left: at(t.i), nearEnd: n - 1 - t.i <= TICK_EVERY_DAYS }))
})
const lastDay = computed(() => days.value[days.value.length - 1]?.day ?? null)
const period = computed(() => {
  const start = days.value[0]
  if (!start) return ''
  return days.value.length >= CREDIT_CHART_DAYS ? `, last ${days.value.length} days` : `, since ${formatDayShort(start.day)}`
})

const note = (d: MicrosoftCreditDay) => (d.credits !== null && d.settling ? 'still settling' : '')
const dayText = (d: MicrosoftCreditDay) => (d.credits === null ? 'No figure from Microsoft' : formatCredits(d.credits))
const dayTitle = (d: MicrosoftCreditDay) => `${formatDay(d.day)}: ${dayText(d)}${note(d) ? `, ${note(d)}` : ''}`
const titlesByDay = computed(() => new Map(flags.value.map((f) => [f.day, f.titles.join('; ')])))

const summary = computed(() => {
  const known = days.value.filter((d) => d.credits !== null)
  const a = known[0]
  const z = known[known.length - 1]
  if (!a || !z) return ''
  const from = a.day === z.day ? '' : `${dayText(a)} on ${formatDay(a.day)}, `
  return `Microsoft 365 credits per day: ${from}${dayText(z)} on ${formatDay(z.day)}. Switch to the table for every day.`
})
</script>

<template>
  <UiCard class="!px-6 !py-5" data-testid="microsoft-credits">
    <div class="grid gap-x-8 gap-y-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-start">
      <div data-testid="microsoft-credits-total">
        <p v-if="credits.asOf === null" class="text-sm text-carbon-2 m-0">Microsoft has reported no credits for {{ month }} yet.</p>
        <template v-else>
          <p class="text-sm text-carbon-2 m-0">
            <strong class="text-[26px] leading-8 font-bold tracking-[-0.5px] text-carbon tabular-nums">{{ compactCredits(credits.total) }}</strong>
            credits in {{ month }}, to {{ formatDayShort(credits.asOf) }}
          </p>
          <p v-if="credits.usd !== null" class="text-sm text-carbon-2 m-0 tabular-nums">{{ usdWhole(credits.usd) }} <EstimatedBadge /></p>
          <p v-else class="text-xs text-carbon-2 m-0" data-testid="microsoft-credits-no-price">No credit price for {{ month }}, so no dollars. An Admin sets one in Admin, Rate cards.</p>
          <p v-if="credits.missingDays" class="text-xs text-rag-amber mt-1 mb-0" data-testid="microsoft-credits-missing">
            {{ credits.missingDays }} {{ credits.missingDays === 1 ? 'day of the month has' : 'days of the month have' }} no figure from Microsoft, so the real total may be higher.
          </p>
        </template>
      </div>

      <div data-testid="microsoft-services">
        <p v-if="!services.length" class="text-sm text-carbon-2 m-0">No credits by service for {{ month }} yet.</p>
        <template v-else>
          <div class="flex gap-0.5 h-3 rounded overflow-hidden" aria-hidden="true">
            <span v-for="s in services" :key="s.serviceId" class="min-w-0.5" :style="{ width: s.width, background: s.colour }" />
          </div>
          <ul class="list-none m-0 p-0 mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-carbon-2" aria-label="Credits by service">
            <li v-for="s in services" :key="s.serviceId" class="inline-flex items-center gap-1.5" :title="formatCredits(s.credits)">
              <span class="w-2.5 h-2.5 rounded-sm" :style="{ background: s.colour }" aria-hidden="true" />{{ s.name }} <strong class="text-carbon tabular-nums">{{ s.pct }}</strong>
            </li>
          </ul>
        </template>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2 mt-4">
      <h3 class="text-sm font-bold text-carbon m-0">Per day<span class="font-medium text-carbon-2">{{ period }}</span></h3>
      <ChartsViewSwitch v-if="reported" v-model="view" label="Show credits per day as" />
    </div>

    <p v-if="!reported" class="text-sm text-carbon-2 mt-1 mb-0" data-testid="microsoft-days-none">{{ days.length ? 'Microsoft has given no figure for any of these days.' : 'No day has been read from Microsoft yet.' }}</p>
    <template v-else-if="view === 'chart'">
      <ol v-if="flags.length" class="list-none m-0 p-0 mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="Notes on the chart" data-testid="microsoft-markers">
        <li v-for="f in flags" :key="f.day" class="inline-flex items-start gap-1.5 font-semibold text-brand-harmony">
          <span class="shrink-0 min-w-4 h-4 mt-0.5 px-1 rounded-full bg-brand-harmony text-white text-[10px] leading-4 text-center font-bold tabular-nums" aria-hidden="true">{{ f.n }}</span>
          <span>{{ f.titles.join('; ') }}, {{ formatDayShort(f.day) }}</span>
        </li>
      </ol>

      <div class="relative mt-3 ml-11 mr-1" role="img" :aria-label="summary" :style="{ height: `${PLOT_PX + lanes * FLAG_PX}px` }" data-testid="microsoft-days">
        <div v-for="t in scale.ticks" :key="t" class="absolute inset-x-0 border-t border-calm-2" :style="{ bottom: `${(t / scale.max) * PLOT_PX}px` }">
          <span class="absolute right-full mr-2 -translate-y-1/2 text-xs text-carbon-3 tabular-nums">{{ compactCredits(t) }}</span>
        </div>
        <div class="absolute inset-x-0 bottom-0 flex items-end" :style="{ height: `${PLOT_PX}px` }">
          <span v-for="d in days" :key="d.day" class="flex-1 min-w-0 h-full flex items-end px-[0.5px] sm:px-px" :title="dayTitle(d)">
            <span v-if="d.credits === null" class="w-full h-full bg-calm-2" data-testid="microsoft-day-gap" />
            <span
              v-else
              class="w-full rounded-t-sm min-h-0.5"
              :style="{ height: `${(d.credits / scale.max) * 100}%`, background: d.settling ? HATCH : 'var(--lane-m365)' }"
              :data-testid="d.settling ? 'microsoft-day-settling' : 'microsoft-day'"
            />
          </span>
        </div>
        <div
          v-for="f in flags"
          :key="f.day"
          class="absolute bottom-0 border-l-2 border-brand-harmony"
          :style="{ left: at(f.index), height: `${PLOT_PX + f.lane * FLAG_PX}px` }"
          data-testid="microsoft-marker"
        >
          <span class="absolute bottom-full left-0 -translate-x-1/2 min-w-4 h-4 px-1 rounded-full bg-brand-harmony text-white text-[10px] leading-4 text-center font-bold tabular-nums">{{ f.n }}</span>
        </div>
      </div>
      <div class="relative h-5 ml-11 mr-1 mt-1 text-xs text-carbon-3" aria-hidden="true">
        <span v-for="t in ticks" :key="t.day" class="absolute whitespace-nowrap" :class="t.nearEnd ? 'max-sm:hidden' : ''" :style="{ left: t.left }">{{ formatDayShort(t.day) }}</span>
        <span class="absolute right-0 whitespace-nowrap">{{ formatDayShort(lastDay) }}</span>
      </div>
      <p v-if="anySettling || gaps" class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-carbon-2 mt-2 mb-0" data-testid="microsoft-days-key">
        <span v-if="anySettling" class="inline-flex items-center gap-1.5"><span class="shrink-0 w-3 h-2.5 rounded-sm" :style="{ background: HATCH }" aria-hidden="true" />Still settling: Microsoft may correct it</span>
        <span v-if="gaps" class="inline-flex items-start gap-1.5"><span class="shrink-0 w-3 h-2.5 mt-1 rounded-sm bg-calm-2 border border-carbon-3" aria-hidden="true" />{{ gaps }}</span>
      </p>
    </template>
    <div v-else class="relative overflow-auto max-h-64 mt-2" tabindex="0" role="region" aria-label="Credits, every day" data-testid="microsoft-days-table">
      <table class="w-full text-[12px]">
        <caption class="sr-only">Microsoft 365 credits, every day (UTC)</caption>
        <thead class="sticky top-0 bg-white">
          <tr class="border-b border-calm-2 text-carbon-3">
            <th scope="col" class="text-left font-bold px-2 py-1.5">Day (UTC)</th>
            <th scope="col" class="text-right font-bold px-2 py-1.5">Credits</th>
            <th scope="col" class="text-left font-bold px-2 py-1.5">Notes</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-calm-2">
          <tr v-for="d in days" :key="d.day">
            <th scope="row" class="text-left font-normal px-2 py-1 tabular-nums whitespace-nowrap">{{ formatDay(d.day) }}</th>
            <td class="text-right px-2 py-1 tabular-nums">{{ dayText(d) }}</td>
            <td class="px-2 py-1 text-carbon-2">{{ [note(d), titlesByDay.get(d.day)].filter(Boolean).join('; ') }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </UiCard>
</template>
