<script setup lang="ts">
import Advice from './Advice.vue'
import { useAdvice } from './use-advice'

// why(perf): advice, trials, campaigns and last month come from the read the page's card already made.
defineProps<{ firstName: string }>()
const { data, error, refresh } = useAdvice()
</script>

<template>
  <div>
    <UiFetchErrorBanner v-if="error" :error="error" label="your advice" @retry="refresh" />
    <Advice v-else-if="data" :usage="data" :first-name="firstName" @changed="refresh" />
    <p v-else class="text-carbon-3" role="status">Loading…</p>
  </div>
</template>
