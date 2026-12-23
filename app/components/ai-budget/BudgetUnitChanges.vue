<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import FetchErrorBanner from '../ui/FetchErrorBanner.vue'
import { fmtUsd } from '../../composables/useFormat'
import { UNIT_CHANGES_ENDPOINT, type UnitChangeOffer, type UnitChanges } from '#shared/ai-budget/unit-changes'
import { compactUsd, niceCeil } from './chart-geometry'
import { spendText } from './view-state'

const props = defineProps<{ unitId: string; unitName: string }>()

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthWord = (m: string) => MONTHS[Number(m.slice(5, 7)) - 1] ?? m
const usd = (v: number | null | undefined) => fmtUsd(v, { whole: true })

const data = ref<UnitChanges | null>(null)
const chosen = ref<string[]>([])
const loading = ref(false)
const error = ref<unknown>(null)
let seq = 0

async function load() {
  const mine = ++seq
  loading.value = true
  error.value = null
  try {
    const query: Record<string, string> = { unit: props.unitId }
    if (chosen.value.length > 0) query.changes = chosen.value.join(',')
    const body = await $fetch<UnitChanges>(UNIT_CHANGES_ENDPOINT, { query, retry: false })
    if (mine !== seq) return
    data.value = body
    chosen.value = body.applied
  } catch (e) {
    if (mine !== seq) return
    data.value = null
    error.value = e
  } finally {
    if (mine === seq) loading.value = false
  }
}

onMounted(load)
watch(
  () => props.unitId,
  () => {
    chosen.value = []
    data.value = null
    void load()
  },
)

const code = computed(() => (error.value as { statusCode?: number; status?: number } | null)?.statusCode ?? (error.value as { status?: number } | null)?.status ?? null)
const notAvailable = computed(() => code.value === 404 || code.value === 403)
const failed = computed(() => error.value !== null && !notAvailable.value)

function pick(offer: UnitChangeOffer, value: string) {
  const mine = new Set(offer.choices.map((c) => c.value))
  const wasOn = chosen.value.includes(value)
  chosen.value = [...chosen.value.filter((v) => !mine.has(v)), ...(wasOn ? [] : [value])]
  void load()
}

const worthWords = (monthly: number) => `${usd(Math.abs(monthly))} ${monthly < 0 ? 'less' : 'more'} a month`

const L = { width: 760, height: 300, left: 56, right: 16, top: 16, bottom: 52 }
const plotW = L.width - L.left - L.right
const baseY = L.height - L.bottom

const chart = computed(() => {
  const s = data.value?.series ?? []
  const peak = Math.max(1, ...s.flatMap((m) => [m.actualUsd ?? 0, m.baseUsd ?? 0, m.withChangesUsd ?? 0, m.budgetUsd ?? 0]))
  const yMax = niceCeil(peak * 1.08)
  const y = (v: number) => baseY - (v / yMax) * (baseY - L.top)
  const slot = s.length > 0 ? plotW / s.length : plotW
  const anyOn = data.value?.anyOn === true
  const bars = s.flatMap((m, i) => {
    const x0 = L.left + i * slot
    const out: { key: string; kind: 'actual' | 'base' | 'with'; x: number; y: number; w: number; h: number }[] = []
    const make = (kind: 'actual' | 'base' | 'with', v: number | null, x: number, w: number) => {
      if (v === null) return
      out.push({ key: `${m.month}-${kind}`, kind, x, y: y(v), w, h: Math.max(0, baseY - y(v)) })
    }
    if (m.kind === 'actual') make('actual', m.actualUsd, x0 + slot / 2 - 17, 34)
    else if (anyOn) {
      make('base', m.baseUsd, x0 + slot / 2 - 28, 26)
      make('with', m.withChangesUsd, x0 + slot / 2 + 2, 26)
    } else make('base', m.baseUsd, x0 + slot / 2 - 17, 34)
    return out
  })
  const budget = s.flatMap((m, i) => (m.budgetUsd === null ? [] : [{ key: m.month, x1: L.left + i * slot + 4, x2: L.left + (i + 1) * slot - 4, y: y(m.budgetUsd) }]))
  const step = yMax / 4
  const ticks = [0, 1, 2, 3, 4].map((n) => ({ value: n * step, y: y(n * step) }))
  const labels = s.map((m, i) => ({ key: m.month, x: L.left + i * slot + slot / 2, text: monthWord(m.month), future: m.kind === 'forecast' }))
  return { bars, budget, ticks, labels }
})

const hasBudget = computed(() => (data.value?.series ?? []).some((m) => m.budgetUsd !== null))
const hasChartData = computed(() => chart.value.bars.length > 0)
const ariaLabel = computed(() => {
  const s = data.value
  if (!s) return ''
  const first = s.series[0]
  const last = s.series.at(-1)
  return `Monthly cost, ${first ? monthWord(first.month) : ''} to ${last ? monthWord(last.month) : ''}: actual, if nothing changes${s.anyOn ? ' and with the changes switched on' : ''}${hasBudget.value ? ', against the monthly budget' : ''}. ${s.sentence}`
})
</script>

<template>
  <section class="mt-6" data-testid="ai-budget-unit-changes" aria-labelledby="ai-budget-unit-changes-h">
    <h3 id="ai-budget-unit-changes-h" class="text-lg font-bold text-carbon">What could we change?</h3>
    <p class="text-[12px] text-carbon-2 mb-3">{{ unitName }}: if nothing changes, how far over do we run, and what would bring it back.</p>

    <FetchErrorBanner v-if="failed" :error="error" label="the what-ifs" @retry="load" />
    <UiCard v-else-if="notAvailable" data-testid="ai-budget-unit-changes-unavailable">
      <UiEmptyState headline="The what-ifs are not available" sub="It is switched off, or this Business Unit is not one you can read." />
    </UiCard>
    <div v-else-if="data === null" role="status" aria-live="polite" class="text-sm text-carbon-2 py-6" data-testid="ai-budget-unit-changes-loading">Loading the forecast</div>

    <template v-else>
      <p class="text-[15px] font-semibold text-carbon mb-3" data-testid="ai-budget-unit-changes-sentence">{{ data.sentence }}</p>

      <div class="grid gap-4 lg:grid-cols-5">
        <UiCard class="lg:col-span-3">
          <UiEmptyState v-if="!hasChartData" headline="No months to show" sub="This Business Unit has no billed months yet." />
          <figure v-else class="m-0" data-testid="ai-budget-unit-changes-chart">
            <ul class="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2 mb-2 list-none p-0" aria-label="Chart key">
              <li class="inline-flex items-center gap-1.5"><span class="inline-block w-3 h-3 rounded-sm" style="background: var(--brand-harmony)" aria-hidden="true" />Actual</li>
              <li class="inline-flex items-center gap-1.5"><svg width="14" height="12" aria-hidden="true"><rect width="14" height="12" fill="url(#uc-hatch)" stroke="var(--brand-harmony)" stroke-width="1" /></svg>If nothing changes</li>
              <li v-if="data.anyOn" class="inline-flex items-center gap-1.5"><span class="inline-block w-3 h-3 rounded-sm" style="background: var(--brand-zeal-ink)" aria-hidden="true" />With the changes switched on</li>
              <li v-if="hasBudget" class="inline-flex items-center gap-1.5"><svg width="22" height="8" aria-hidden="true"><line x1="0" y1="4" x2="22" y2="4" stroke="var(--rag-red)" stroke-width="2" stroke-dasharray="4 3" /></svg>Monthly budget</li>
            </ul>
            <svg :viewBox="`0 0 ${L.width} ${L.height}`" class="w-full h-auto text-carbon" role="img" :aria-label="ariaLabel">
              <defs>
                <pattern id="uc-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <rect width="6" height="6" fill="white" />
                  <line x1="0" y1="0" x2="0" y2="6" stroke="var(--brand-harmony)" stroke-width="3" />
                </pattern>
              </defs>
              <g v-for="tk in chart.ticks" :key="tk.value">
                <line :x1="L.left" :x2="L.width - L.right" :y1="tk.y" :y2="tk.y" stroke="currentColor" stroke-opacity="0.12" />
                <text :x="L.left - 6" :y="tk.y + 4" text-anchor="end" font-size="11" fill="currentColor" fill-opacity="0.75">{{ compactUsd(tk.value) }}</text>
              </g>
              <rect
                v-for="b in chart.bars"
                :key="b.key"
                :x="b.x"
                :y="b.y"
                :width="b.w"
                :height="b.h"
                :fill="b.kind === 'actual' ? 'var(--brand-harmony)' : b.kind === 'base' ? 'url(#uc-hatch)' : 'var(--brand-zeal-ink)'"
                :stroke="b.kind === 'base' ? 'var(--brand-harmony)' : 'none'"
                :data-testid="`ai-budget-unit-changes-bar-${b.key}`"
              />
              <line v-for="l in chart.budget" :key="l.key" :x1="l.x1" :x2="l.x2" :y1="l.y" :y2="l.y" stroke="var(--rag-red)" stroke-width="2" stroke-dasharray="6 4" />
              <text v-for="l in chart.labels" :key="l.key" :x="l.x" :y="baseY + 16" text-anchor="middle" font-size="11" fill="currentColor" :fill-opacity="l.future ? 1 : 0.75">{{ l.text }}</text>
            </svg>
            <figcaption class="text-[12px] text-carbon-2 mt-1">Actual is what was billed. The next four months are forecasts from the last three complete months. Days are UTC.</figcaption>
            <details class="mt-2 text-[13px]">
              <summary class="cursor-pointer font-semibold text-brand-harmony">Show the figures as a table</summary>
              <table class="w-full mt-2" data-testid="ai-budget-unit-changes-table">
                <caption class="sr-only">Monthly cost for {{ unitName }}: actual, if nothing changes, with the changes switched on, and the budget</caption>
                <thead>
                  <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-2">
                    <th scope="col" class="py-1 pr-3">Month</th>
                    <th scope="col" class="py-1 pr-3 text-right">Actual</th>
                    <th scope="col" class="py-1 pr-3 text-right">If nothing changes</th>
                    <th scope="col" class="py-1 pr-3 text-right">With the changes</th>
                    <th scope="col" class="py-1 text-right">Budget</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in data.series" :key="m.month" class="border-t border-calm-2">
                    <th scope="row" class="py-1 pr-3 text-left font-normal">{{ monthWord(m.month) }} {{ m.month.slice(0, 4) }}</th>
                    <td class="py-1 pr-3 text-right tabular-nums">{{ spendText(m.actualUsd, m.spendIncomplete) }}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">{{ usd(m.baseUsd) }}</td>
                    <td class="py-1 pr-3 text-right tabular-nums">{{ data.anyOn ? usd(m.withChangesUsd) : fmtUsd(null) }}</td>
                    <td class="py-1 text-right tabular-nums">{{ usd(m.budgetUsd) }}</td>
                  </tr>
                </tbody>
              </table>
            </details>
          </figure>
        </UiCard>

        <div class="lg:col-span-2 space-y-3" data-testid="ai-budget-unit-changes-offers">
          <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2">Changes you can try</h4>
          <UiCard v-for="o in data.offers" :key="o.key" :data-testid="`ai-budget-unit-change-${o.key}`">
            <h5 class="text-sm font-bold text-carbon">{{ o.title }}</h5>
            <p v-if="o.unavailable" class="text-[12px] text-carbon-2 mt-1" :data-testid="`ai-budget-unit-change-${o.key}-unavailable`">{{ o.unavailable }} <template v-if="o.kind === 'model-share'">{{ o.detail }}</template></p>
            <template v-else>
              <p class="text-[12px] text-carbon-2 mt-1">{{ o.detail }}</p>
              <ul class="list-none p-0 mt-2 space-y-1">
                <li v-for="c in o.choices" :key="c.value" class="flex items-center justify-between gap-2 text-[13px]">
                  <button
                    v-if="o.inBars"
                    type="button"
                    class="px-2.5 py-1 rounded-md border text-left font-semibold"
                    :class="c.on ? 'bg-brand-harmony text-white border-brand-harmony' : 'bg-white text-carbon border-calm hover:border-brand-harmony'"
                    :aria-pressed="c.on"
                    :disabled="loading"
                    :data-testid="`ai-budget-unit-change-choice-${c.value}`"
                    @click="pick(o, c.value)"
                  >{{ c.label }}<span v-if="c.on"> (on)</span></button>
                  <span v-else class="font-semibold">{{ c.label }}</span>
                  <span class="tabular-nums text-carbon-2 text-right">
                    About {{ worthWords(c.monthlyUsd) }}<template v-if="c.people !== null && o.kind === 'microsoft-limit'">, {{ c.people }} {{ c.people === 1 ? 'person' : 'people' }} would reach it</template>
                  </span>
                </li>
              </ul>
              <p v-if="o.fromMonth && o.inBars" class="text-[12px] text-carbon-2 mt-2">From {{ monthWord(o.fromMonth) }}.</p>
              <p v-if="o.who" class="text-[12px] text-carbon mt-1"><span class="font-semibold">Who: </span>{{ o.who }}</p>
            </template>
          </UiCard>
        </div>
      </div>
      <p class="text-[12px] text-carbon-2 mt-3" data-testid="ai-budget-unit-changes-note">{{ data.note }}</p>
      <div v-if="loading" class="sr-only" role="status">Refreshing</div>
    </template>
  </section>
</template>
