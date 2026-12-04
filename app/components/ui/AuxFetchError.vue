<script setup lang="ts">
import { computed } from 'vue'
import { apiErrorDetail } from '../../composables/useApiError'

const props = defineProps<{
  error: unknown
  label: string
  testid?: string
}>()

const emit = defineEmits<{ retry: [] }>()

const detail = computed(() => (props.error ? apiErrorDetail(props.error, '') : ''))
</script>

<template>
  <p
    v-if="error"
    role="alert"
    class="mt-1 max-w-[20rem] text-[11px] font-semibold text-brand-hunger leading-snug break-words"
    :data-testid="testid ?? 'aux-fetch-error'"
  >
    Couldn't load {{ label }}<span v-if="detail" class="font-normal"> ({{ detail }})</span>.
    <button
      type="button"
      class="underline hover:no-underline"
      :data-testid="`${testid ?? 'aux-fetch-error'}-retry`"
      @click="emit('retry')"
    >Retry</button>
  </p>
</template>
