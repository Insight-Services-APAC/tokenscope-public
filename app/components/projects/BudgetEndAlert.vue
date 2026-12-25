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
  if (!r) return ''
  return `Renew: ${monthsWords(r.first_day, r.last_day)} at ${fmtUsd(r.monthly_usd, { whole: true })} a month (${fmtUsd(r.total_usd, { whole: true })} in all)`
})
const renewSource = computed(() => {
  if (!props.alert.renewal) return 'The last budget has no amount a month to renew. Set a new budget under Manage, or say it is meant to end.'
  return props.alert.project_last_day
    ? "Renewing keeps the last budget's monthly amount for every month up to the project's end. One-off top-ups are not carried over."
    : "Renewing keeps the last budget's monthly amount for as long again as the last budget, as the project has no end date. One-off top-ups are not carried over."
})
const recentLine = computed(() => {
  const r = props.alert.renewal?.recent
  if (!r) return ''
  const months = r.months === 1 ? 'the last settled month' : `the last ${r.months === 3 ? 'three' : r.months} settled months`
  return `For comparison, this project spent ${fmtUsd(r.average_usd, { whole: true })} a month on average in ${months}.`
})
const sourceLine = computed(() => [renewSource.value, recentLine.value, 'Budgets report, they block nothing.'].filter(Boolean).join(' '))

const more = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)
const formOpen = ref(false)
const amount = ref(props.alert.renewal?.monthly_usd ?? '')
const initialFrom = props.alert.renewal?.first_day ?? ''
const initialUntil = props.alert.renewal ? shiftUtcDay(props.alert.renewal.last_day, 1) : ''
const from = ref(initialFrom)
const until = ref(initialUntil)
// why(invariant): a date the manager did not change keeps the exact stored bound (the last budget's end, the project's end); only a changed date becomes UTC midnight, so an amount-only change never overlaps the budget it follows.
const formEffective = computed(() => {
  const r = props.alert.renewal
  const lower = r && from.value === initialFrom ? r.from : `${from.value}T00:00:00Z`
  const upper = r && until.value === initialUntil ? r.until : `${until.value}T00:00:00Z`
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
  if (!r) return
  // why(invariant): a budget's amount is a month's budget while it is in force, so Renew posts the monthly amount; the total in the label is that amount over the months renewed.
  await setBudget({ budget_usd: r.monthly_usd, effective: `[${r.from},${r.until})` })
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
    class="rounded-lg border border-rag-amber/40 bg-rag-amber/10 px-4 py-2.5"
    aria-labelledby="budget-end-h"
    data-testid="budget-end-alert"
  >
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
      <h3 id="budget-end-h" class="m-0 mr-auto text-sm font-bold text-carbon" data-testid="budget-end-title">
        <span aria-hidden="true">&#9888; </span>
        {{ past ? 'This budget ended on' : 'This budget ends on' }} {{ fmtUtcDay(alert.last_budget_day) }} (UTC) and nothing follows it.
      </h3>
      <UiButton v-if="alert.renewal" kind="primary" size="sm" :disabled="busy" data-testid="budget-end-renew" @click="renew">
        {{ renewLabel }}
      </UiButton>
      <button type="button" class="text-[13px] font-semibold text-brand-harmony underline" :aria-expanded="more" data-testid="budget-end-other" @click="more = !more">
        Other choices
      </button>
    </div>
    <p v-if="error" class="text-[12px] text-brand-heart mt-2" role="alert" data-testid="budget-end-error">{{ error }}</p>
    <template v-if="more">
    <p class="text-[12px] text-carbon-2 mt-1" data-testid="budget-end-body">
      {{ past ? 'Since' : 'From' }} {{ fmtUtcDay(firstUncovered) }}, usage on {{ projectName }} {{ past ? 'shows' : 'will show' }} as "no budget set" and its budget alerts stop.
      <template v-if="alert.project_last_day">The project itself runs to {{ fmtUtcDay(alert.project_last_day, { year: true }) }}.</template>
      <template v-else>The project has no end date.</template>
    </p>
    <div class="flex items-center gap-3 flex-wrap mt-2">
      <button
        v-if="alert.renewal"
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
    <div v-if="formOpen && alert.renewal" class="flex items-end gap-2 flex-wrap mt-3" data-testid="budget-end-form">
      <label class="text-[11px] text-carbon-3">
        Amount a month (USD)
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
      {{ sourceLine }}
    </p>
    </template>
  </section>
</template>
