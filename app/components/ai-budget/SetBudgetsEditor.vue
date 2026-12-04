<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import UiButton from '../ui/Button.vue'
import UiCard from '../ui/Card.vue'
import UiEmptyState from '../ui/EmptyState.vue'
import FetchErrorBanner from '../ui/FetchErrorBanner.vue'
import { apiErrorDetail } from '../../composables/useApiError'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'

interface Level {
  months: (string | null)[]
  total: string
}
interface BudgetsResp {
  year: number
  default_year: number
  can_set_company: boolean
  tool_options: { key: string; label: string }[]
  company: Level | null
  tools: ({ key: string } & Level)[]
  units: ({ id: string; code: string; display_name: string } & Level)[]
}
type Target = { level: 'company' } | { level: 'tool'; tool: string } | { level: 'unit'; unit_id: string }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const year = ref<number | null>(null)
const { data, error, status, refresh } = useLazyFetch<BudgetsResp | null>('/api/v1/ai-budget/budgets', {
  server: false,
  default: () => null,
  query: computed(() => (year.value === null ? {} : { year: year.value })),
})

const notAvailable = computed(() => {
  const c = (error.value as { statusCode?: number } | null)?.statusCode
  return c === 404 || c === 403
})
// why(invariant): the fetch is client-only (server: false), so the server render and the client's first render must agree on the skeleton; the body shows only after mount, whatever the fetch status says at that instant.
const mounted = ref(false)
onMounted(() => {
  mounted.value = true
})
const loading = computed(() => !mounted.value || (status.value === 'pending' && data.value == null))
const shownYear = computed(() => data.value?.year ?? year.value)
const anyBudget = computed(() => {
  const d = data.value
  if (!d) return false
  const rows: Level[] = [...(d.company ? [d.company] : []), ...d.tools, ...d.units]
  return rows.some((r) => r.months.some((m) => m !== null))
})

function stepYear(by: number) {
  const base = shownYear.value
  if (base === null) return
  editing.value = null
  year.value = base + by
}

const editing = ref<string | null>(null)
const mode = ref<'even' | 'months'>('even')
const yearUsd = ref('')
const monthsUsd = ref<string[]>(Array.from({ length: 12 }, () => ''))
const saving = ref(false)
const formError = ref<string | null>(null)
const savedNote = ref('')
const firstField = ref<HTMLInputElement[] | HTMLInputElement | null>(null)

function keyOf(t: Target): string {
  return t.level === 'company' ? 'company' : t.level === 'tool' ? `tool:${t.tool}` : `unit:${t.unit_id}`
}

async function startEdit(t: Target, level: Level) {
  editing.value = keyOf(t)
  formError.value = null
  savedNote.value = ''
  const hasAny = level.months.some((m) => m !== null)
  mode.value = 'even'
  yearUsd.value = hasAny ? level.total : ''
  monthsUsd.value = level.months.map((m) => m ?? '')
  await nextTick()
  const el = Array.isArray(firstField.value) ? firstField.value[0] : firstField.value
  el?.focus()
}

const MONEY = /^\d{1,12}(\.\d{1,2})?$/
const canSave = computed(() => {
  if (saving.value) return false
  if (mode.value === 'even') return MONEY.test(yearUsd.value.trim())
  return monthsUsd.value.every((m) => m.trim() === '' || MONEY.test(m.trim()))
})

async function save(t: Target, name: string) {
  if (!canSave.value || shownYear.value === null) return
  saving.value = true
  formError.value = null
  const split =
    mode.value === 'even'
      ? { mode: 'even' as const, year_usd: yearUsd.value.trim() }
      : { mode: 'months' as const, months_usd: monthsUsd.value.map((m) => (m.trim() === '' ? null : m.trim())) }
  try {
    await $fetch('/api/v1/ai-budget/budgets', { method: 'PUT', body: { ...t, year: shownYear.value, split } })
    editing.value = null
    savedNote.value = `${name}: ${shownYear.value} budget saved.`
    await refresh()
  } catch (e: unknown) {
    formError.value = apiErrorDetail(e, 'The budget was not saved.')
  } finally {
    saving.value = false
  }
}

const usd = (v: string) =>
  `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const rows = computed(() => {
  const d = data.value
  if (!d) return []
  const out: { key: string; name: string; sub?: string; target: Target; level: Level }[] = []
  if (d.company) out.push({ key: 'company', name: 'Company total', sub: 'All tools together', target: { level: 'company' }, level: d.company })
  for (const t of d.tools) {
    const label = d.tool_options.find((o) => o.key === t.key)?.label ?? t.key
    out.push({ key: `tool:${t.key}`, name: label, sub: 'One tool', target: { level: 'tool', tool: t.key }, level: t })
  }
  for (const u of d.units) {
    out.push({ key: `unit:${u.id}`, name: u.display_name, sub: BU_LABEL, target: { level: 'unit', unit_id: u.id }, level: u })
  }
  return out
})
</script>

<template>
  <section aria-labelledby="set-budgets-title" data-testid="set-budgets">
    <div class="flex items-end justify-between gap-4 flex-wrap mb-4">
      <div>
        <p class="text-[11px] font-bold uppercase tracking-[1.4px] text-brand-harmony">AI budget</p>
        <h2 id="set-budgets-title" class="text-xl font-bold text-carbon">Set budgets</h2>
        <p class="text-sm text-carbon-2 mt-1 max-w-2xl">
          One amount per month, for the whole year. The company, each tool and each {{ BU_LABEL }} have their own
          budget, and they do not have to add up to each other.
        </p>
      </div>
      <div v-if="shownYear !== null && !notAvailable" class="flex items-center gap-2" role="group" aria-label="Budget year">
        <UiButton kind="secondary" size="sm" data-testid="sbe-prev-year" :aria-label="`Show ${shownYear - 1}`" @click="stepYear(-1)">
          Previous
        </UiButton>
        <span class="text-sm font-bold text-carbon tabular-nums px-2" data-testid="sbe-year">{{ shownYear }}</span>
        <UiButton kind="secondary" size="sm" data-testid="sbe-next-year" :aria-label="`Show ${shownYear + 1}`" @click="stepYear(1)">
          Next
        </UiButton>
      </div>
    </div>

    <p class="sr-only" role="status" aria-live="polite" data-testid="sbe-status">{{ savedNote }}</p>
    <p v-if="savedNote" class="mb-3 text-sm text-rag-green" data-testid="sbe-saved">{{ savedNote }}</p>

    <UiEmptyState v-if="notAvailable" headline="Budgets are not available" sub="This part of TokenScope is not switched on for you, or you do not own a budget to set." />

    <template v-else>
      <FetchErrorBanner :error="error" label="the budgets" @retry="refresh()" />

      <div v-if="loading" class="space-y-2" aria-busy="true" data-testid="sbe-loading">
        <div v-for="n in 4" :key="n" class="h-14 rounded-lg bg-calm-2 animate-pulse" />
        <span class="sr-only">Loading budgets</span>
      </div>

      <template v-else-if="data">
        <UiEmptyState
          v-if="!anyBudget && rows.length === 0"
          :headline="`No budgets to set for ${data.year}`"
          :sub="`There is no ${BU_LABEL} you own and no company budget you can set.`"
        />
        <UiCard v-else>
          <p v-if="!anyBudget" class="px-4 pt-4 text-sm text-carbon-2" data-testid="sbe-empty">
            No budgets are set for {{ data.year }} yet. Choose Set budget on a row to start.
          </p>
          <ul class="divide-y divide-calm-2" :aria-label="`Budgets for ${data.year}`">
            <li v-for="r in rows" :key="r.key" class="px-4 py-3" :data-testid="`sbe-row-${r.key}`">
              <div class="flex items-center justify-between gap-4 flex-wrap">
                <div>
                  <div class="text-sm font-bold text-carbon">{{ r.name }}</div>
                  <div class="text-xs text-carbon-3">{{ r.sub }}</div>
                </div>
                <div class="flex items-center gap-4">
                  <div class="text-sm tabular-nums text-carbon" :data-testid="`sbe-total-${r.key}`">
                    <template v-if="r.level.months.some((m) => m !== null)">{{ usd(r.level.total) }} a year</template>
                    <span v-else class="text-carbon-3">No budget set</span>
                  </div>
                  <UiButton
                    v-if="editing !== r.key"
                    kind="secondary"
                    size="sm"
                    :data-testid="`sbe-edit-${r.key}`"
                    :aria-label="`Set budget for ${r.name}`"
                    @click="startEdit(r.target, r.level)"
                  >
                    Set budget
                  </UiButton>
                </div>
              </div>

              <form v-if="editing === r.key" class="mt-3 rounded-lg bg-brand-harmony-sheer/40 p-4" :data-testid="`sbe-form-${r.key}`" @submit.prevent="save(r.target, r.name)">
                <fieldset class="mb-3">
                  <legend class="text-xs font-semibold text-carbon mb-1">How to set {{ data.year }}</legend>
                  <label class="mr-4 text-sm"><input v-model="mode" type="radio" value="even" class="mr-1" :name="`mode-${r.key}`">Split the year evenly</label>
                  <label class="text-sm"><input v-model="mode" type="radio" value="months" class="mr-1" :name="`mode-${r.key}`">Set each month</label>
                </fieldset>

                <div v-if="mode === 'even'">
                  <label :for="`sbe-year-${r.key}`" class="text-xs font-semibold text-carbon">Year total (USD)</label>
                  <input
                    :id="`sbe-year-${r.key}`"
                    ref="firstField"
                    v-model="yearUsd"
                    type="text"
                    inputmode="decimal"
                    placeholder="120000.00"
                    class="mt-1 block w-56 px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                    :aria-describedby="`sbe-hint-${r.key}`"
                    :data-testid="`sbe-year-input-${r.key}`"
                  >
                  <p :id="`sbe-hint-${r.key}`" class="mt-1 text-xs text-carbon-3">
                    Twelve equal months, rounded to the cent. Any leftover cent goes on December.
                  </p>
                </div>
                <div v-else class="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div v-for="(m, i) in MONTHS" :key="m">
                    <label :for="`sbe-m-${r.key}-${i}`" class="text-xs font-semibold text-carbon">{{ m }}</label>
                    <input
                      :id="`sbe-m-${r.key}-${i}`"
                      :ref="i === 0 ? 'firstField' : undefined"
                      v-model="monthsUsd[i]"
                      type="text"
                      inputmode="decimal"
                      placeholder="No budget"
                      class="mt-1 w-full px-3 py-2 text-sm border border-calm-2 rounded-md font-mono focus:border-brand-harmony"
                    >
                  </div>
                </div>

                <p v-if="formError" class="mt-3 text-sm text-rag-red" role="alert" data-testid="sbe-error">{{ formError }}</p>

                <div class="mt-4 flex gap-2">
                  <UiButton type="submit" kind="primary" size="sm" :disabled="!canSave" :data-testid="`sbe-save-${r.key}`">
                    {{ saving ? 'Saving…' : 'Save budget' }}
                  </UiButton>
                  <UiButton kind="ghost" size="sm" :disabled="saving" @click="editing = null">Cancel</UiButton>
                </div>
              </form>
            </li>
          </ul>
        </UiCard>
        <p v-if="rows.length > 0" class="mt-3 text-xs text-carbon-3">
          {{ BU_LABEL_PLURAL }} you do not own are not shown. Budgets count what is used, not what is bought.
        </p>
      </template>
    </template>
  </section>
</template>
