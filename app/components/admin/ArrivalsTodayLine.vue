<script setup lang="ts">
import { computed } from 'vue'
import { arrivalsTodayLine, type ArrivalsToday } from '#shared/diagnostics/arrivals-today'

const props = defineProps<{
  enabled: boolean
}>()

const { data, error, refresh } = useLazyFetch<ArrivalsToday | null>('/api/v1/admin/diagnostics/arrivals-today', {
  server: false,
  default: () => null,
  immediate: props.enabled,
})

const line = computed(() => (data.value ? arrivalsTodayLine(data.value) : null))
</script>

<template>
  <UiCard v-if="enabled" accent="vision" class="lg:col-span-2" data-testid="admin-diag-arrivals-today">
    <div class="flex items-center justify-between mb-2">
      <UiEyebrow>Rows arrived today</UiEyebrow>
    </div>
    <div v-if="error">
      <UiFetchErrorBanner :error="error" label="today's arrivals" @retry="refresh" />
    </div>
    <div v-else-if="data == null" data-testid="admin-diag-arrivals-today-skeleton">
      <AdminPageSkeleton :rows="1" :toolbar="false" />
    </div>
    <template v-else>
      <p class="text-sm text-carbon" :data-state="data.status" data-testid="admin-diag-arrivals-today-line">
        {{ line }}
      </p>
      <p class="mt-1 text-xs text-carbon-3">
        Counted from about 00:00 UTC to when this page asked. The two counts run a few seconds apart, so
        a small difference either way is expected. A larger one can mean rows lost between the source and
        storage; the usage reader's stall alert does not see a loss smaller than a tenth of the rows. This
        line does not say whether the missing rows were token usage.
      </p>
    </template>
  </UiCard>
</template>
