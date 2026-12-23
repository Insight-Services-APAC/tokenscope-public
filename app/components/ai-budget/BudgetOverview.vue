<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import EstimatedBadge from '../m365/EstimatedBadge.vue'
import PreviewBadge from '../m365/PreviewBadge.vue'
import UiBadge from '../ui/Badge.vue'
import BudgetChart from './BudgetChart.vue'
import BudgetStatusChip from './BudgetStatusChip.vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import type { AiBudgetSummary } from '#shared/ai-budget/types'
import { providerOfFamily } from '#shared/usage/provider-family'
import { codexUsdText, monthName, noBillCell, spendText, TOOL_COLOUR } from './view-state'

const props = defineProps<{ data: AiBudgetSummary; canSetBudgets: boolean }>()
const emit = defineEmits<{ 'open-tool': [tool: string] }>()

const usd = (v: number | null | undefined) => fmtUsd(v, { whole: true })
const s = computed(() => props.data)
const chartLabel = computed(() => {
  const d = s.value
  return `Spend against the ${d.year} AI budget by tool, with the forecast. Spent ${spendText(d.spent.total_usd, d.spent.spend_incomplete)}${
    d.forecast.year_usd !== null ? `, forecast ${usd(d.forecast.year_usd)}` : ', no forecast yet'
  }${d.budget.year_usd !== null ? `, budget ${usd(d.budget.year_usd)}` : ''}. The table below has the same figures by month.`
})
const barWidth = (spent: number, budget: number | null) =>
  budget && budget > 0 ? `${Math.min(100, Math.max(0, (spent / budget) * 100))}%` : '0%'
const excludedNames = computed(() => s.value.forecast.excluded.map((e) => e.label).join(', '))
const noBillNames = computed(() => s.value.tools.filter((t) => t.no_bill && !t.not_chargeable_note).map((t) => t.label))
const notChargeable = computed(() => s.value.tools.filter((t) => t.no_bill && t.not_chargeable_note))
const copilotProvider = providerOfFamily('copilot')
const githubNote = computed(() => s.value.tools.find((t) => t.tool === copilotProvider)?.not_chargeable_note ?? null)
// why(provider): a tool with no chargeable organisation has no bill to settle, so its unsettled days are not a wait the page should announce.
const unsettledShown = computed(() => s.value.unsettled_days.filter((u) => u.days.length > 0 && !notChargeable.value.some((t) => t.tool === u.tool)))
</script>

<template>
  <div data-testid="ai-budget-overview" class="space-y-4">
    <UiCard v-if="!s.budget.set" data-testid="ai-budget-no-budget">
      <UiEmptyState
        headline="Set an AI budget to see how you are tracking"
        :sub="canSetBudgets ? 'One budget for the year covers every tool. You can also set one per tool.' : 'No AI budget is set for this year yet. An admin can set one.'"
      >
        <NuxtLink v-if="canSetBudgets" to="/reporting/budgets" class="text-brand-harmony font-semibold underline" data-testid="ai-budget-set-link">Set budgets</NuxtLink>
      </UiEmptyState>
    </UiCard>

    <UiCard>
      <div class="grid gap-6 sm:grid-cols-2 lg:grid-cols-4" data-testid="ai-budget-tiles">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-2">{{ s.year }} AI budget</div>
          <div class="text-3xl font-extrabold text-carbon tabular-nums" data-testid="ai-budget-year-budget">{{ usd(s.budget.year_usd) }}</div>
          <div class="text-[12px] text-carbon-2">{{ s.budget.set ? 'One budget, every tool' : 'Not set' }}</div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-2">Spent to date</div>
          <div class="text-3xl font-extrabold text-carbon tabular-nums" data-testid="ai-budget-spent">{{ spendText(s.spent.total_usd, s.spent.spend_incomplete) }}</div>
          <div
            v-if="s.budget.year_usd"
            class="h-2 rounded-full bg-calm-2 overflow-hidden my-1"
            role="progressbar"
            aria-valuemin="0"
            :aria-valuemax="s.budget.year_usd"
            :aria-valuenow="s.spent.total_usd ?? undefined"
            :aria-valuetext="`${spendText(s.spent.total_usd, s.spent.spend_incomplete)} of ${usd(s.budget.year_usd)}`"
          >
            <div class="h-full bg-brand-harmony" :style="{ width: barWidth(s.spent.total_usd ?? 0, s.budget.year_usd) }" />
          </div>
          <div class="text-[12px] text-carbon-2" data-testid="ai-budget-spent-split">
            Billed {{ spendText(s.spent.billed_usd, s.spent.spend_incomplete) }}
            <template v-if="s.spent.includes_estimate">
              · Microsoft 365 Copilot {{ usd(s.spent.microsoft_estimated_usd) }} <EstimatedBadge /> <PreviewBadge />
            </template>
          </div>
          <div v-if="s.codex && (s.codex.indicative_usd !== null || s.codex.unpriced_months.length)" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-codex-indicative">
            Not in this total: OpenAI Codex {{ s.codex.indicative_usd === null ? 'unknown' : codexUsdText(s.codex.indicative_usd, s.codex.unpriced_months.length > 0) }} <UiBadge kind="rag-amber">indicative</UiBadge>
          </div>
          <div v-if="noBillNames.length" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-spent-left-out">
            Leaves out {{ noBillNames.join(', ') }}: no bill received yet.
          </div>
          <div v-for="t in notChargeable" :key="t.tool" class="text-[12px] text-carbon-2 mt-1" :data-testid="`ai-budget-not-chargeable-${t.tool}`">
            Leaves out {{ t.label }}: {{ t.not_chargeable_note }}
          </div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-2">Forecast for the year</div>
          <div class="text-3xl font-extrabold text-carbon tabular-nums" data-testid="ai-budget-forecast">{{ s.forecast.year_usd === null ? 'No forecast yet' : usd(s.forecast.year_usd) }}</div>
          <div class="text-[12px] text-carbon-2 flex flex-wrap items-center gap-2">
            <BudgetStatusChip v-if="s.budget.set" :status="s.company_status.status" :over-by-usd="s.company_status.over_by_usd" />
            <span v-if="s.budget.set && s.budget.year_usd !== null">against a budget of {{ usd(s.budget.year_usd) }}</span>
          </div>
          <div v-if="s.forecast.excluded.length" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-forecast-excluded">
            No forecast yet for {{ excludedNames }}, so the company forecast leaves it out. {{ s.forecast.excluded.map((e) => e.reason).join(' ') }}
          </div>
        </div>
        <div>
          <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-2">{{ monthName(s.month.month) }} so far</div>
          <div class="text-3xl font-extrabold text-carbon tabular-nums" data-testid="ai-budget-month-spent">{{ spendText(s.month.spent_usd, s.month.spend_incomplete) }}</div>
          <div class="text-[12px] text-carbon-2">
            <template v-if="s.month.budget_usd !== null">of {{ usd(s.month.budget_usd) }} · </template>{{ s.month.days_left }} days left<template v-if="s.month.forecast_usd !== null"> · month forecast {{ usd(s.month.forecast_usd) }}</template>
          </div>
        </div>
      </div>
      <p class="text-[12px] text-carbon-2 mt-4" data-testid="ai-budget-consumption-note">{{ s.consumption_note }}</p>
    </UiCard>

    <div v-if="s.incomplete.length" class="rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 px-4 py-3 text-sm text-brand-heart" role="status" data-testid="ai-budget-incomplete">
      <div class="font-semibold">These totals are incomplete</div>
      <ul class="list-disc pl-5"><li v-for="n in s.incomplete" :key="n">{{ n }}</li></ul>
    </div>
    <div v-for="u in unsettledShown" :key="u.tool" class="text-[12px] text-carbon-2" data-testid="ai-budget-unsettled">
      {{ s.tools.find((t) => t.tool === u.tool)?.label ?? u.tool }}: {{ u.days.length }} day{{ u.days.length === 1 ? '' : 's' }} not settled yet ({{ fmtUtcDay(u.days[0]) }}<template v-if="u.days.length > 1"> to {{ fmtUtcDay(u.days[u.days.length - 1]) }}</template>), left out of the forecast.
    </div>

    <div class="grid gap-4 lg:grid-cols-3">
      <UiCard class="lg:col-span-2">
        <h3 class="text-base font-bold text-carbon mb-3">Spend against the budget, {{ s.year }}</h3>
        <BudgetChart :summary="s" :label="chartLabel" />
        <details class="mt-4" data-testid="ai-budget-month-table">
          <summary class="cursor-pointer text-sm font-semibold text-brand-harmony">Show the months as a table</summary>
          <div class="overflow-x-auto mt-2">
            <table class="w-full text-[13px] tabular-nums">
              <caption class="sr-only">Billed spend by month and tool, with budget and forecast. Microsoft 365 Copilot is estimated. {{ s.codex ? 'OpenAI Codex is indicative and not part of the spent column.' : 'OpenAI is read from its bill and part of the spent column.' }}</caption>
              <thead>
                <tr class="text-left text-carbon-2">
                  <th scope="col" class="py-1 pr-3">Month</th>
                  <th scope="col" class="py-1 pr-3 text-right">Budget</th>
                  <th scope="col" class="py-1 pr-3 text-right">Claude</th>
                  <th scope="col" class="py-1 pr-3 text-right">GitHub Copilot</th>
                  <th scope="col" class="py-1 pr-3 text-right">Microsoft 365 Copilot (estimated) <PreviewBadge /></th>
                  <th scope="col" class="py-1 pr-3 text-right">{{ s.codex ? 'OpenAI Codex (indicative, not billed)' : 'OpenAI (billed)' }}</th>
                  <th scope="col" class="py-1 pr-3 text-right">Spent</th>
                  <th scope="col" class="py-1 text-right">Forecast</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in s.months" :key="m.month" class="border-t border-calm-2">
                  <th scope="row" class="py-1 pr-3 text-left font-medium">{{ monthName(m.month) }}<span class="sr-only"> ({{ m.state }})</span></th>
                  <td class="py-1 pr-3 text-right">{{ usd(m.budget_usd) }}</td>
                  <td class="py-1 pr-3 text-right">{{ m.anthropic_usd === null ? 'No bill yet' : usd(m.anthropic_usd) }}</td>
                  <td class="py-1 pr-3 text-right">{{ m.github_usd === null ? noBillCell(githubNote) : usd(m.github_usd) }}</td>
                  <td class="py-1 pr-3 text-right">{{ usd(m.microsoft_usd) }}</td>
                  <td class="py-1 pr-3 text-right" :data-testid="`ai-budget-codex-month-${m.month}`">{{ m.openai_usd === null ? (m.state === 'projected' || (m.state === 'billed' && !s.codex && !m.spend_incomplete) ? '–' : 'Unknown') : s.codex ? codexUsdText(m.openai_usd, s.codex.unpriced_months.includes(m.month)) : spendText(m.openai_usd, m.spend_incomplete) }}</td>
                  <td class="py-1 pr-3 text-right">{{ spendText(m.spent_usd, m.spend_incomplete) }}</td>
                  <td class="py-1 text-right">{{ usd(m.forecast_usd) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </UiCard>

      <div class="space-y-3" data-testid="ai-budget-tool-status">
        <UiCard v-for="t in s.tools" :key="t.tool" :class="s.selected_tool === t.tool ? 'ring-2 ring-brand-harmony' : ''" :data-testid="`ai-budget-tool-${t.tool}`" :data-selected="s.selected_tool === t.tool ? 'true' : undefined">
          <div class="flex items-center justify-between gap-2 mb-2">
            <h3 class="text-base font-bold text-carbon inline-flex items-center gap-2">
              <span class="inline-block w-3 h-3 rounded-full" :style="{ background: TOOL_COLOUR[t.tool] }" aria-hidden="true" />
              {{ t.label }}
              <UiBadge v-if="t.indicative" kind="rag-amber" data-testid="ai-budget-indicative-badge" title="Attributed Codex usage at TokenScope's rates; not a bill">indicative</UiBadge>
              <EstimatedBadge v-else-if="t.estimated" />
              <PreviewBadge v-if="t.tool === 'microsoft'" />
            </h3>
            <BudgetStatusChip :status="t.status" :over-by-usd="t.over_by_usd" />
          </div>
          <dl class="grid grid-cols-3 gap-2 text-sm">
            <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Budget</dt><dd class="font-bold tabular-nums">{{ usd(t.budget_year_usd) }}</dd></div>
            <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Spent</dt><dd class="font-bold tabular-nums" :data-testid="t.no_bill ? `ai-budget-no-bill-${t.tool}` : `ai-budget-tool-spent-${t.tool}`">{{ t.indicative && s.codex ? codexUsdText(s.codex.indicative_usd, s.codex.unpriced_months.length > 0) : t.no_bill ? noBillCell(t.not_chargeable_note) : spendText(t.spent_usd, t.spend_incomplete) }}</dd></div>
            <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Forecast</dt><dd class="font-bold tabular-nums">{{ usd(t.forecast_year_usd) }}</dd></div>
          </dl>
          <p v-if="t.indicative && s.codex" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-codex-note">{{ s.codex.note }}</p>
          <p v-else-if="t.status === 'no-forecast'" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-no-forecast">
            No forecast yet. {{ s.forecast.excluded.find((e) => e.tool === t.tool)?.reason ?? '' }}
          </p>
          <button type="button" class="text-[12px] font-semibold text-brand-harmony underline mt-1" @click="emit('open-tool', t.tool)">
            See {{ t.label }} in detail
          </button>
        </UiCard>
      </div>
    </div>

    <div class="grid gap-4 lg:grid-cols-3">
      <UiCard class="lg:col-span-2" data-testid="ai-budget-drivers">
        <h3 class="text-base font-bold text-carbon mb-2">What is driving the forecast</h3>
        <p v-if="s.drivers.length === 0 && s.drivers_unchecked" class="text-sm text-carbon-2" data-testid="ai-budget-drivers-unchecked">Not enough data to check yet. A rate rise needs last month's bill and three settled days this month, and a prepaid pool check needs Microsoft data.</p>
        <p v-else-if="s.drivers.length === 0" class="text-sm text-carbon-2">Nothing stands out. No tool or service is running more than 20% above last month, no prepaid pool runs out early, and no unused seat has a cost to report.</p>
        <ul v-else class="divide-y divide-calm-2 list-none p-0 m-0">
          <li v-for="d in s.drivers" :key="d.kind + d.tool + d.title" class="py-2 flex items-start justify-between gap-4">
            <div>
              <div class="font-semibold text-carbon">{{ d.title }}</div>
              <div class="text-[13px] text-carbon-2">{{ d.detail }}</div>
            </div>
            <div class="text-lg font-bold tabular-nums whitespace-nowrap">{{ d.figure }}</div>
          </li>
        </ul>
      </UiCard>

      <UiCard data-testid="ai-budget-kind-of-work">
        <h3 class="text-base font-bold text-carbon">This month by kind of work</h3>
        <p class="text-[12px] text-carbon-2 mb-2">
          <span class="font-semibold">Usage, not the bill.</span> {{ s.kind_of_work.note }}
          {{ monthName(s.kind_of_work.month) }} · {{ usd(s.kind_of_work.total_usd) }}
        </p>
        <p v-if="s.kind_of_work.rows.length === 0" class="text-sm text-carbon-2">No usage with a kind of work this month yet.</p>
        <ul v-else class="list-none p-0 m-0 space-y-1.5">
          <li v-for="r in s.kind_of_work.rows" :key="r.label" class="flex items-center gap-3 text-sm">
            <span class="w-28 truncate">{{ r.label }}</span>
            <span class="flex-1 h-2.5 bg-calm-2 rounded-full overflow-hidden" aria-hidden="true">
              <span class="block h-full bg-brand-harmony" :style="{ width: barWidth(r.usd, s.kind_of_work.total_usd) }" />
            </span>
            <span class="tabular-nums font-semibold">{{ usd(r.usd) }}</span>
          </li>
        </ul>
      </UiCard>
    </div>
  </div>
</template>
