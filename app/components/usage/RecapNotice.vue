<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { recapForm } from '#shared/usage/month-review'
import RecapCard, { type MonthRecapShown } from '../home/RecapCard.vue'
import RecapLine from '../home/RecapLine.vue'
import { apiErrorDetail } from '../../composables/useApiError'

defineProps<{ firstName: string }>()

type MonthRecap = MonthRecapShown | { show: false; month: string; reason: string }
const { data: recap, refresh: refreshRecap, error: recapError } = useFetch<MonthRecap>('/api/v1/me/recap', {
  key: 'me-recap',
  default: () => ({ show: false as const, month: '', reason: 'loading' }),
  lazy: true,
})
const shown = computed(() => (recap.value?.show === true ? recap.value : null))
// why(invariant): the server decides the form (full on the first visit of the month, else one line); recapForm keeps it for the whole visit.
const firstView = ref<boolean | null>(null)
const expanded = ref(false)
let seenSent = false
watch(
  shown,
  (r) => {
    if (!r) return
    if (firstView.value === null) firstView.value = r.first_view
    if (!import.meta.server && r.first_view && !seenSent) {
      seenSent = true
      $fetch('/api/v1/me/recap/seen', { method: 'POST', body: { month: r.month } }).catch(() => {
        // why(invariant): a lost "seen" only means the next visit shows the review in full once more.
        seenSent = false
      })
    }
  },
  { immediate: true },
)
const full = computed(() => expanded.value || recapForm(firstView.value, shown.value?.first_view) === 'full')
const busy = ref(false)
const failure = ref<string | null>(null)
async function dismiss() {
  const month = shown.value?.month
  if (busy.value || !month) return
  busy.value = true
  failure.value = null
  try {
    await $fetch('/api/v1/me/recap/dismiss', { method: 'POST', body: { month } })
    await refreshRecap()
  } catch (e: unknown) {
    failure.value = apiErrorDetail(e, 'Could not dismiss the recap')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="shown || recapError">
    <UiFetchErrorBanner :error="recapError" label="last month's recap" @retry="refreshRecap" />
    <template v-if="shown">
      <RecapCard v-if="full" :recap="shown" :first-name="firstName" :busy="busy" :error="failure" @dismiss="dismiss" />
      <RecapLine v-else :recap="shown" :busy="busy" :error="failure" @expand="expanded = true" @dismiss="dismiss" />
    </template>
  </div>
</template>
