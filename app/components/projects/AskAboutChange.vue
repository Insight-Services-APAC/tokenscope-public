<script setup lang="ts">
import { ref } from 'vue'
import { mutationErrorDetail } from '../../composables/useApiError'

const props = defineProps<{
  code: string
  teammateId: string
  name: string
  window: { month?: string | undefined; from?: string | undefined; to?: string | undefined }
}>()

const state = ref<'idle' | 'busy' | 'sent' | 'already'>('idle')
const error = ref<string | null>(null)

async function ask() {
  state.value = 'busy'
  error.value = null
  try {
    const r = await $fetch<{ created: boolean }>(`/api/v1/me/projects/${encodeURIComponent(props.code)}/team/ask`, {
      method: 'POST',
      body: { teammate_id: props.teammateId, ...props.window },
    })
    state.value = r.created ? 'sent' : 'already'
  } catch (err) {
    state.value = 'idle'
    error.value = mutationErrorDetail(err, 'Could not send the question.', 'We could not tell whether the question was sent. Check again before sending it a second time.')
  }
}
</script>

<template>
  <span class="inline-flex flex-col items-end gap-1" data-testid="ask-about-change">
    <span v-if="state === 'sent'" class="text-[12px] text-carbon-2" role="status" data-testid="ask-sent">{{ name }} has the question in their inbox.</span>
    <span v-else-if="state === 'already'" class="text-[12px] text-carbon-2" role="status" data-testid="ask-already">{{ name }} was already asked today.</span>
    <UiButton v-else kind="secondary" size="sm" :disabled="state === 'busy'" data-testid="ask-button" @click="ask">
      Ask them about it
    </UiButton>
    <span v-if="error" class="text-[12px] text-brand-heart" role="alert" data-testid="ask-error">{{ error }}</span>
  </span>
</template>
