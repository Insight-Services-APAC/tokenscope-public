<script setup lang="ts">
import { computed } from 'vue'
import ClaudeDetail from './ClaudeDetail.vue'
import CopilotDetail from './CopilotDetail.vue'
import ToolBreakdown from './ToolBreakdown.vue'
import type { ToolDetail } from '#shared/usage/by-tool'
import type { AiToolClass } from '#shared/usage/me-ai-budget'

const props = defineProps<{ tool: AiToolClass; label: string; noShares?: boolean; month?: string | null; from?: string | null; to?: string | null }>()

const query = computed(() => ({
  tool: props.tool,
  month: props.month ?? undefined,
  from: props.from ?? undefined,
  to: props.to ?? undefined,
}))
// why(perf): this component mounts when the person opens the row, so a tool's models and sessions are read then and not with the page.
const { data, error, refresh } = useLazyFetch<ToolDetail | null>('/api/v1/me/usage/tool', {
  key: computed(() => `me-usage-tool:${Object.values(query.value).join(':')}`),
  query,
  server: false,
  default: () => null,
})
defineExpose({ refresh })
</script>

<template>
  <UiFetchErrorBanner v-if="error" :error="error" :label="`your ${label} usage`" @retry="refresh" />
  <p v-else-if="!data" class="text-[13px] text-carbon-3" role="status" data-testid="tool-loading">Loading {{ label }}…</p>
  <div v-else class="space-y-4">
    <ToolBreakdown :detail="data" :label="label" />
    <ClaudeDetail v-if="data.claude" :claude="data.claude" :residency="data.context_residency ?? null" :no-shares="noShares" />
    <CopilotDetail v-if="data.copilot" :copilot="data.copilot" />
  </div>
</template>
