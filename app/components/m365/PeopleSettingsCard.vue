<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import PreviewBadge from './PreviewBadge.vue'
import { useM365 } from '../../composables/useM365'
import { apiErrorDetail } from '../../composables/useApiError'
import type { M365TenantBody } from './types'

interface Settings {
  fetchDial: number
  askDial: number
  ingestCap: 1000 | 5000 | null
}

const URL: string = '/api/v1/m365/people-settings'
const { data, absent, ready, failed, refresh } = useM365<{ settings: Settings; defaults: Settings }>(URL)
const tenantRead = useM365<M365TenantBody>('/api/v1/m365/tenant')
const tenantConnected = computed(() => tenantRead.ready.value && tenantRead.data.value?.tenant != null)

const fetchDial = ref<number | null>(null)
const askDial = ref<number | null>(null)
const step = ref<'1000' | '5000' | 'all'>('1000')
const busy = ref(false)
const message = ref<{ kind: 'ok' | 'error'; text: string } | null>(null)

watch(
  () => data.value?.settings,
  (s) => {
    if (!s) return
    fetchDial.value = s.fetchDial
    askDial.value = s.askDial
    step.value = s.ingestCap === null ? 'all' : (String(s.ingestCap) as '1000' | '5000')
  },
  { immediate: true },
)

const STEPS = [
  { value: '1000', label: '1,000 people a day' },
  { value: '5000', label: '5,000 people a day' },
  { value: 'all', label: 'Everyone' },
] as const

async function save() {
  busy.value = true
  message.value = null
  try {
    await $fetch<unknown>(URL, {
      method: 'POST',
      body: {
        fetchDial: Number(fetchDial.value),
        askDial: Number(askDial.value),
        ingestCap: step.value === 'all' ? null : Number(step.value),
      },
    })
    message.value = { kind: 'ok', text: 'Saved. The next per-person pull uses these settings.' }
    await refresh()
  } catch (e) {
    message.value = { kind: 'error', text: apiErrorDetail(e, 'The settings were not saved.') }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiCard v-if="!absent && tenantConnected && (ready || failed)" accent="zeal" class="mb-6" data-testid="m365-people-settings-card">
    <div class="flex items-center gap-2 mb-1">
      <h3 class="text-base font-bold text-carbon">Microsoft 365 Copilot per person</h3>
      <PreviewBadge />
    </div>
    <p class="text-xs text-carbon-3 mb-4">
      How much of Microsoft's per-person detail TokenScope reads each day. The next pull uses what you set here; nothing already stored changes.
    </p>
    <p v-if="failed" class="text-sm text-rag-red" role="alert">The settings could not be read. Reload the page to try again.</p>
    <form v-else class="space-y-4" data-testid="m365-people-settings-form" @submit.prevent="save">
      <fieldset>
        <legend class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">New people each day</legend>
        <p class="text-xs text-carbon-3 mb-2">
          People Microsoft names who are not in TokenScope yet are added largest first, up to this many a reported day. Move up one step at a time, after Admin, Diagnostics and Workers show the last step ran well. A lower step adds fewer people; it removes nobody.
        </p>
        <div class="flex flex-wrap gap-4">
          <label v-for="s in STEPS" :key="s.value" class="flex items-center gap-1.5 text-sm">
            <input v-model="step" type="radio" name="m365-ingest-step" :value="s.value" :data-testid="`m365-ingest-${s.value}`">
            {{ s.label }}
          </label>
        </div>
      </fieldset>
      <div class="flex flex-wrap items-end gap-4">
        <label class="text-xs text-carbon-3">Read sessions for a person's day from (credits)
          <input v-model.number="fetchDial" type="number" min="1" max="1000000" step="any" required class="block rounded-md border border-calm px-2 py-1 text-sm w-36" data-testid="m365-fetch-dial">
        </label>
        <label class="text-xs text-carbon-3">Ask to tag a session from (credits)
          <input v-model.number="askDial" type="number" min="1" max="1000000" step="any" required class="block rounded-md border border-calm px-2 py-1 text-sm w-36" data-testid="m365-ask-dial">
        </label>
        <UiButton kind="primary" size="sm" type="submit" :disabled="busy" data-testid="m365-people-settings-save">Save</UiButton>
      </div>
      <p class="text-xs text-carbon-3">
        Days under the first figure stay one "rest of the day" row to tag. Sessions under the second join that row. Defaults: {{ data?.defaults.fetchDial.toLocaleString('en-US') }} and {{ data?.defaults.askDial.toLocaleString('en-US') }} credits.
      </p>
      <p v-if="message" :class="message.kind === 'ok' ? 'text-brand-harmony' : 'text-rag-red'" class="text-xs" role="status">{{ message.text }}</p>
    </form>
  </UiCard>
</template>
