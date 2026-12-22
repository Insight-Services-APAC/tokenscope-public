<script setup lang="ts">
import { computed, ref } from 'vue'
import type { OutlookRequests } from '#shared/schemas/project-outlook'
import type { BudgetRequestRow } from '#shared/schemas/project-budget'
import { monthYearWords } from '#shared/format/month-words'
import { apiErrorDetail, isConfirmedRejection } from '../../composables/useApiError'
import { warningFromError } from '../../utils/warning-from-error'

const props = defineProps<{ projectId: string; ended: boolean; requests: OutlookRequests; today?: string | null }>()
// why(invariant): an approved request is added from the UTC month it is approved in, which is the server's today, so the approver sees where it starts.
const fromWords = computed(() => (props.today ? monthYearWords(props.today) : null))
const emit = defineEmits<{ changed: [] }>()

const declining = ref<string | null>(null)
const note = ref<Record<string, string>>({})
const busy = ref<string | null>(null)
const error = ref<Record<string, string>>({})
const warning = ref<Record<string, string>>({})

const who = (r: BudgetRequestRow) => r.requester_display_name ?? r.requester_email.split('@')[0]
const usd = (v: string) => `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`

async function decide(r: BudgetRequestRow, kind: 'approve' | 'reject') {
  busy.value = r.id
  error.value[r.id] = ''
  try {
    const text = (note.value[r.id] ?? '').trim()
    await $fetch(`/api/v1/projects/${props.projectId}/budget-requests/${r.id}/${kind}`, {
      method: 'POST',
      body: kind === 'approve' ? { acknowledged_warning: warning.value[r.id] || undefined } : { note: text },
    })
    declining.value = null
    emit('changed')
  } catch (err) {
    const changed = warningFromError(err)
    if (changed) {
      warning.value[r.id] = changed
      error.value[r.id] = 'Read the warning, then approve again to go ahead.'
    } else if (isConfirmedRejection(err)) {
      error.value[r.id] = apiErrorDetail(err, 'Could not record the decision.')
    } else {
      error.value[r.id] = 'We could not tell whether your decision was recorded. This card is being reloaded: check it before trying again.'
      emit('changed')
    }
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <section aria-labelledby="outlook-requests-h" data-testid="outlook-requests">
    <h3 id="outlook-requests-h" class="text-[13px] font-bold uppercase tracking-wide text-carbon-2 mb-2">Requests waiting for you</h3>
    <ul class="space-y-3 list-none p-0 m-0">
      <li v-for="r in requests.items" :key="r.id" class="pb-3 border-b border-calm-2 last:border-b-0" :data-testid="`outlook-request-${r.id}`">
        <div class="flex items-start justify-between gap-3">
          <div class="text-sm text-carbon">
            <strong>{{ who(r) }}</strong>
            <p class="text-[12px] text-carbon-2 mt-0.5 whitespace-pre-line">{{ r.reason }}</p>
          </div>
          <span class="text-sm font-semibold tabular-nums text-carbon whitespace-nowrap">+{{ usd(r.amount_usd) }} a month</span>
        </div>
        <p v-if="fromWords && !ended" class="text-[11px] text-carbon-3 mt-1" :data-testid="`outlook-request-from-${r.id}`">
          Approved now, it is added from {{ fromWords }}; earlier months keep the budget they had.
        </p>
        <UiWarning v-if="warning[r.id]" class="mt-2" :data-testid="`outlook-request-warning-${r.id}`">{{ warning[r.id] }}</UiWarning>
        <div v-if="declining === r.id" class="mt-2">
          <label class="block text-[11px] text-carbon-3">
            Why are you declining? (required)
            <input v-model="note[r.id]" class="block w-full mt-0.5 px-2 py-1.5 text-sm border border-calm-2 rounded-md" :data-testid="`outlook-decline-note-${r.id}`">
          </label>
        </div>
        <div class="mt-2 flex items-center gap-2 flex-wrap">
          <template v-if="declining !== r.id">
            <UiButton
              kind="primary"
              size="sm"
              :disabled="busy === r.id || ended"
              :title="ended ? 'This project has ended, so its budget can no longer change. Decline the request instead.' : undefined"
              :data-testid="`outlook-approve-${r.id}`"
              @click="decide(r, 'approve')"
            >
              Approve
            </UiButton>
            <UiButton kind="secondary" size="sm" :disabled="busy === r.id" :data-testid="`outlook-decline-${r.id}`" @click="declining = r.id">Decline</UiButton>
          </template>
          <template v-else>
            <UiButton
              kind="secondary"
              size="sm"
              :disabled="busy === r.id || !(note[r.id] ?? '').trim()"
              :data-testid="`outlook-decline-send-${r.id}`"
              @click="decide(r, 'reject')"
            >
              Decline with this note
            </UiButton>
            <UiButton kind="ghost" size="sm" @click="declining = null">Cancel</UiButton>
          </template>
        </div>
        <p v-if="error[r.id]" class="text-[12px] text-brand-heart mt-1" role="alert">{{ error[r.id] }}</p>
      </li>
    </ul>
    <p v-if="requests.leaves_line && !ended" class="text-[12.5px] text-carbon-2 mt-3" data-testid="outlook-leaves">{{ requests.leaves_line }}</p>
  </section>
</template>
