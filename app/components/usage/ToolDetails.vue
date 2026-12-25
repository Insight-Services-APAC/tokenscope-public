<script setup lang="ts">
import { computed, ref } from 'vue'
import CodexDetail from './CodexDetail.vue'
import QuotaLine from './QuotaLine.vue'
import ToolBudget from './ToolBudget.vue'
import ToolOpened from './ToolOpened.vue'
import M365MyUsageCard from '../m365/MyUsageCard.vue'
import { useMyAiBudget } from '../../composables/useMyAiBudget'
import { TOOL_ROW_RULES } from '#shared/usage/provider-family'
import { AI_TOOL_LABEL, type AiToolClass } from '#shared/usage/me-ai-budget'
import { figuresIncomplete } from '#shared/usage/needs-you'
import type { TagTarget } from '../home/TagSessionDialog.vue'
import type { ConsumptionResp } from './types'

// why(perf): mounted when the drawer opens, so a tool's figures are read then and not with the page.
const props = defineProps<{ tool: AiToolClass; month: string; currentMonth: string | null }>()
const emit = defineEmits<{ retag: [target: TagTarget] }>()

const ai = useMyAiBudget(() => ({ month: props.month }))
const running = computed(() => props.month === props.currentMonth)
const needsUsage = computed(() => TOOL_ROW_RULES[props.tool].card === 'price-source' || (ai.on.value && running.value))
const { data: usage, error, refresh } = useLazyFetch<ConsumptionResp>('/api/v1/me/usage', {
  key: `me-usage-tool-budget:${props.month}`,
  server: false,
  query: computed(() => ({ month: props.month })),
  immediate: needsUsage.value,
  watch: false,
})
const window = computed(() => ({ month: props.month, from: null, to: null }))

const opened = ref<InstanceType<typeof ToolOpened> | null>(null)
const card = ref<InstanceType<typeof M365MyUsageCard> | null>(null)
defineExpose({ refresh: () => Promise.all([ai.on.value ? ai.read() : undefined, opened.value?.refresh(), card.value?.refresh()]) })
</script>

<template>
  <div class="space-y-4" data-testid="tool-details">
    <UiFetchErrorBanner v-if="error" :error="error" :label="`your ${AI_TOOL_LABEL[tool]} limits`" @retry="refresh" />
    <UiFetchErrorBanner v-if="ai.failed.value" :error="ai.error.value" label="your AI usage" @retry="ai.read()" />
    <QuotaLine v-if="ai.on.value && running && usage?.month" :quota="usage.month" :month="usage.headline.month" :unpriced="figuresIncomplete(usage.mix)" :late="!!usage.late_feeds?.length || !!usage.attribution_stall" />
    <ToolBudget v-if="ai.on.value && ai.data.value && running" :tool="tool" :ai="ai.data.value" />
    <ToolOpened ref="opened" :tool="tool" :label="AI_TOOL_LABEL[tool]" v-bind="window" />
    <CodexDetail v-if="TOOL_ROW_RULES[tool].card === 'price-source' && usage" :usage="usage" usage-lens />
    <M365MyUsageCard v-else-if="TOOL_ROW_RULES[tool].card === 'credits'" ref="card" v-bind="window" @retag="emit('retag', $event)" />
  </div>
</template>
