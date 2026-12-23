<script setup lang="ts">
import type { ChargeGap } from '#shared/usage/charge-gap'
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import EstimatedBadge from '../m365/EstimatedBadge.vue'
import BudgetStatusChip from './BudgetStatusChip.vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { formatCredits } from '../m365/types'
import UiBadge from '../ui/Badge.vue'
import type { AiBudgetTools, ClaudePanel, CodexPanel, GithubPanel, MicrosoftPanel } from '#shared/ai-budget/types'
import { codexUsdText, monthName, noBillCell, noForecastText, spendText, TOOL_COLOUR } from './view-state'

const props = defineProps<{ data: AiBudgetTools }>()

const usd = (v: number | null | undefined) => fmtUsd(v, { whole: true })
const SHAPE_NOTE = {
  metered: 'Metered: you pay for what each person uses',
  'seats-plus-credits': 'Seats plus credits: a fixed base, then use on top',
  'prepaid-then-payg': 'Prepaid credits first, then pay as you go',
  'indicative-usage': 'No bill: attributed usage at TokenScope rates',
} as const
const RUNOUT_NOTE: Record<string, string> = {
  'not-current-month': 'The run-out date is only worked out for the current month.',
  'too-few-days': 'Too few days of use to say when the prepaid credits run out.',
  'no-funding': 'No funding report yet, so no run-out date.',
  'no-prepaid-balance': 'No prepaid balance reported yet, so no run-out date.',
  'no-burn': 'Nothing is being used, so the prepaid credits are not running down.',
}
const bar = (spent: number, budget: number | null) =>
  budget && budget > 0 ? `${Math.min(100, Math.max(0, (spent / budget) * 100))}%` : '0%'
const claude = (p: unknown) => p as ClaudePanel
const github = (p: unknown) => p as GithubPanel
const microsoft = (p: unknown) => p as MicrosoftPanel
const codex = (p: unknown) => p as CodexPanel
const spentText = (p: AiBudgetTools['panels'][number]) =>
  p.shape === 'indicative-usage' ? codexUsdText(p.codex.indicative_usd, p.codex.unpriced_months.length > 0) : p.no_bill ? noBillCell(p.not_chargeable_note) : spendText(p.spent_year_usd, p.spend_incomplete)
const shapeNote = (p: AiBudgetTools['panels'][number]) =>
  p.shape === 'indicative-usage' && p.codex.bill_unpriced ? 'Bill read, no prices yet: attributed usage at TokenScope rates' : SHAPE_NOTE[p.shape]
// why(invariant): a month OpenAI's bill holds no line or no price for is unknown; only a tool with no bill at all waits for one.
const monthSpentText = (p: AiBudgetTools['panels'][number], month: string, spent: number | null, incomplete?: ChargeGap) =>
  p.shape === 'indicative-usage' ? codexUsdText(spent, p.codex.unpriced_months.includes(month)) : p.no_bill ? noBillCell(p.not_chargeable_note) : spent === null ? 'Unknown' : spendText(spent, incomplete)
// why(invariant): a month with no line of a read bill, and no use that went unread, is not an unknown amount.
const nothingBilled = (p: AiBudgetTools['panels'][number], m: AiBudgetTools['panels'][number]['chart'][number]): boolean =>
  p.shape !== 'indicative-usage' && !p.no_bill && m.spent_usd === null && !m.spend_incomplete && m.month !== p.month.month
const hasMicrosoft = computed(() => props.data.panels.some((p) => p.tool === 'microsoft'))
const directionText = computed(() => {
  const f = props.data.footer
  const d = usd(f.difference_usd)
  if (f.direction === 'tools-exceed-company') return `The tool budgets add up to ${d} more than the company budget.`
  if (f.direction === 'company-not-given-to-tools') return `${d} of the company budget is not given to any tool.`
  if (f.direction === 'equal') return 'The tool budgets add up to the company budget.'
  return 'There is no company budget to compare the tool budgets with.'
})
</script>

<template>
  <div data-testid="ai-budget-by-tool" class="space-y-4">
    <div class="grid gap-4 lg:grid-cols-3">
      <UiCard
        v-for="p in data.panels"
        :key="p.tool"
        :class="data.selected_tool === p.tool ? 'ring-2 ring-brand-harmony' : ''"
        :data-testid="`ai-budget-panel-${p.tool}`"
        :data-selected="data.selected_tool === p.tool ? 'true' : undefined"
      >
        <div class="flex items-start justify-between gap-2">
          <h3 class="text-lg font-bold text-carbon inline-flex items-center gap-2">
            <span class="inline-block w-3 h-3 rounded-full" :style="{ background: TOOL_COLOUR[p.tool] }" aria-hidden="true" />
            {{ p.label }}
            <EstimatedBadge v-if="p.tool === 'microsoft'" />
            <UiBadge v-else-if="p.shape === 'indicative-usage'" kind="rag-amber" data-testid="ai-budget-indicative-badge">indicative</UiBadge>
          </h3>
          <BudgetStatusChip :status="p.status" :over-by-usd="p.over_by_usd" />
        </div>
        <p class="text-[13px] text-carbon-2 mb-3">{{ shapeNote(p) }}</p>

        <dl class="grid grid-cols-3 gap-2 text-sm mb-1">
          <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Budget</dt><dd class="font-bold tabular-nums">{{ usd(p.budget_year_usd) }}</dd></div>
          <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Spent</dt><dd class="font-bold tabular-nums" :data-testid="p.no_bill ? 'ai-budget-panel-no-bill' : `ai-budget-panel-spent-${p.tool}`">{{ spentText(p) }}</dd></div>
          <div><dt class="text-[11px] uppercase tracking-[1px] text-carbon-2">Forecast</dt><dd class="font-bold tabular-nums">{{ usd(p.forecast_year_usd) }}</dd></div>
        </dl>
        <p v-if="p.shape === 'indicative-usage'" class="text-[12px] text-carbon-2" data-testid="ai-budget-codex-note">{{ codex(p).codex.note }}</p>
        <p v-else-if="p.forecast.status === 'none'" class="text-[12px] text-carbon-2" data-testid="ai-budget-panel-no-forecast">
          {{ noForecastText(p.forecast.reason, p.forecast.settled_day_count, p.not_chargeable_note) }}
        </p>
        <p v-else class="text-[12px] text-carbon-2">{{ p.forecast.basis_current }} {{ p.forecast.basis_later }}</p>
        <p v-for="n in p.forecast.incomplete" :key="n" class="text-[12px] text-brand-heart" data-testid="ai-budget-panel-incomplete">{{ n }}</p>

        <div class="mt-3">
          <div class="flex justify-between text-sm font-semibold">
            <span>{{ monthName(p.month.month) }}</span>
            <span class="tabular-nums" :data-testid="`ai-budget-panel-month-${p.tool}`">{{ monthSpentText(p, p.month.month, p.month.spent_usd, p.month.spend_incomplete) }}<template v-if="p.month.budget_usd !== null"> of {{ usd(p.month.budget_usd) }}</template></span>
          </div>
          <div class="h-2.5 bg-calm-2 rounded-full overflow-hidden my-1" role="progressbar" aria-valuemin="0" :aria-valuemax="p.month.budget_usd ?? 0" :aria-valuenow="p.month.spent_usd ?? 0" :aria-valuetext="`${monthSpentText(p, p.month.month, p.month.spent_usd, p.month.spend_incomplete)}${p.month.spent_usd !== null && p.month.budget_usd !== null ? ' of ' + usd(p.month.budget_usd) : ''}`">
            <div class="h-full" :style="{ width: bar(p.month.spent_usd ?? 0, p.month.budget_usd), background: TOOL_COLOUR[p.tool] }" />
          </div>
          <div class="text-[12px] text-carbon-2">{{ p.month.days_left }} days left in the month</div>
        </div>

        <details class="mt-3">
          <summary class="cursor-pointer text-sm font-semibold text-brand-harmony">Months of {{ data.year }} as a table</summary>
          <table class="w-full text-[13px] tabular-nums mt-2">
            <caption class="sr-only">{{ p.label }} spend and budget by month</caption>
            <thead><tr class="text-left text-carbon-2"><th scope="col" class="py-1">Month</th><th scope="col" class="py-1 text-right">Spent</th><th scope="col" class="py-1 text-right">Budget</th></tr></thead>
            <tbody>
              <tr v-for="m in p.chart" :key="m.month" class="border-t border-calm-2">
                <th scope="row" class="py-1 text-left font-medium">{{ monthName(m.month) }}</th>
                <td class="py-1 text-right">{{ nothingBilled(p, m) ? '–' : monthSpentText(p, m.month, m.spent_usd, m.spend_incomplete) }}</td>
                <td class="py-1 text-right">{{ usd(m.budget_usd) }}</td>
              </tr>
            </tbody>
          </table>
        </details>

        <template v-if="p.shape === 'metered' && 'people_active_month' in p">
          <div class="mt-3 text-sm" data-testid="ai-budget-claude-people">
            <span class="font-semibold">People active this month:</span> {{ claude(p).people_active_month }}
            <template v-if="claude(p).seats_entered !== null"> · {{ claude(p).seats_entered }} seats on the rate plan</template>
          </div>
        </template>

        <template v-else-if="p.shape === 'seats-plus-credits'">
          <div class="mt-3 text-sm space-y-1" data-testid="ai-budget-github-seats">
            <div><span class="font-semibold">Seats active:</span> {{ github(p).seats.active }} of {{ github(p).seats.paid }}</div>
            <div v-if="!p.no_bill">Seats {{ usd(github(p).seats_usd_year) }} · credits {{ usd(github(p).credits_usd_year) }} this year</div>
            <div v-if="github(p).seats.price_usd !== null">{{ usd(github(p).seats.price_usd) }} a seat a month<template v-if="github(p).seats.monthly_base_usd !== null"> · base {{ usd(github(p).seats.monthly_base_usd) }} a month</template></div>
            <div data-testid="ai-budget-github-unused">
              <template v-if="github(p).seats.unused_monthly_usd !== null">{{ github(p).seats.unused }} unused seats cost {{ usd(github(p).seats.unused_monthly_usd) }} a month.</template>
              <template v-else>{{ github(p).seats.unused }} unused seats; seat price not set.</template>
              Unused means no activity in {{ github(p).seats.window_days }} days.
              <template v-if="github(p).seats.age_unknown > 0">{{ github(p).seats.age_unknown }} seats have no dates and are not counted.</template>
            </div>
          </div>
          <div v-if="github(p).unused_list" class="mt-3" data-testid="ai-budget-unused-list">
            <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2">Unused seats</h4>
            <p class="text-[12px] text-carbon-2">No activity in the last {{ github(p).seats.window_days }} days. This list shows; it does not remove anyone.</p>
            <table v-if="github(p).unused_list!.rows.length" class="w-full text-[13px] mt-1">
              <caption class="sr-only">GitHub Copilot seats with no activity in {{ github(p).seats.window_days }} days</caption>
              <thead><tr class="text-left text-carbon-2"><th scope="col" class="py-1">Person</th><th scope="col" class="py-1">Last activity</th><th scope="col" class="py-1 text-right">A month</th></tr></thead>
              <tbody>
                <tr v-for="r in github(p).unused_list!.rows" :key="r.person" class="border-t border-calm-2">
                  <th scope="row" class="py-1 text-left font-medium">{{ r.person }}</th>
                  <td class="py-1">{{ r.last_activity_at ? fmtUtcDay(r.last_activity_at, { year: true }) : 'No activity date' }}</td>
                  <td class="py-1 text-right tabular-nums">{{ usd(r.monthly_cost_usd) }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="github(p).unused_list!.total > github(p).unused_list!.shown" class="text-[12px] text-carbon-2 mt-1">Showing {{ github(p).unused_list!.shown }} of {{ github(p).unused_list!.total }}.</p>
          </div>
          <p v-else class="mt-3 text-[12px] text-carbon-2" data-testid="ai-budget-unused-list-admins">The names of the unused seats are shown to admins.</p>
        </template>

        <template v-else-if="p.shape === 'indicative-usage' || p.shape === 'metered'" />

        <template v-else>
          <div class="mt-3 text-sm space-y-2" data-testid="ai-budget-microsoft-pool">
            <div v-if="microsoft(p).pool.prepaid_remaining !== null">
              <span class="font-semibold">{{ formatCredits(microsoft(p).pool.prepaid_remaining!) }} of prepaid credits left</span><template v-if="microsoft(p).pool.balance_day"> on {{ fmtUtcDay(microsoft(p).pool.balance_day) }}</template>.
              <template v-if="microsoft(p).pool.run_out_day">Burning {{ formatCredits(microsoft(p).pool.burn_per_day ?? 0) }} a day: pay as you go from about {{ fmtUtcDay(microsoft(p).pool.run_out_day) }}.</template>
              <template v-else>{{ RUNOUT_NOTE[microsoft(p).pool.runout_kind] ?? '' }}</template>
            </div>
            <div v-else>{{ RUNOUT_NOTE[microsoft(p).pool.runout_kind] ?? 'No prepaid balance reported yet.' }}</div>
            <div v-if="microsoft(p).month_funding.split.length">
              <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2">How {{ monthName(microsoft(p).month_funding.month) }} was funded</h4>
              <ul class="list-none p-0 m-0">
                <li v-for="f in microsoft(p).month_funding.split" :key="f.funding_class" class="flex justify-between">
                  <span>{{ f.funding_class }}<span v-if="!f.charged" class="text-carbon-2"> (not billable)</span></span>
                  <span class="tabular-nums">{{ formatCredits(f.credits) }}</span>
                </li>
              </ul>
              <div v-if="microsoft(p).month_funding.charged_usd !== null" class="text-[12px] text-carbon-2">{{ usd(microsoft(p).month_funding.charged_usd) }} charged, estimated.</div>
            </div>
            <div v-if="microsoft(p).services.length">
              <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2">Which services</h4>
              <ul class="list-none p-0 m-0">
                <li v-for="sv in microsoft(p).services" :key="sv.service_id" class="flex justify-between"><span>{{ sv.service_id }}</span><span class="tabular-nums">{{ formatCredits(sv.credits) }}</span></li>
              </ul>
            </div>
            <div v-if="microsoft(p).idle" data-testid="ai-budget-microsoft-idle">
              <template v-if="microsoft(p).idle!.idle !== null">{{ microsoft(p).idle!.idle }} of {{ microsoft(p).idle!.seats }} seats idle in the last {{ microsoft(p).idle!.window_days }} days<template v-if="microsoft(p).idle!.is_estimate"> (estimated)</template><template v-if="microsoft(p).idle!.idle_monthly_usd !== null">, {{ usd(microsoft(p).idle!.idle_monthly_usd) }} a month</template>.</template>
            </div>
            <div v-if="microsoft(p).missing_days.length" class="text-[12px] text-brand-heart" data-testid="ai-budget-microsoft-missing">{{ microsoft(p).missing_days.length }} days have no credit report yet, so this month may be low.</div>
          </div>
        </template>
      </UiCard>
    </div>

    <UiCard data-testid="ai-budget-by-tool-footer">
      <h3 class="text-base font-bold text-carbon mb-2">Tool budgets against the company budget</h3>
      <ul class="list-none p-0 m-0 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        <li v-for="t in data.footer.tools" :key="t.tool" class="inline-flex items-center gap-1.5">
          <span class="inline-block w-3 h-3 rounded-full" :style="{ background: TOOL_COLOUR[t.tool] }" aria-hidden="true" />{{ t.label }} <strong class="tabular-nums">{{ usd(t.budget_usd) }}</strong>
        </li>
      </ul>
      <p class="text-sm mt-2">
        Tool budgets {{ usd(data.footer.tool_budgets_usd) }} · company budget {{ usd(data.footer.company_budget_usd) }}. {{ directionText }}
      </p>
      <p class="text-sm text-carbon-2 mt-1">
        Spent {{ spendText(data.footer.spent_usd, data.footer.spend_incomplete) }}<template v-if="hasMicrosoft"> (Microsoft 365 Copilot is an estimate)</template>
        · forecast {{ data.footer.forecast_usd === null ? 'not available yet' : usd(data.footer.forecast_usd) }}
        <template v-if="data.footer.left_out?.length"> · leaves out {{ data.footer.left_out.join(', ') }}: no bill received yet</template>
        <template v-for="n in data.footer.not_chargeable ?? []" :key="n.tool"> · leaves out {{ n.label }}: {{ n.note }}</template>
        <BudgetStatusChip v-if="data.footer.over_by_usd !== null" status="over" :over-by-usd="data.footer.over_by_usd" />
      </p>
    </UiCard>
  </div>
</template>
