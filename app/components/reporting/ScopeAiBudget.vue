<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import FetchErrorBanner from '../ui/FetchErrorBanner.vue'
import ExportCsvButton from './ExportCsvButton.vue'
import BudgetOverview from '../ai-budget/BudgetOverview.vue'
import BudgetByTool from '../ai-budget/BudgetByTool.vue'
import BudgetByUnit from '../ai-budget/BudgetByUnit.vue'
import { resolveSelection, viewsFor, VIEW_LABEL } from '../ai-budget/view-state'
import { fmtUtcDay } from '../../composables/useFormat'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { AI_BUDGET_VIEW_ENDPOINTS } from '#shared/ai-budget/types'
import type { AiBudgetSummary, AiBudgetTools, AiBudgetUnits, UnitPanel } from '#shared/ai-budget/types'
import type { AiBudgetAudienceKind } from '#shared/auth/report-visibility'
import type { AiBudgetView } from '#shared/alerts/budget-links'
import type { LocationQueryRaw } from 'vue-router'

const props = withDefaults(defineProps<{ audience?: AiBudgetAudienceKind; canSetBudgets?: boolean }>(), {
  audience: 'all',
  canSetBudgets: false,
})

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/
const route = useRoute()
const router = useRouter()
const { today } = useServerClock()

const sel = computed(() => resolveSelection(route.query as Record<string, unknown>, props.audience))
const views = computed(() => viewsFor(props.audience))
const queryMonth = computed(() => {
  const m = route.query.month
  const v = Array.isArray(m) ? m[0] : m
  return typeof v === 'string' && MONTH_RE.test(v) ? v : null
})
const unitMonth = computed<string | null>(() =>
  sel.value.period === 'year' ? null : (queryMonth.value ?? today.value?.slice(0, 7) ?? null),
)
const clockReady = computed(() => sel.value.view !== 'by-unit' || sel.value.period === 'year' || unitMonth.value !== null)

type Body = AiBudgetSummary | AiBudgetTools | AiBudgetUnits
const data = ref<Body | null>(null)
const loading = ref(false)
const error = ref<unknown>(null)
let seq = 0

function requestQuery(): Record<string, string> {
  const q: Record<string, string> = {}
  const s = sel.value
  q.view = s.view
  if (s.view !== 'by-unit' && s.tool) q.tool = s.tool
  if (s.view === 'by-unit') {
    if (s.unit) q.unit = s.unit
    if (unitMonth.value) q.month = unitMonth.value
  }
  return q
}

async function load() {
  if (!clockReady.value) return
  const mine = ++seq
  loading.value = true
  error.value = null
  const view = sel.value.view
  try {
    const body = await $fetch<Body>(AI_BUDGET_VIEW_ENDPOINTS[view], { query: requestQuery(), retry: false })
    if (mine !== seq) return
    data.value = body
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
  () => [sel.value.view, sel.value.tool, sel.value.unit, sel.value.period, unitMonth.value, props.audience] as const,
  load,
)

function go(patch: Record<string, string | null>) {
  const next: LocationQueryRaw = { ...route.query, ...patch }
  const query = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== null)) as LocationQueryRaw
  void router.replace({ query })
}
const pickView = (v: AiBudgetView) => go({ view: v, tool: null, unit: null })

const errorCode = computed(() => (error.value as { statusCode?: number; status?: number } | null)?.statusCode ?? (error.value as { status?: number } | null)?.status ?? null)
const unitGone = computed(() => errorCode.value === 404 && sel.value.view === 'by-unit' && sel.value.unit !== null)
const notAvailable = computed(() => (errorCode.value === 404 || errorCode.value === 403) && !unitGone.value)
const failed = computed(() => error.value !== null && !unitGone.value && !notAvailable.value)

const current = computed(() => {
  const d = data.value
  return d && d.view === sel.value.view ? d : null
})
const summary = computed(() => (current.value?.view === 'overview' ? (current.value as AiBudgetSummary) : null))
const tools = computed(() => (current.value?.view === 'by-tool' ? (current.value as AiBudgetTools) : null))
const units = computed(() => (current.value?.view === 'by-unit' ? (current.value as AiBudgetUnits) : null))

watch(units, (u) => {
  if (u && u.clamped_to_owned_units && u.units.length === 1 && !sel.value.unit) go({ unit: u.units[0]!.unit_id })
})

const settledLabel = computed(() => {
  const c = current.value?.clock
  return c?.settled_through ? `settled through ${fmtUtcDay(c.settled_through, { year: true })} (UTC)` : null
})

function fetchPeople(cursor: string): Promise<UnitPanel> {
  const q = { ...requestQuery(), people_cursor: cursor }
  return $fetch<AiBudgetUnits>(AI_BUDGET_VIEW_ENDPOINTS['by-unit'], { query: q, retry: false }).then((r) => {
    if (!r.selected_unit) throw new Error('unit missing')
    return r.selected_unit
  })
}

const exportParams = computed<Record<string, string>>(() =>
  sel.value.view === 'by-unit'
    ? { report: 'units', ...(unitMonth.value ? { month: unitMonth.value } : {}) }
    : { report: 'summary' },
)
const exportName = computed(() => `ai-budget-${exportParams.value.report}-${exportParams.value.month ?? current.value?.year ?? 'current'}.csv`)
const showExport = computed(() => current.value !== null && (sel.value.view !== 'by-tool'))
</script>

<template>
  <div data-testid="scope-ai-budget-container">
    <header class="flex items-start justify-between gap-4 flex-wrap mb-6">
      <div class="min-w-0">
        <div class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">Reporting · One budget, every tool</div>
        <h2 class="text-2xl font-extrabold tracking-[-0.8px] text-carbon mt-0.5">AI budget</h2>
        <div v-if="settledLabel" class="text-[12px] font-semibold text-carbon-2 mt-1" data-testid="ai-budget-settled">All tools · {{ settledLabel }}</div>
      </div>
      <div class="flex items-center gap-2 flex-wrap print:hidden">
        <nav v-if="views.length > 1" aria-label="AI budget views" class="inline-flex p-0.5 bg-calm-2 rounded-lg gap-0.5" data-testid="ai-budget-views">
          <button
            v-for="v in views"
            :key="v"
            type="button"
            class="px-3 py-1.5 text-xs font-semibold rounded-md whitespace-nowrap"
            :class="sel.view === v ? 'bg-white text-brand-harmony shadow-sm' : 'text-carbon-2 hover:text-brand-harmony'"
            :aria-current="sel.view === v ? 'page' : undefined"
            :data-testid="`ai-budget-view-${v}`"
            @click="pickView(v)"
          >{{ VIEW_LABEL[v] }}</button>
        </nav>
        <NuxtLink v-if="canSetBudgets" to="/reporting/budgets" class="text-sm font-semibold text-brand-harmony underline" data-testid="ai-budget-set-budgets">Set budgets</NuxtLink>
        <ExportCsvButton v-if="showExport" endpoint="/api/v1/ai-budget/export" :params="exportParams" :filename="exportName" />
      </div>
    </header>

    <FetchErrorBanner v-if="failed" :error="error" label="the AI budget" @retry="load" />

    <UiCard v-else-if="notAvailable" data-testid="ai-budget-not-available">
      <UiEmptyState headline="The AI budget is not available" sub="It is switched off, or your role does not include it. Ask your workspace admin if you think you should see it." />
    </UiCard>

    <UiCard v-else-if="unitGone" data-testid="ai-budget-unit-gone">
      <UiEmptyState :headline="`That ${BU_LABEL} is not available to you`" :sub="`It does not exist, or you do not own it.`">
        <UiButton kind="secondary" size="sm" @click="go({ unit: null })">Show the list</UiButton>
      </UiEmptyState>
    </UiCard>

    <div v-else-if="current === null" role="status" aria-live="polite" class="text-sm text-carbon-2 py-12 text-center" data-testid="ai-budget-loading">Loading the AI budget</div>

    <BudgetOverview v-else-if="summary" :data="summary" :can-set-budgets="canSetBudgets" @open-tool="(t) => go({ view: 'by-tool', tool: t, unit: null })" />
    <BudgetByTool v-else-if="tools" :data="tools" />
    <BudgetByUnit
      v-else-if="units"
      :data="units"
      :selected-unit="sel.unit"
      :fetch-people="fetchPeople"
      @select-unit="(id) => go({ unit: id })"
      @period="(p) => go({ period: p === 'year' ? 'year' : null })"
    />
    <div v-if="loading && current !== null" class="sr-only" role="status">Refreshing</div>
  </div>
</template>
