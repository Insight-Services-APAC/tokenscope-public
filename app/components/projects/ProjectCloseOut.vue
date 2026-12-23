<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue'
import type { ProjectCloseOutResponse } from '#shared/schemas/project-close-out'
import { fmtTokens, fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { modelDisplay } from '../../composables/useModelDisplay'
import ExportCsvButton from '../reporting/ExportCsvButton.vue'
import { codexUsdText } from '../ai-budget/view-state'
import { rowAmount } from '../usage/tool-amount'
import { isSpendFloor } from '#shared/projects/spend-floor'

const props = defineProps<{ code: string; range?: { from: string; to: string } | null }>()

const isStatement = computed(() => !!props.range)
const noun = computed(() => (isStatement.value ? 'statement' : 'close-out'))
const endpoint = computed(() => `/api/v1/me/projects/${encodeURIComponent(props.code)}/${isStatement.value ? 'statement' : 'close-out'}`)
const query = props.range ? { from: props.range.from, to: props.range.to } : undefined
const { data, error, refresh } = useFetch<ProjectCloseOutResponse>(endpoint, {
  lazy: true,
  key: props.range ? `statement-${props.code}-${props.range.from}-${props.range.to}` : `close-out-${props.code}`,
  ...(query ? { query } : {}),
})
const state = computed<'loading' | 'error' | 'ready'>(() => (error.value ? 'error' : data.value ? 'ready' : 'loading'))
const emit = defineEmits<{ window: [{ from: string; to: string; lastSpendDay: string | null }]; failed: [boolean] }>()
watch(() => !!error.value, (failed) => emit('failed', failed), { immediate: true })
defineExpose({ refresh: async () => { await refresh() } })
// why(invariant): the page prints the project's own dates above the close-out, so it hears them from the close-out's own read.
watch(() => data.value?.window, (w) => { if (w && !isStatement.value) emit('window', { from: w.from, to: w.to, lastSpendDay: w.last_spend_day }) }, { immediate: true })

const assigned = computed(() => {
  const d = data.value
  if (!d || !(Number(d.assigned_usd) > 0 || d.assigned_lower_bound || d.assigned_under_cent)) return null
  return rowAmount({ cost_usd: d.assigned_usd, lower_bound: d.assigned_lower_bound, under_cent: d.assigned_under_cent })
})
const agentRun = computed(() => {
  const s = data.value?.spend
  if (!s || !(Number(s.agent_run_usd) > 0 || s.agent_run_lower_bound || s.agent_run_under_cent)) return null
  const text = rowAmount({ cost_usd: s.agent_run_usd, lower_bound: s.agent_run_lower_bound, under_cent: s.agent_run_under_cent })
  return text.charAt(0).toUpperCase() + text.slice(1)
})
const kindMax = computed(() => Math.max(0, ...(data.value?.by_kind ?? []).map((k) => Number(k.cost_usd))))
const modelMax = computed(() => Math.max(0, ...(data.value?.by_model ?? []).map((m) => Number(m.cost_usd))))
const widthOf = (v: string, max: number) => `${max > 0 ? Math.max(2, Math.round((Number(v) / max) * 100)) : 0}%`
const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

// why(invariant): the print rule hides the rest of the project page for this print only; a long member table runs onto further pages (see the style below).
let cleanup: (() => void) | null = null
function printCloseOut() {
  if (typeof window === 'undefined' || typeof window.print !== 'function') return
  const body = document.body
  body.classList.add(isStatement.value ? 'print-statement' : 'print-close-out')
  const done = () => {
    body.classList.remove('print-close-out', 'print-statement')
    window.removeEventListener('afterprint', done)
    cleanup = null
  }
  cleanup = done
  window.addEventListener('afterprint', done)
  window.print()
}
onBeforeUnmount(() => cleanup?.())
</script>

<template>
  <section :aria-label="isStatement ? 'Statement' : 'Close-out'" class="close-out space-y-4" :data-testid="isStatement ? 'statement' : 'close-out'" :data-statement-print="isStatement ? '' : undefined">
    <p v-if="state === 'loading'" class="text-[13px] text-carbon-3" data-testid="close-out-loading">Working out the {{ noun }} for this project…</p>
    <div v-else-if="state === 'error' || !data" class="flex items-center gap-2" data-testid="close-out-error">
      <p class="text-[13px] text-brand-heart"><template v-if="isStatement">Could not load the statement, so the figures for these dates are not shown here.</template><template v-else>Could not load the close-out, so the figures for the whole life of the project are not shown here.</template></p>
      <UiButton kind="secondary" size="sm" data-testid="close-out-retry" @click="refresh()">Retry</UiButton>
    </div>
    <template v-else>
      <div class="flex items-start gap-3 flex-wrap">
        <div>
          <UiEyebrow>{{ isStatement ? 'Statement' : 'Close-out' }}</UiEyebrow>
          <h2 class="text-[19px] font-extrabold text-carbon" data-testid="close-out-title">{{ data.project.display_name }}</h2>
          <p class="text-[12px] text-carbon-3" data-testid="close-out-facts">
            {{ data.project.type }}<template v-if="data.project.wbs_code"> · WBS {{ data.project.wbs_code }}</template>
            · {{ fmtUtcDay(data.window.from, { year: true }) }} to {{ fmtUtcDay(data.window.to, { year: true }) }} ({{ count(data.window.days, 'day', 'days') }})
          </p>
        </div>
        <div class="ml-auto flex items-center gap-2 print:hidden">
          <UiButton kind="secondary" size="sm" data-testid="close-out-print" :title="`Print the ${noun}`" @click="printCloseOut">Print</UiButton>
          <ExportCsvButton :endpoint="`${endpoint}/export`" :params="range ?? {}" :filename="isStatement ? `tokenscope-project-${data.project.code}-statement-${data.window.from}-to-${data.window.to}.csv` : `tokenscope-project-${data.project.code}-close-out.csv`" />
        </div>
      </div>

      <p v-if="isStatement" class="text-[12px] text-carbon-2" data-testid="statement-settled">
        UTC days, settled only, so the last day it can cover is {{ fmtUtcDay(data.window.settled_through, { year: true }) }}.<template v-if="data.window.left_out_day"> {{ fmtUtcDay(data.window.left_out_day, { year: true }) }} is still filling and is left out.</template>
      </p>
      <p class="text-[17px] leading-snug font-semibold text-carbon max-w-[900px]" data-testid="close-out-sentence">{{ data.spend.sentence }}</p>
      <p v-if="data.spend.dollars_incomplete" class="text-[13px] font-semibold text-rag-amber" data-testid="close-out-incomplete">{{ data.spend.dollars_incomplete }}.</p>

      <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="close-out-totals">
        <UiCard>
          <UiEyebrow>{{ isStatement ? 'Spend in these dates' : 'Spend over its life' }}</UiEyebrow>
          <p class="text-[22px] font-extrabold text-carbon tabular-nums" data-testid="close-out-total">{{ codexUsdText(Number(data.spend.total_usd), isSpendFloor(data.spend)) }}</p>
          <p class="text-[12px] text-carbon-3">
            <template v-if="data.spend.budget_usd">of {{ fmtUsd(data.spend.budget_usd) }} budget<template v-if="data.spend.used_pct !== null"> ({{ data.spend.lower_bound ? 'at least ' : '' }}{{ data.spend.used_pct }}%)</template></template>
            <template v-else>{{ isStatement ? 'no AI budget is set for these dates' : 'no AI budget was set' }}</template>
          </p>
        </UiCard>
        <UiCard>
          <UiEyebrow>People</UiEyebrow>
          <p class="text-[22px] font-extrabold text-carbon tabular-nums" data-testid="close-out-people">{{ data.people.contributors }}</p>
          <p class="text-[12px] text-carbon-3">
            with their own usage<template v-if="data.people.assigned_people > 0"> and {{ data.people.assigned_people }} placed by assignment</template>
          </p>
        </UiCard>
        <UiCard>
          <UiEyebrow>Sessions</UiEyebrow>
          <p class="text-[22px] font-extrabold text-carbon tabular-nums" data-testid="close-out-sessions">{{ data.people.sessions.toLocaleString('en-US') }}</p>
          <p class="text-[12px] text-carbon-3">Sessions tagged to this project, all tools · {{ fmtTokens(data.spend.tokens) }} tokens</p>
        </UiCard>
        <UiCard>
          <UiEyebrow>Still untagged</UiEyebrow>
          <p class="text-[22px] font-extrabold text-carbon tabular-nums" data-testid="close-out-untagged">{{ fmtUsd(data.untagged.cost_usd) }}</p>
          <p class="text-[12px] text-carbon-3">{{ count(data.untagged.conversations, 'session', 'sessions') }} by members in these dates that may belong here (session-level usage of any tool; provider-reported days and Microsoft 365 are not counted)</p>
        </UiCard>
      </div>
      <p v-if="agentRun" class="text-[12px] text-carbon-2" data-testid="close-out-agent-run">
        <template v-if="agentRun === 'Unknown'">What the project's agents cost to run is not known yet;</template><template v-else>{{ agentRun }} of the total is the project's agents' run cost;</template> {{ codexUsdText(Number(data.spend.people_usd), data.spend.people_lower_bound === true) }} is people's usage.
      </p>

      <div class="grid gap-3 lg:grid-cols-2">
        <UiCard data-testid="close-out-kinds">
          <UiEyebrow>By kind of work</UiEyebrow>
          <p v-if="data.by_kind.length === 0" class="text-[13px] text-carbon-2 mt-2">No usage in these dates.</p>
          <ul v-else class="list-none p-0 mt-2 space-y-2">
            <li v-for="k in data.by_kind" :key="k.label">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span :class="k.activity === null ? 'italic text-carbon-2' : ''">{{ k.label }}</span>
                <span class="tabular-nums">{{ rowAmount(k) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true"><div class="h-full rounded bg-brand-harmony" :style="{ width: widthOf(k.cost_usd, kindMax) }" /></div>
            </li>
          </ul>
        </UiCard>
        <UiCard data-testid="close-out-models">
          <UiEyebrow>By model</UiEyebrow>
          <p v-if="data.by_model.length === 0" class="text-[13px] text-carbon-2 mt-2">No usage in these dates.</p>
          <ul v-else class="list-none p-0 mt-2 space-y-2">
            <li v-for="m in data.by_model" :key="m.key">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span :title="m.label">{{ modelDisplay(m.label).label }}</span>
                <span class="tabular-nums">{{ rowAmount(m) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true"><div class="h-full rounded bg-brand-harmony" :style="{ width: widthOf(m.cost_usd, modelMax) }" /></div>
            </li>
          </ul>
        </UiCard>
      </div>

      <UiCard data-testid="close-out-members">
        <UiEyebrow>By member</UiEyebrow>
        <p v-if="!data.viewer.names_visible" class="text-[13px] text-carbon-2 mt-2" data-testid="close-out-members-withheld">
          Members' own figures are shown to the project's members only. The totals above are the whole project.
        </p>
        <p v-else-if="data.members.length === 0 && !assigned" class="text-[13px] text-carbon-2 mt-2">No member put usage on this project.</p>
        <div v-else class="overflow-x-auto">
          <table class="w-full text-sm mt-2">
            <thead class="text-[11px] text-carbon-3 uppercase tracking-[1.2px]">
              <tr>
                <th scope="col" class="text-left font-bold py-2 pr-4">Member</th>
                <th scope="col" class="text-right font-bold py-2 px-4">Cost</th>
                <th scope="col" class="text-right font-bold py-2 px-4">Tokens</th>
                <th scope="col" class="text-right font-bold py-2 px-4">Active days</th>
                <th scope="col" class="text-right font-bold py-2 pl-4">Share</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-calm-2">
              <tr v-for="m in data.members" :key="m.email" :data-testid="`close-out-member-${m.email}`">
                <td class="py-2 pr-4 text-carbon">{{ m.display_name ?? m.email }}</td>
                <td class="py-2 px-4 text-right font-bold tabular-nums">{{ rowAmount(m) }}</td>
                <td class="py-2 px-4 text-right text-carbon-2 tabular-nums">{{ fmtTokens(m.tokens) }}</td>
                <td class="py-2 px-4 text-right text-carbon-2">{{ m.active_days }}</td>
                <td class="py-2 pl-4 text-right text-carbon-2 tabular-nums">{{ m.share_pct === null ? 'Unknown' : `${m.share_pct}%` }}</td>
              </tr>
              <tr v-if="assigned" data-testid="close-out-assigned">
                <td class="py-2 pr-4 text-carbon-2">Assigned usage ({{ count(data.people.assigned_people, 'person', 'people') }})</td>
                <td class="py-2 px-4 text-right font-bold tabular-nums">{{ assigned }}</td>
                <td colspan="3" />
              </tr>
            </tbody>
          </table>
        </div>
      </UiCard>
    </template>
  </section>
</template>

<style>
@media print {
  body.print-close-out [data-close-out-scope] > :not([data-testid='close-out']),
  body.print-close-out [data-testid='report-print-header'] {
    display: none !important;
  }
  body.print-close-out .close-out,
  body.print-statement .close-out {
    font-size: 11px;
  }
  body.print-statement :not(html, body, head, :has([data-statement-print]), [data-statement-print], [data-statement-print] *) {
    display: none !important;
  }
  body.print-statement [data-testid='project-manage-drawer'],
  body.print-statement [data-testid='project-manage-drawer'] > [role='dialog'] {
    position: static !important;
    height: auto !important;
    max-width: none !important;
    overflow: visible !important;
    background: none !important;
  }
}
</style>
