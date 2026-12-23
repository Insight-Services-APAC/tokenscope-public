<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import EstimatedBadge from '../m365/EstimatedBadge.vue'
import BudgetStatusChip from './BudgetStatusChip.vue'
import BudgetUnitChanges from './BudgetUnitChanges.vue'
import { fmtUsd } from '../../composables/useFormat'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { BILL_PROVIDERS } from '#shared/usage/provider-capabilities'
import type { AiBudgetUnits, FigureClass, UnitFigure, UnitPanel } from '#shared/ai-budget/types'
import { CLASS_LABEL, monthName, spendText, TOOL_COLOUR } from './view-state'

const props = defineProps<{
  data: AiBudgetUnits
  selectedUnit: string | null
  fetchPeople: (cursor: string) => Promise<UnitPanel>
}>()
const emit = defineEmits<{ 'select-unit': [id: string | null]; period: [p: 'month' | 'year'] }>()

const usd = (v: number | null | undefined) => fmtUsd(v, { whole: true })
const isMonth = computed(() => props.data.period.kind === 'month')
const title = computed(() =>
  isMonth.value && props.data.period.month ? `${monthName(props.data.period.month)} by ${BU_LABEL}` : `${props.data.year} by ${BU_LABEL}`,
)
const classLabel = (f: UnitFigure) => CLASS_LABEL[f.class as FigureClass] ?? f.class
const colourOf = (t: string) => TOOL_COLOUR[t as keyof typeof TOOL_COLOUR] ?? 'var(--lane-other)'
// why(provider): an unfinished Copilot bill has its own mark and a firm figure; only a tool that can leave a line without a price makes its figure a floor.
const figureText = (f: UnitFigure) => (hasFloor(f) ? spendText(f.usd, true) : usd(f.usd))
const hasFloor = (f: UnitFigure) => !f.complete && f.tool in BILL_PROVIDERS && BILL_PROVIDERS[f.tool as keyof typeof BILL_PROVIDERS].unpricedLines
const barWidth = (n: number, of: number) => (of > 0 ? `${Math.min(100, Math.max(0, (n / of) * 100))}%` : '0%')
const maxSpent = computed(() => Math.max(0, ...props.data.units.map((u) => u.spent_usd ?? 0)))
const panel = computed(() => props.data.selected_unit)
const panelUnit = computed(() => props.data.units.find((u) => u.unit_id === panel.value?.unit_id) ?? null)
const hasMicrosoft = computed(() => props.data.units.some((u) => u.figures.some((f) => f.estimated)))

const morePeople = ref<{ teammate_id: string; name: string; usd: number }[]>([])
const cursor = ref<string | null>(null)
const loadingMore = ref(false)
const moreError = ref(false)
watch(
  () => [panel.value?.unit_id, panel.value?.people.rows, props.data.period.from, props.data.period.to] as const,
  () => {
    morePeople.value = []
    cursor.value = panel.value?.people.next_cursor ?? null
    moreError.value = false
  },
  { immediate: true },
)
const allPeople = computed(() => [...(panel.value?.people.rows ?? []), ...morePeople.value])
async function loadMore() {
  if (!cursor.value || loadingMore.value) return
  loadingMore.value = true
  moreError.value = false
  try {
    const next = await props.fetchPeople(cursor.value)
    morePeople.value = [...morePeople.value, ...next.people.rows]
    cursor.value = next.people.next_cursor
  } catch {
    moreError.value = true
  } finally {
    loadingMore.value = false
  }
}

const fundingBehind = (tool: string): boolean => props.data.unallocated?.some((l) => l.tool === tool && l.funding_report_behind) ?? false
</script>

<template>
  <div data-testid="ai-budget-by-unit" class="space-y-4">
    <div class="flex items-center justify-between gap-4 flex-wrap">
      <h3 class="text-lg font-bold text-carbon" data-testid="ai-budget-unit-title">{{ title }}</h3>
      <div class="inline-flex p-0.5 bg-calm-2 rounded-lg gap-0.5" role="group" aria-label="Period">
        <button type="button" class="px-3 py-1.5 text-xs font-semibold rounded-md" :class="!isMonth ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2'" :aria-pressed="!isMonth" data-testid="ai-budget-period-year" @click="emit('period', 'year')">Year</button>
        <button type="button" class="px-3 py-1.5 text-xs font-semibold rounded-md" :class="isMonth ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2'" :aria-pressed="isMonth" data-testid="ai-budget-period-month" @click="emit('period', 'month')">Month</button>
      </div>
    </div>
    <p v-if="data.clamped_to_owned_units" class="text-[12px] text-carbon-2" data-testid="ai-budget-clamped">You see the {{ BU_LABEL_PLURAL }} you own.</p>

    <div v-if="data.incomplete.length" class="rounded-md bg-brand-hunger-sheer border border-brand-hunger/40 px-4 py-3 text-sm text-brand-heart" role="status" data-testid="ai-budget-units-incomplete">
      <div class="font-semibold">These totals are incomplete</div>
      <ul class="list-disc pl-5"><li v-for="n in data.incomplete" :key="n">{{ n }}</li></ul>
    </div>
    <p v-if="data.partial_months.length" class="text-[12px] text-carbon-2" data-testid="ai-budget-partial-months">
      Still filling: {{ data.partial_months.map(monthName).join(', ') }}. A month that is not settled yet can still move.
    </p>

    <div class="grid gap-4 lg:grid-cols-3">
      <UiCard class="lg:col-span-2" flush>
        <UiEmptyState v-if="data.units.length === 0" :headline="`No ${BU_LABEL_PLURAL} to show`" :sub="`No ${BU_LABEL} has spend or a budget in this period.`" />
        <div v-else class="overflow-x-auto p-4">
          <table class="w-full text-[13px]" data-testid="ai-budget-units-table">
            <caption class="sr-only">{{ title }}: budget, spend by tool, billed and indicative figures, forecast and status</caption>
            <thead>
              <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-2">
                <th scope="col" class="py-2 pr-3">{{ BU_LABEL }} and owner</th>
                <th scope="col" class="py-2 pr-3 text-right">Budget</th>
                <th scope="col" class="py-2 pr-3">Spend by tool</th>
                <th scope="col" class="py-2 pr-3 text-right">Billed</th>
                <th v-if="hasMicrosoft" scope="col" class="py-2 pr-3 text-right">Indicative</th>
                <th scope="col" class="py-2 pr-3 text-right">{{ isMonth ? 'Month forecast' : 'Forecast' }}</th>
                <th scope="col" class="py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="u in data.units"
                :key="u.unit_id"
                class="border-t border-calm-2 align-top"
                :class="selectedUnit === u.unit_id ? 'bg-brand-harmony-lite' : ''"
                :data-testid="`ai-budget-unit-${u.unit_id}`"
                :data-selected="selectedUnit === u.unit_id ? 'true' : undefined"
              >
                <th scope="row" class="py-2 pr-3 text-left font-normal">
                  <button type="button" class="font-bold text-carbon text-left underline-offset-2 hover:underline" :aria-pressed="selectedUnit === u.unit_id" data-testid="ai-budget-unit-select" @click="emit('select-unit', u.unit_id)">{{ u.name }}</button>
                  <div class="text-[12px] text-carbon-2">{{ u.owners.length ? u.owners.join(', ') : 'No owner yet' }}</div>
                </th>
                <td class="py-2 pr-3 text-right tabular-nums">
                  <template v-if="u.own_budget_usd !== null">{{ usd(u.own_budget_usd) }}</template>
                  <template v-else-if="u.project_budgets_usd !== null">
                    {{ usd(u.project_budgets_usd) }}
                    <div class="text-[11px] text-carbon-2" data-testid="ai-budget-project-budgets">{{ u.project_budgets_label ?? 'project budgets (usage)' }}</div>
                  </template>
                  <template v-else>–</template>
                </td>
                <td class="py-2 pr-3 min-w-[220px]">
                  <div class="flex h-2.5 rounded-full overflow-hidden bg-calm-2" aria-hidden="true">
                    <span v-for="f in u.figures" :key="f.tool" class="block h-full" :style="{ width: barWidth(f.usd ?? 0, maxSpent), background: colourOf(f.tool) }" />
                  </div>
                  <ul class="list-none p-0 mt-1 space-y-0.5">
                    <li v-for="f in u.figures" :key="f.tool" class="text-[12px]" :data-testid="`ai-budget-figure-${f.tool}`">
                      <span class="inline-block w-2 h-2 rounded-full mr-1" :style="{ background: colourOf(f.tool) }" aria-hidden="true" />{{ f.label }} <span class="tabular-nums font-semibold">{{ figureText(f) }}</span>
                      <span class="text-carbon-2"> · {{ classLabel(f) }}</span>
                      <EstimatedBadge v-if="f.estimated" class="ml-1" />
                      <span v-if="f.unclassified_usd > 0" class="text-carbon-2" data-testid="ai-budget-unclassified"> · {{ usd(f.unclassified_usd) }} unclassified, never charged</span>
                      <span v-else-if="!f.chargeable && !f.estimated" class="text-carbon-2"> · not charged</span>
                      <span v-if="!f.complete" class="text-brand-heart"> · incomplete</span>
                    </li>
                  </ul>
                </td>
                <td class="py-2 pr-3 text-right tabular-nums font-semibold">{{ spendText(u.billed_usd, u.spend_incomplete) }}</td>
                <td v-if="hasMicrosoft" class="py-2 pr-3 text-right tabular-nums">{{ usd(u.indicative_usd) }}</td>
                <td class="py-2 pr-3 text-right tabular-nums">{{ usd(u.month_forecast_usd) }}</td>
                <td class="py-2">
                  <BudgetStatusChip v-if="u.own_budget_usd !== null" :status="u.status" :over-by-usd="u.over_by_usd" />
                  <span v-else class="text-[12px] text-carbon-2">No budget of its own</span>
                </td>
              </tr>
              <template v-if="data.unallocated">
                <tr v-for="l in data.unallocated" :key="l.tool" class="border-t border-calm-2 text-carbon-2" :data-testid="`ai-budget-unallocated-${l.tool}`">
                  <th scope="row" class="py-2 pr-3 text-left font-normal">Not in any {{ BU_LABEL }}: {{ l.label }}<EstimatedBadge v-if="l.estimated" class="ml-1" /></th>
                  <td class="py-2 pr-3 text-right">–</td>
                  <td class="py-2 pr-3 text-[12px]">
                    <template v-if="l.funding_report_behind">The funding report has not caught up.</template>
                    <template v-else>What the {{ l.label }} bill does not place in a {{ BU_LABEL }}.</template>
                  </td>
                  <td class="py-2 pr-3 text-right tabular-nums">{{ l.estimated ? '' : spendText(l.usd, l.spend_incomplete) }}</td>
                  <td v-if="hasMicrosoft" class="py-2 pr-3 text-right tabular-nums">{{ l.estimated ? usd(l.usd) : '' }}</td>
                  <td class="py-2 pr-3" /><td class="py-2" />
                </tr>
              </template>
              <tr v-if="data.totals" class="border-t-2 border-calm-2 font-bold" data-testid="ai-budget-units-totals">
                <th scope="row" class="py-2 pr-3 text-left">All {{ BU_LABEL_PLURAL }}</th>
                <td class="py-2 pr-3 text-right tabular-nums">{{ usd(data.totals.budget_usd) }}</td>
                <td class="py-2 pr-3" />
                <td class="py-2 pr-3 text-right tabular-nums">{{ spendText(data.totals.billed_usd, data.totals.spend_incomplete) }}</td>
                <td v-if="hasMicrosoft" class="py-2 pr-3 text-right tabular-nums">{{ usd(data.totals.indicative_usd) }}</td>
                <td class="py-2 pr-3" /><td class="py-2" />
              </tr>
            </tbody>
          </table>
          <details v-if="data.reconciliation" class="mt-3 text-[13px]" data-testid="ai-budget-reconciliation">
            <summary class="cursor-pointer font-semibold text-brand-harmony">How the units and the unallocated lines add up</summary>
            <ul class="list-none p-0 mt-2 space-y-1">
              <li v-for="r in data.reconciliation" :key="r.tool" :data-testid="`ai-budget-reconciliation-${r.tool}`">
                <template v-if="fundingBehind(r.tool)">{{ r.label }}: the funding report has not caught up, so the {{ BU_LABEL_PLURAL }} ({{ usd(r.units_usd) }}) are not compared with the company line yet.</template>
                <template v-else>{{ r.label }}: {{ spendText(r.units_usd, r.units_incomplete) }} in {{ BU_LABEL_PLURAL }} + {{ spendText(r.unallocated_usd, r.unallocated_incomplete) }} not in one = {{ spendText(r.total_usd, r.spend_incomplete) }}</template>
              </li>
            </ul>
          </details>
          <p v-if="data.microsoft_note" class="text-[12px] text-carbon-2 mt-3" data-testid="ai-budget-microsoft-note">{{ data.microsoft_note }}</p>
          <p v-if="data.forecast_note" class="text-[12px] text-carbon-2 mt-1" data-testid="ai-budget-forecast-note">{{ data.forecast_note }}</p>
          <p class="text-[12px] text-carbon-2 mt-1">Days are UTC.</p>
        </div>
      </UiCard>

      <UiCard v-if="panel" data-testid="ai-budget-unit-panel" aria-labelledby="ai-budget-unit-panel-h">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-2">{{ BU_LABEL }}</div>
            <h3 id="ai-budget-unit-panel-h" class="text-xl font-extrabold text-carbon">{{ panelUnit?.name ?? 'Selected unit' }}</h3>
            <div class="text-[12px] text-carbon-2">{{ panelUnit?.owners.length ? 'Owner ' + panelUnit.owners.join(', ') : 'No owner yet' }}</div>
          </div>
          <UiButton kind="secondary" size="sm" data-testid="ai-budget-unit-close" @click="emit('select-unit', null)">Close</UiButton>
        </div>
        <p class="text-[12px] text-carbon-2 mt-2" data-testid="ai-budget-unit-lens-note">{{ panel.lens_note }}</p>
        <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2 mt-3">Tools</h4>
        <ul class="list-none p-0 m-0 divide-y divide-calm-2">
          <li v-for="f in panel.figures" :key="f.tool" class="py-1.5 flex justify-between gap-2 text-sm">
            <span><span class="inline-block w-2 h-2 rounded-full mr-1" :style="{ background: colourOf(f.tool) }" aria-hidden="true" />{{ f.label }} <span class="text-[12px] text-carbon-2">· {{ classLabel(f) }}</span><EstimatedBadge v-if="f.estimated" class="ml-1" /></span>
            <span class="tabular-nums font-semibold">{{ figureText(f) }}</span>
          </li>
        </ul>
        <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2 mt-3">Top projects</h4>
        <p v-if="panel.projects.length === 0" class="text-sm text-carbon-2">No project usage in this period.</p>
        <ul v-else class="list-none p-0 m-0 divide-y divide-calm-2" data-testid="ai-budget-unit-projects">
          <li v-for="p in panel.projects" :key="p.project_id ?? p.name" class="py-1.5 flex justify-between gap-2 text-sm"><span>{{ p.name }}</span><span class="tabular-nums font-semibold">{{ usd(p.usd) }}</span></li>
        </ul>
        <p v-if="panel.projects_total > panel.projects.length" class="text-[12px] text-carbon-2">Top {{ panel.projects.length }} of {{ panel.projects_total }} projects. Project usage is usage, not the bill.</p>
        <h4 class="text-[11px] font-bold uppercase tracking-[1px] text-carbon-2 mt-3">Top people</h4>
        <p v-if="!panel.people.visible" class="text-sm text-carbon-2" data-testid="ai-budget-people-hidden">{{ panel.people.reason ?? 'People are not shown to you for this unit.' }}</p>
        <template v-else>
          <p v-if="allPeople.length === 0" class="text-sm text-carbon-2">No people with usage in this period.</p>
          <ul v-else class="list-none p-0 m-0 divide-y divide-calm-2" data-testid="ai-budget-unit-people">
            <li v-for="p in allPeople" :key="p.teammate_id" class="py-1.5 flex justify-between gap-2 text-sm"><span>{{ p.name }}</span><span class="tabular-nums font-semibold">{{ usd(p.usd) }}</span></li>
          </ul>
          <p class="text-[12px] text-carbon-2 mt-1">Showing {{ allPeople.length }} of {{ panel.people.total }}.</p>
          <p v-if="moreError" class="text-[12px] text-brand-heart" role="alert" data-testid="ai-budget-people-error">The next people did not load.</p>
          <UiButton v-if="cursor" kind="secondary" size="sm" class="mt-2" :disabled="loadingMore" data-testid="ai-budget-people-more" @click="loadMore">{{ loadingMore ? 'Loading' : moreError ? 'Try again' : 'Show more people' }}</UiButton>
        </template>
      </UiCard>
    </div>
    <BudgetUnitChanges v-if="panel" :key="panel.unit_id" :unit-id="panel.unit_id" :unit-name="panelUnit?.name ?? `This ${BU_LABEL}`" />
  </div>
</template>
