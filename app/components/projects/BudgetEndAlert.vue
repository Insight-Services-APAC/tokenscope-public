<script setup lang="ts">
import { computed, ref } from 'vue'
import { apiErrorDetail, isConfirmedRejection } from '../../composables/useApiError'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { monthsWords } from '#shared/projects/budget-end'
import { shiftUtcDay } from '#shared/reports/clock'
import type { BudgetEndAlert as Alert } from '#shared/projects/setup'

const props = defineProps<{ projectId: string; projectName: string; alert: Alert }>()
const emit = defineEmits<{ changed: [] }>()

const past = computed(() => props.alert.days_left < 0)
const firstUncovered = computed(() => shiftUtcDay(props.alert.last_budget_day, 1))
const renewLabel = computed(() => {
  const r = props.alert.renewal
  return `Renew: ${monthsWords(r.first_day, r.last_day)} at ${fmtUsd(r.monthly_usd, { whole: true })} a month (${fmtUsd(r.total_usd, { whole: true })} in all)`
})
const recentLine = computed(() => {
  const r = props.alert.renewal.recent
  if (!r) return ''
  const months = r.months === 1 ? 'the last settled month' : `the last ${r.months === 3 ? 'three' : r.months} settled months`
  return `Suggested from this project's own spend in ${months} (${fmtUsd(r.average_usd, { whole: true })} a month on average).`
})

const busy = ref(false)
const error = ref<string | null>(null)
const formOpen = ref(false)
const amount = ref(props.alert.renewal.total_usd)
const initialFrom = props.alert.renewal.first_day
const initialUntil = shiftUtcDay(props.alert.renewal.last_day, 1)
const from = ref(initialFrom)
const until = ref(initialUntil)
// why(invariant): a date the manager did not change keeps the exact stored bound (the last budget's end, the project's end); only a changed date becomes UTC midnight, so an amount-only change never overlaps the budget it follows.
const formEffective = computed(() => {
  const r = props.alert.renewal
  const lower = from.value === initialFrom ? r.from : `${from.value}T00:00:00Z`
  const upper = until.value === initialUntil ? r.until : `${until.value}T00:00:00Z`
  return `[${lower},${upper})`
})
const canSave = computed(
  () => !busy.value && /^\d{1,12}(\.\d{1,2})?$/.test(amount.value) && Number(amount.value) > 0 && !!from.value && !!until.value && from.value < until.value,
)

function failed(err: unknown, rejected: string, what: string): string {
  if (isConfirmedRejection(err)) return apiErrorDetail(err, rejected)
  emit('changed')
  return `We could not tell whether ${what}. This page is being reloaded: check it before trying again.`
}

// why(rbac): the renewal is the same request the budget form sends, so the same route decides who may set a budget and whether the period overlaps another.
async function setBudget(body: { budget_usd: string; effective: string }) {
  busy.value = true
  error.value = null
  try {
    await $fetch('/api/v1/allocations', {
      method: 'POST',
      body: { project_id: props.projectId, budget_usd: body.budget_usd, effective: body.effective },
    })
    emit('changed')
  } catch (err) {
    error.value = failed(err, 'Could not set the budget.', 'the budget was set')
  } finally {
    busy.value = false
  }
}

async function renew() {
  const r = props.alert.renewal
  await setBudget({ budget_usd: r.total_usd, effective: `[${r.from},${r.until})` })
}

async function meantToEnd() {
  busy.value = true
  error.value = null
  try {
    await $fetch(`/api/v1/projects/${props.projectId}/budget-end-ack`, {
      method: 'POST',
      body: { budget_end_day: props.alert.last_budget_day },
    })
    emit('changed')
  } catch (err) {
    error.value = failed(err, 'Could not save that.', 'it was saved')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section
    class="rounded-lg border border-brand-hunger/40 bg-brand-hunger-sheer px-4 py-3"
    aria-labelledby="budget-end-h"
    data-testid="budget-end-alert"
  >
    <h3 id="budget-end-h" class="text-sm font-bold text-carbon" data-testid="budget-end-title">
      <span aria-hidden="true">&#9888; </span>
      {{ past ? 'This budget ended on' : 'This budget ends on' }} {{ fmtUtcDay(alert.last_budget_day) }} (UTC) and nothing follows it.
    </h3>
    <p class="text-[12px] text-carbon-2 mt-1" data-testid="budget-end-body">
      {{ past ? 'Since' : 'From' }} {{ fmtUtcDay(firstUncovered) }}, usage on {{ projectName }} {{ past ? 'shows' : 'will show' }} as "no budget set" and its budget alerts stop.
      The project itself runs to {{ fmtUtcDay(alert.project_last_day, { year: true }) }}.
    </p>
    <div class="flex items-center gap-3 flex-wrap mt-2">
      <UiButton kind="primary" size="sm" :disabled="busy" data-testid="budget-end-renew" @click="renew">
        {{ renewLabel }}
      </UiButton>
      <button
        type="button"
        class="text-[12px] font-semibold text-brand-harmony underline"
        :aria-expanded="formOpen"
        data-testid="budget-end-set"
        @click="formOpen = !formOpen"
      >
        Set a different budget
      </button>
      <button
        type="button"
        class="text-[12px] font-semibold text-brand-harmony underline disabled:opacity-50"
        :disabled="busy"
        data-testid="budget-end-meant"
        @click="meantToEnd"
      >
        It is meant to end
      </button>
    </div>
    <div v-if="formOpen" class="flex items-end gap-2 flex-wrap mt-3" data-testid="budget-end-form">
      <label class="text-[11px] text-carbon-3">
        Total for the period (USD)
        <input v-model="amount" inputmode="decimal" class="block w-28 px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="budget-end-amount">
      </label>
      <label class="text-[11px] text-carbon-3">
        From (UTC)
        <input v-model="from" type="date" class="block px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="budget-end-from">
      </label>
      <label class="text-[11px] text-carbon-3">
        Until (UTC, not included)
        <input v-model="until" type="date" class="block px-2 py-1.5 text-sm border border-calm-2 rounded-md" data-testid="budget-end-until">
      </label>
      <UiButton
        kind="secondary"
        size="sm"
        :disabled="!canSave"
        data-testid="budget-end-save"
        @click="setBudget({ budget_usd: amount, effective: formEffective })"
      >
        Set budget
      </UiButton>
    </div>
    <p class="text-[11px] text-carbon-3 mt-2" data-testid="budget-end-source">
      Renewing keeps the last budget's monthly rate for every month up to the project's end, so the budget below is its total for that whole period. <template v-if="recentLine">{{ recentLine }} </template>Budgets report, they block nothing.
    </p>
    <p v-if="error" class="text-[12px] text-brand-heart mt-2" role="alert" data-testid="budget-end-error">{{ error }}</p>
  </section>
</template>
