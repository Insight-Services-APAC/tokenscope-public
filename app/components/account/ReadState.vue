<script setup lang="ts">
import { computed } from 'vue'
import UiButton from '../ui/Button.vue'
import { apiErrorDetail } from '../../composables/useApiError'

const props = defineProps<{
  loading: boolean
  error: unknown
  label: string
  failSub?: string
  testid: string
}>()

const emit = defineEmits<{ retry: [] }>()

const detail = computed(() => (props.error ? apiErrorDetail(props.error, '') : ''))
</script>

<template>
  <div
    v-if="error"
    role="alert"
    class="mt-3 rounded-md border border-brand-hunger/40 bg-brand-hunger-sheer px-4 py-3 flex items-center justify-between gap-4"
    :data-testid="`${testid}-error`"
  >
    <div class="min-w-0">
      <p class="text-sm font-semibold text-brand-heart">We couldn't load {{ label }}.</p>
      <p class="text-[12px] text-carbon-2 mt-0.5">
        {{ failSub ?? 'Nothing is shown rather than a guess.' }}
        <span v-if="detail" class="text-carbon-3">({{ detail }})</span>
      </p>
    </div>
    <UiButton kind="secondary" size="sm" :data-testid="`${testid}-retry`" @click="emit('retry')">Retry</UiButton>
  </div>
  <div
    v-else-if="loading"
    class="mt-3 animate-pulse space-y-2"
    role="status"
    aria-busy="true"
    :aria-label="`Loading ${label}`"
    :data-testid="`${testid}-loading`"
  >
    <div class="h-4 rounded bg-calm-2 w-2/3" />
    <div class="h-4 rounded bg-calm-2 w-1/2" />
  </div>
  <slot v-else />
</template>
