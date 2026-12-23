<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import CodexDetail from './CodexDetail.vue'
import QuotaLine from './QuotaLine.vue'
import ToolBudget from './ToolBudget.vue'
import ToolOpened from './ToolOpened.vue'
import M365MyUsageCard from '../m365/MyUsageCard.vue'
import EstimatedBadge from '../m365/EstimatedBadge.vue'
import { formatCredits } from '../m365/types'
import { toolAmount } from './tool-amount'
import { totalFloor } from './total-floor'
import { useM365 } from '../../composables/useM365'
import { toolRows, type ToolRow } from '#shared/usage/tool-rows'
import { TOOL_ROW_RULES } from '#shared/usage/provider-family'
import { figuresIncomplete } from '#shared/usage/needs-you'
import type { MyAiBudgetBody } from '#shared/usage/me-ai-budget'
import type { TagTarget } from '../home/TagSessionDialog.vue'
import { TOOL_LANE_COLOUR } from './tool-colours'
import type { ConsumptionResp } from './types'

const props = defineProps<{
  usage: ConsumptionResp
  ai: MyAiBudgetBody | null
  aiOn: boolean
  usageLens: boolean
  month?: string | null
  from?: string | null
  to?: string | null
}>()
const emit = defineEmits<{ retag: [target: TagTarget] }>()

// why(invariant): the Microsoft read follows the window the rows were loaded for, not the one just picked, so its credits never stand under another window's amount; it is asked for in the page's own words, so the early read is still taken.
const picked = () => ({ month: props.month ?? undefined, from: props.from ?? undefined, to: props.to ?? undefined })
const loaded = ref(picked())
watch(() => props.usage, () => {
  const now = picked()
  if (JSON.stringify(now) !== JSON.stringify(loaded.value)) loaded.value = now
})

const m365 = useM365<{ coverage: string; credits: number; usd: number | null; unpricedMonths: string[]; days: { credits: number | null }[] }>(
  '/api/v1/me/m365',
  loaded,
)
const m365Person = computed(() => (!m365.absent.value && m365.data.value?.coverage === 'per-person' ? m365.data.value : null))

const rows = computed(() => {
  const u = props.usage
  const codex = u.codex || u.codex_provider
  return toolRows(u.by_tool, {
    engagement: u.copilot_reported === true,
    rateCard: codex
      ? { unpriced: figuresIncomplete({ codex: u.codex, codex_provider: u.codex_provider }) }
      : null,
  })
})
const rateCardGaps = computed(() => rows.value.filter((r) => TOOL_ROW_RULES[r.tool].rowWithoutSpend === 'rate-card' && r.at_least_usd !== undefined))
const max = computed(() => Math.max(0.01, ...rows.value.map((r) => Number(r.usd))))

const open = ref<Set<string>>(new Set())
function toggle(tool: string) {
  const next = new Set(open.value)
  if (!next.delete(tool)) next.add(tool)
  open.value = next
}

const daysText = (r: ToolRow) =>
  `${r.active_days} ${r.active_days === 1 ? 'day' : 'days'}${r.at_least_usd !== undefined && !r.unpriced_credits ? ', some not priced' : ''}`
// why(invariant): the name is one sentence in reading order, each part apart, so nothing runs together when it is read out.
const toggleLabel = (r: ToolRow) =>
  [r.label, daysText(r), `${toolAmount(r)}${r.estimated ? ' estimated' : ''}`, open.value.has(r.tool) ? 'hide detail' : 'show detail'].join(', ')

// why(invariant): a ref inside v-for is always a list, even for the one row that has the card.
const cards = ref<InstanceType<typeof M365MyUsageCard>[]>([])
const opened = ref<InstanceType<typeof ToolOpened>[]>([])
// why(invariant): an opened tool is read for the window of the rows on screen, not the one just picked, so its models are always those of the amount above them.
const shown = computed(() => {
  const w = props.usage.hero_tiles?.window
  if (!w) return { month: props.month, from: props.from, to: props.to }
  return w.is_month ? { month: w.month, from: null, to: null } : { month: null, from: w.from, to: w.to }
})
defineExpose({ refresh: () => Promise.all([m365.refresh(), ...cards.value.map((c) => c.refresh()), ...opened.value.map((o) => o.refresh())]) })
</script>

<template>
  <UiCard data-testid="tool-table">
    <h2 class="text-[15px] font-bold text-carbon mb-2">By tool</h2>
    <p v-if="!usageLens" class="text-[12px] text-carbon-3 mb-1">These are usage amounts, not chargeback.</p>
    <QuotaLine v-if="aiOn && usage.month" :quota="usage.month" :month="usage.headline.month" :unpriced="figuresIncomplete(usage.mix)" />
    <p v-if="!rows.length" class="text-sm text-carbon-3" data-testid="tool-table-empty">No tool usage in this window.</p>
    <ul class="divide-y divide-calm-2">
      <li v-for="r in rows" :key="r.tool" :data-testid="`tool-row-${r.tool}`">
        <button
          type="button"
          class="w-full py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-left"
          :aria-expanded="open.has(r.tool)"
          :aria-controls="open.has(r.tool) ? `tool-detail-${r.tool}` : undefined"
          :aria-label="toggleLabel(r)"
          :data-testid="`tool-toggle-${r.tool}`"
          @click="toggle(r.tool)"
        >
          <span class="sm:w-[220px] flex-1 sm:flex-none text-sm font-semibold text-carbon">
            <span aria-hidden="true">{{ open.has(r.tool) ? '▾' : '▸' }}</span> {{ r.label }}
          </span>
          <span class="order-last w-full sm:order-none sm:w-[80px] text-[11px] text-carbon-3" data-testid="tool-days">
            {{ daysText(r) }}
          </span>
          <span class="hidden sm:block flex-1 h-[10px] rounded bg-calm-2/50 overflow-hidden" aria-hidden="true">
            <span class="block h-full rounded" :style="{ width: `${(Number(r.usd) / max) * 100}%`, background: TOOL_LANE_COLOUR[r.tool] }" />
          </span>
          <span class="ml-auto text-sm font-bold text-carbon" style="font-variant-numeric: tabular-nums" data-testid="tool-amount">
            {{ toolAmount(r) }}
          </span>
          <EstimatedBadge v-if="r.estimated" />
        </button>
        <div v-if="open.has(r.tool)" :id="`tool-detail-${r.tool}`" class="pb-4 space-y-4">
          <ToolBudget v-if="aiOn && ai" :tool="r.tool" :ai="ai" />
          <ToolOpened ref="opened" :tool="r.tool" :label="r.label" :no-shares="totalFloor(usage).floor" v-bind="shown" />
          <CodexDetail v-if="TOOL_ROW_RULES[r.tool].card === 'price-source'" :usage="usage" :usage-lens="usageLens" />
          <M365MyUsageCard
            v-else-if="TOOL_ROW_RULES[r.tool].card === 'credits'"
            ref="cards"
            v-bind="loaded"
            @retag="emit('retag', $event)"
          />
        </div>
      </li>
    </ul>
    <p v-for="r in rateCardGaps" :key="r.tool" class="text-[12px] text-carbon-3 mt-2" :data-testid="`${r.tool}-unpriced-note`">
      Some {{ r.label }} usage has no price yet, so it isn't in these amounts.
    </p>
    <p v-if="m365Person && m365Person.usd === null" class="text-[12px] text-carbon-3 mt-2" data-testid="m365-unpriced-note">
      No credit price is set for {{ m365Person.unpricedMonths.join(', ') }} yet; an admin sets it. The {{ formatCredits(m365Person.credits) }} aren't in the dollar total.
    </p>
    <M365MyUsageCard v-if="!rows.some((r) => r.credits !== undefined)" class="mt-3" v-bind="loaded" @retag="emit('retag', $event)" />
  </UiCard>
</template>
