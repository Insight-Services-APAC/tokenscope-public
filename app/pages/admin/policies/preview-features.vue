<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useAdminAccess } from '../../../composables/useAdminAccess'
import { apiErrorDetail } from '../../../composables/useApiError'
import { PREVIEW_FEATURE_COPY as LABELS, aiBudgetSwitchEffect, type PlacementCounts } from '#shared/preview-feature-copy'
import type { PreviewFeature } from '#shared/preview-features'

definePageMeta({ layout: 'admin', middleware: ['preview-offered', 'admin'] })

const { isPlatform } = useAdminAccess()

interface SwitchesResp {
  switches: { key: PreviewFeature; on: boolean }[]
  placements?: PlacementCounts
  updated_at: string | null
}

const { data, error: fetchError, refresh } = useLazyFetch<SwitchesResp | null>(
  '/api/v1/admin/settings/preview-features',
  { server: false, default: () => null, immediate: isPlatform.value },
)

watch(fetchError, (e) => {
  const status = (e as { statusCode?: number } | null)?.statusCode
  if (status === 404) showError({ statusCode: 404, statusMessage: 'Page not found' })
})

const state = ref<Record<string, boolean>>({})
watch(
  data,
  (v) => {
    if (!v) return
    state.value = Object.fromEntries(v.switches.map((s) => [s.key, s.on]))
  },
  { immediate: true },
)

const aiBudgetEffect = computed(() => {
  const v = data.value
  const stored = v?.switches.find((s) => s.key === 'ai-budget')
  if (!v?.placements || !stored) return null
  return aiBudgetSwitchEffect(stored.on, v.placements)
})

const saving = ref(false)
const saveError = ref<string | null>(null)
const saved = ref(false)
async function save() {
  saving.value = true
  saveError.value = null
  try {
    await $fetch('/api/v1/admin/settings/preview-features', { method: 'PUT', body: { ...state.value } })
    saved.value = true
    setTimeout(() => (saved.value = false), 3000)
    await refresh()
  } catch (e: unknown) {
    saveError.value = apiErrorDetail(e, 'Save failed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="max-w-[1600px] mx-auto px-10 py-8 pb-20" data-testid="admin-policy-preview-features" data-admin-page="/admin/policies/preview-features">
    <UiPageHead
      eyebrow="Settings"
      title="Preview features"
      sub="Work that is built but stays hidden from everyone until you turn it on here."
    />
    <p v-if="!isPlatform" class="text-sm text-carbon-2">Only an Admin can view or change preview features.</p>
    <template v-else>
      <UiFetchErrorBanner v-if="fetchError" :error="fetchError" label="the preview features" @retry="refresh" />
      <AdminPageSkeleton v-else-if="data == null" :rows="2" :toolbar="false" class="max-w-2xl" />
      <UiCard v-else accent="zeal" class="max-w-2xl" data-testid="admin-preview-features">
        <fieldset>
          <legend class="sr-only">Preview features</legend>
          <label
            v-for="s in data.switches"
            :key="s.key"
            class="flex items-start gap-3 py-2"
            :data-testid="`admin-preview-feature-${s.key}`"
          >
            <input v-model="state[s.key]" type="checkbox" class="mt-1" :data-testid="`admin-preview-feature-${s.key}-toggle`">
            <span>
              <span class="text-sm font-semibold text-carbon">{{ LABELS[s.key].name }}</span>
              <span class="block text-[12px] text-carbon-3">{{ LABELS[s.key].what }}</span>
              <span
                v-if="LABELS[s.key].before"
                class="block text-[12px] text-carbon-2 mt-1"
                :data-testid="`admin-preview-feature-${s.key}-before`"
              >{{ LABELS[s.key].before }}</span>
              <span
                v-if="s.key === 'ai-budget' && aiBudgetEffect"
                class="block text-[12px] text-carbon-2 mt-1"
                data-testid="admin-preview-feature-ai-budget-effect"
              >{{ aiBudgetEffect }}</span>
            </span>
          </label>
        </fieldset>
        <p class="text-[12px] text-carbon-3 mt-3">
          Turning a feature off hides it again everywhere and closes its open inbox items. Nothing it stored is deleted,
          so turning it back on brings back what it stored.
        </p>
        <p v-if="saveError" class="text-xs text-rag-red mt-2" role="alert">{{ saveError }}</p>
        <p v-if="saved" class="text-xs text-brand-harmony mt-2" data-testid="admin-preview-features-saved">Saved.</p>
        <div class="flex justify-end mt-3">
          <UiButton kind="primary" size="sm" :disabled="saving" data-testid="admin-preview-features-save" @click="save">
            {{ saving ? 'Saving…' : 'Save' }}
          </UiButton>
        </div>
      </UiCard>
    </template>
  </div>
</template>
