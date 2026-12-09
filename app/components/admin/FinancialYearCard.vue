<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { monthLongName } from '#shared/reports/financial-year'
import { apiErrorDetail } from '../../composables/useApiError'

interface FinancialYearSetting {
  start_month: number
  install_default_month: number
  built_in_default_month: number
  source: 'install-default' | 'admin'
}

const props = defineProps<{ canEdit: boolean }>()
const emit = defineEmits<{ 'update:dirty': [dirty: boolean] }>()

const { data, error, refresh } = useLazyFetch<FinancialYearSetting | null>('/api/v1/admin/settings/financial-year', {
  server: false,
  default: () => null,
})

const draft = ref<number>(1)
watch(data, (v) => { if (v) draft.value = v.start_month }, { immediate: true })
const dirty = computed(() => !!data.value && draft.value !== data.value.start_month)
watch(dirty, (d) => emit('update:dirty', d), { immediate: true })

const MONTHS = Array.from({ length: 12 }, (_, i) => ({ value: i + 1, label: monthLongName(i + 1) }))

const saving = ref(false)
const saveError = ref<string | null>(null)
const saved = ref(false)
let savedTimer: ReturnType<typeof setTimeout> | null = null

async function save() {
  if (!dirty.value) return
  saving.value = true
  saveError.value = null
  try {
    await $fetch('/api/v1/admin/settings/financial-year', { method: 'PUT', body: { start_month: draft.value } })
    await refresh()
    await refreshNuxtData('server-clock')
    saved.value = true
    if (savedTimer) clearTimeout(savedTimer)
    savedTimer = setTimeout(() => (saved.value = false), 5000)
  } catch (e) {
    saveError.value = apiErrorDetail(e, 'Save failed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiCard v-if="data" class="mb-5" data-testid="admin-financial-year">
    <UiEyebrow>Financial year</UiEyebrow>
    <form class="mt-2" novalidate @submit.prevent="save">
      <div class="flex items-center flex-wrap gap-x-3 gap-y-2">
        <label for="fy-start-month" class="text-sm font-semibold text-carbon">Financial year starts in</label>
        <select
          id="fy-start-month"
          v-model.number="draft"
          :disabled="!props.canEdit"
          aria-describedby="fy-start-note"
          class="border border-calm-2 rounded-md px-3 py-2 text-sm text-carbon bg-white focus:border-brand-harmony disabled:bg-calm-1 disabled:text-carbon-3"
          data-testid="admin-financial-year-select"
        >
          <option v-for="m in MONTHS" :key="m.value" :value="m.value">{{ m.label }}</option>
        </select>
        <UiButton v-if="props.canEdit" kind="primary" size="sm" type="submit" :disabled="!dirty || saving" data-testid="admin-financial-year-save">
          {{ saving ? 'Saving…' : 'Save' }}
        </UiButton>
      </div>
      <p id="fy-start-note" class="text-xs text-carbon-2 mt-2" data-testid="admin-financial-year-note">
        Quarters and year to date follow this everywhere. Days stay UTC.
      </p>
      <p class="text-xs text-carbon-3 mt-1">
        <template v-if="data.source === 'admin'">Saved by an admin. It replaces the installation default of {{ monthLongName(data.install_default_month) }}.</template>
        <template v-else>This is the installation default, {{ monthLongName(data.install_default_month) }}. A saved month replaces it straight away.</template>
        <template v-if="!props.canEdit"> Only an Admin of all regions can change it.</template>
      </p>
      <p v-if="saveError" class="text-xs text-rag-red mt-2" role="alert">{{ saveError }}</p>
      <p v-if="saved" class="text-xs text-brand-harmony mt-2" role="status" data-testid="admin-financial-year-saved">Saved.</p>
    </form>
  </UiCard>
  <UiFetchErrorBanner v-else-if="error" :error="error" label="the financial year setting" @retry="refresh" />
</template>
