<script setup lang="ts">
import SetBudgetsEditor from '../../components/ai-budget/SetBudgetsEditor.vue'

const { data: caps } = await useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  default: () => null,
})
if (caps.value?.features?.includes('ai-budget') !== true) {
  throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true })
}
useHead({ title: 'Set budgets' })
</script>

<template>
  <div class="max-w-4xl mx-auto px-4 py-8">
    <SetBudgetsEditor />
  </div>
</template>
