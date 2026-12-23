<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { BASE_ALLOWANCE_SOFT_NOTE, baseAllowanceProblem, type BaseAllowanceReading } from '#shared/usage/base-allowance'
import { fmtUsd, fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'

const props = defineProps<{ reading: BaseAllowanceReading; canEdit: boolean }>()
const emit = defineEmits<{ saved: [reading: BaseAllowanceReading]; 'update:dirty': [dirty: boolean] }>()

const draft = ref<string>(props.reading.value_usd.toFixed(2))
watch(() => props.reading.value_usd, (v) => { draft.value = v.toFixed(2) })

const parsed = computed(() => {
  const bare = draft.value.replace(/[$,\s]/g, '')
  return /\d/.test(bare) ? Number(bare) : null
})
const problem = computed(() => baseAllowanceProblem(parsed.value))
const dirty = computed(() => parsed.value !== props.reading.value_usd)
watch(dirty, (d) => emit('update:dirty', d), { immediate: true })

const saving = ref(false)
const saveError = ref<string | null>(null)
const { timeZone } = useViewerZone()
const savedWords = computed(() => (props.reading.saved_at ? fmtInstant(props.reading.saved_at, timeZone.value) : null))
const defaultWhere = computed(() =>
  props.reading.from_setting ? "the installation's setting" : 'the built-in figure',
)

function errorText(e: unknown): string {
  const detail = (e as { data?: { data?: { detail?: string } } })?.data?.data?.detail
  return detail ?? 'The allowance was not saved. Try again.'
}

async function run(method: 'PUT' | 'DELETE') {
  saving.value = true
  saveError.value = null
  try {
    const res = await $fetch<{ base_allowance: BaseAllowanceReading }>('/api/v1/admin/base-allowance', {
      method,
      ...(method === 'PUT' ? { body: { value_usd: parsed.value } } : {}),
    })
    draft.value = res.base_allowance.value_usd.toFixed(2)
    emit('saved', res.base_allowance)
  } catch (e) {
    saveError.value = errorText(e)
  } finally {
    saving.value = false
  }
}

function save() {
  if (problem.value || !dirty.value) return
  void run('PUT')
}
</script>

<template>
  <UiCard class="mb-5" data-testid="base-allowance-readout">
    <UiEyebrow>Base allowance</UiEyebrow>
    <form v-if="canEdit" class="mt-2" data-testid="base-allowance-form" novalidate @submit.prevent="save">
      <div class="flex items-center flex-wrap gap-x-3 gap-y-2">
        <label for="base-allowance-input" class="sr-only">Base allowance in US dollars</label>
        <span class="relative inline-flex items-center">
          <span class="absolute left-3 text-carbon-2" aria-hidden="true">$</span>
          <input
            id="base-allowance-input"
            v-model="draft"
            type="text"
            inputmode="decimal"
            class="w-36 min-h-[40px] pl-6 pr-3 rounded-md border border-calm-2 text-base font-bold text-carbon tabular-nums"
            :aria-invalid="problem ? 'true' : 'false'"
            :aria-describedby="problem ? 'base-allowance-problem base-allowance-setting' : 'base-allowance-setting'"
            data-testid="base-allowance-input"
          >
        </span>
        <span class="text-sm text-carbon-2">per person each month, for usage on no project</span>
      </div>
      <p v-if="problem" id="base-allowance-problem" class="text-xs text-rag-red mt-1" role="alert" data-testid="base-allowance-problem">{{ problem }}</p>
      <div class="flex items-center flex-wrap gap-3 mt-3">
        <UiButton kind="primary" size="sm" type="submit" :disabled="saving || !dirty || !!problem" data-testid="base-allowance-save">Save</UiButton>
        <button
          v-if="reading.saved_at"
          type="button"
          class="text-sm font-bold text-brand-harmony underline-offset-2 hover:underline disabled:opacity-60"
          :disabled="saving"
          data-testid="base-allowance-reset"
          @click="run('DELETE')"
        >Back to the default ({{ fmtUsd(reading.default_usd) }})</button>
      </div>
      <p v-if="saveError" class="text-xs text-rag-red mt-2" role="alert" data-testid="base-allowance-error">{{ saveError }}</p>
    </form>
    <div v-else class="flex items-baseline flex-wrap gap-x-3 gap-y-1 mt-2">
      <span class="text-2xl font-bold text-carbon" style="font-variant-numeric: tabular-nums" data-testid="base-allowance-value">{{ fmtUsd(reading.value_usd) }}</span>
      <span class="text-sm text-carbon-2">per person each month, for usage on no project</span>
    </div>
    <p id="base-allowance-setting" class="text-xs text-carbon-2 mt-2" data-testid="base-allowance-setting">
      <template v-if="savedWords">Saved by an admin on {{ savedWords }}. It replaces the default of {{ fmtUsd(reading.default_usd) }} from {{ defaultWhere }}.</template>
      <template v-else>This is the default, from {{ defaultWhere }}<template v-if="reading.from_setting"> (<code class="text-[11px] bg-calm/40 px-1 rounded">{{ reading.setting }}</code>)</template>. A saved value replaces it straight away, with no restart; a report already open shows it once refreshed.</template>
      <template v-if="!canEdit"> Only an Admin of all regions can change it.</template>
      {{ BASE_ALLOWANCE_SOFT_NOTE }}
    </p>
    <p v-if="(canEdit ? parsed : reading.value_usd) === 0" class="text-xs text-rag-amber mt-1" data-testid="base-allowance-zero">At $0 there is no allowance, so nobody is asked to place their usage.</p>
    <p v-else class="text-xs text-carbon-3 mt-1">It counts every AI tool together. People get one inbox item when more than this still needs a project and there is something they can do about it.</p>
  </UiCard>
</template>
