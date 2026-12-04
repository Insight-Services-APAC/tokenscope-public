<script setup lang="ts">
import { ref, watch } from 'vue'
import { AT_ONCE_DAILY_CAP, type MailPreferences, type SummaryChoice } from '#shared/alerts/mail'
import { apiErrorDetail } from '../../composables/useApiError'

const props = defineProps<{ prefs: MailPreferences }>()
const emit = defineEmits<{ saved: [] }>()

const summary = ref<SummaryChoice>(props.prefs.summary)
const atOnce = ref<string[]>([...props.prefs.atOnce])
watch(
  () => props.prefs,
  (p) => {
    summary.value = p.summary
    atOnce.value = [...p.atOnce]
  },
)
const saving = ref(false)
const error = ref<string | null>(null)
const saved = ref(false)

async function save() {
  saving.value = true
  error.value = null
  saved.value = false
  try {
    await $fetch('/api/v1/me/mail-preferences', { method: 'PUT', body: { summary: summary.value, atOnce: atOnce.value, offered: true } })
    saved.value = true
    emit('saved')
  } catch (e) {
    error.value = apiErrorDetail(e, 'Could not save your email choices.')
  } finally {
    saving.value = false
  }
}

const SUMMARY_LABELS: Record<SummaryChoice, string> = {
  off: 'No summary',
  daily: 'Every day, when something is new',
  weekly: 'Every week, when something is new',
}
</script>

<template>
  <div data-testid="mail-settings">
    <p class="text-sm text-carbon-2">
      Nothing is emailed unless you choose it here. Every email has a link that stops it.
    </p>
    <fieldset class="mt-4">
      <legend class="text-[13px] font-semibold text-carbon">Summary of what needs you</legend>
      <div class="mt-2 space-y-1.5">
        <label v-for="(label, key) in SUMMARY_LABELS" :key="key" class="flex items-center gap-2 text-sm text-carbon">
          <input v-model="summary" type="radio" name="mail-summary" :value="key" :data-testid="`mail-summary-${key}`">
          {{ label }}
        </label>
      </div>
    </fieldset>
    <fieldset class="mt-4">
      <legend class="text-[13px] font-semibold text-carbon">Email me at once when</legend>
      <div class="mt-2 space-y-1.5">
        <label v-for="c in prefs.choices" :key="c.key" class="flex items-center gap-2 text-sm text-carbon">
          <input v-model="atOnce" type="checkbox" :value="c.key" :data-testid="`mail-at-once-${c.key}`">
          {{ c.label }}
        </label>
      </div>
      <p class="mt-1 text-[12px] text-carbon-3">At most {{ AT_ONCE_DAILY_CAP }} a day; anything past that waits for your summary, or the next day.</p>
    </fieldset>
    <div class="mt-4 flex items-center gap-3">
      <UiButton size="sm" :disabled="saving" data-testid="mail-save" @click="save">Save</UiButton>
      <span v-if="saved" class="text-[13px] text-carbon-2" role="status" data-testid="mail-saved">Saved.</span>
      <span v-if="error" class="text-[13px] text-rag-red" role="alert">{{ error }}</span>
    </div>
  </div>
</template>
