<script setup lang="ts">
import { ref, watch } from 'vue'
import UiCard from '../ui/Card.vue'
import UiEyebrow from '../ui/Eyebrow.vue'
import UiButton from '../ui/Button.vue'
import { useReportingLineStamp } from '../../composables/useReportingLineStamp'
import { apiErrorDetail } from '../../composables/useApiError'
import {
  JOB_FUNCTION_FIELDS,
  JOB_FUNCTION_FIELD_LABELS,
  isJobFunctionField,
  type JobFunctionField,
} from '#shared/reports/reporting-line'

const props = defineProps<{ field: string }>()
const emit = defineEmits<{ saved: [] }>()

const choice = ref<JobFunctionField>(isJobFunctionField(props.field) ? props.field : 'job_title')
watch(
  () => props.field,
  (f) => {
    if (isJobFunctionField(f)) choice.value = f
  },
)

const stamp = useReportingLineStamp()
const saving = ref(false)
const saved = ref(false)
const error = ref<string | null>(null)

async function save() {
  saving.value = true
  error.value = null
  saved.value = false
  try {
    const res = await $fetch<{ builtAt?: string | null }>('/api/v1/admin/reporting-lines/setting', {
      method: 'PUT',
      body: { jobFunctionField: choice.value },
    })
    stamp.value = res?.builtAt ?? String(Date.now())
    saved.value = true
    emit('saved')
  } catch (e: unknown) {
    error.value = apiErrorDetail(e, 'Save failed')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiCard accent="harmony" data-testid="settings-job-function-field">
    <UiEyebrow>Directory</UiEyebrow>
    <h2 class="text-lg font-bold text-carbon mt-1 mb-1">Job function</h2>
    <p class="text-xs text-carbon-3 mb-4 leading-relaxed">
      The directory field that names a person’s job function in the report that groups spend by reporting line.
      Saving regroups the reports; one already open can take up to a minute to show it. Spend of people whose field is empty falls under “No job function”.
    </p>
    <div class="flex flex-wrap items-end gap-2">
      <div>
        <label for="job-function-field-select" class="block text-[12px] font-semibold text-carbon mb-1">
          Directory field used as the job function
        </label>
        <select
          id="job-function-field-select"
          v-model="choice"
          class="px-3 py-2 text-sm border border-calm-2 rounded-md bg-white"
          data-testid="job-function-field-select"
          :disabled="saving"
          @change="saved = false"
        >
          <option v-for="f in JOB_FUNCTION_FIELDS" :key="f" :value="f">{{ JOB_FUNCTION_FIELD_LABELS[f] }}</option>
        </select>
      </div>
      <UiButton kind="primary" size="sm" :disabled="saving" data-testid="job-function-field-save" @click="save">
        {{ saving ? 'Saving…' : 'Save' }}
      </UiButton>
      <span v-if="saved" class="text-xs text-brand-harmony" role="status" data-testid="job-function-field-saved">
        Saved. Reports now group by this field.
      </span>
      <span v-if="error" class="text-xs text-rag-red" role="alert" data-testid="job-function-field-error">{{ error }}</span>
    </div>
  </UiCard>
</template>
