<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import FetchErrorBanner from '../ui/FetchErrorBanner.vue'
import EstimatedBadge from '../m365/EstimatedBadge.vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { formatCredits } from '../m365/types'
import { monthShort } from '#shared/format/month-words'
import {
  AI_TOOL_LABEL,
  leftFigure,
  type AiToolClass,
  type LeftFigure,
  type MyAiBudgetBody,
} from '#shared/usage/me-ai-budget'
import { codexLowerBoundUsd } from '#shared/usage/openai-surface'
import { toolAmountText } from './view-state'

interface Quota {
  total_usd: string
  base_allowance_usd: string
  allocation_usd: string
  quota_is_guide?: boolean
}
interface BalanceService {
  serviceId: string
  limit: number | null
  consumed: number | null
  remaining: number | null
  allowed: boolean | null
}
type Balance =
  | { state: 'none' | 'not-found' }
  | { state: 'missing' | 'denied' | 'failed'; readAt: string }
  | {
      state: 'ok'
      readAt: string
      resetsOn: string
      limit: { value: number; consumed: number | null; remaining: number | null; serviceId: string } | null
      stopped: boolean
      services?: BalanceService[]
    }

const props = defineProps<{
  data: MyAiBudgetBody | null
  error: unknown
  failed: boolean
  loading: boolean
  m365On: boolean
  quota?: Quota | null
}>()
const emit = defineEmits<{ retry: [] }>()
const read = () => emit('retry')

const { data: balance } = useNuxtData<Balance>('m365:/api/v1/me/m365/balance')

const data = computed(() => props.data)
const m365On = computed(() => props.m365On)

const monthLabel = computed(() => {
  const m = data.value?.month
  if (!m) return ''
  return `${monthShort(Number(m.slice(5, 7)))} ${m.slice(0, 4)}`
})
const resetsOn = computed(() => {
  const m = data.value?.month
  if (!m) return null
  const y = Number(m.slice(0, 4))
  const mo = Number(m.slice(5, 7))
  return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10)
})

const LANE_COLOUR: Record<AiToolClass, string> = {
  codex: 'var(--lane-openai)',
  claude: 'var(--lane-claude)',
  'github-copilot': 'var(--lane-copilot)',
  'm365-copilot': 'var(--lane-m365)',
  other: 'var(--lane-claude-other)',
}

const spendOf = (tool: AiToolClass) => Number(data.value?.tools.find((t) => t.tool === tool)?.spend_usd ?? 0)

const claudeLeft = computed<LeftFigure | null>(() =>
  leftFigure(props.quota ? Number(props.quota.total_usd) : null, spendOf('claude')),
)
const copilotEntry = computed(() => data.value?.tools.find((t) => t.tool === 'github-copilot') ?? null)
const copilotLeft = computed<LeftFigure | null>(() =>
  leftFigure(copilotEntry.value?.included_usd != null ? Number(copilotEntry.value.included_usd) : null, spendOf('github-copilot')),
)

const m365Entry = computed(() => data.value?.tools.find((t) => t.tool === 'm365-copilot') ?? null)
const m365Unpriced = computed(() => m365Entry.value?.unpriced === true)
const codexUnpriced = computed(() => data.value?.tools.some((t) => t.tool === 'codex' && t.unpriced === true) ?? false)
const totalUnknown = computed(() => codexUnpriced.value && Number(data.value?.total_usd ?? 0) === 0)
const m365UnpricedText = computed(() => {
  const n = Number(m365Entry.value?.unpriced_credits ?? 0)
  return n > 0 ? formatCredits(n) : 'Some credits'
})
const m365Balance = computed(() => (balance.value && balance.value.state === 'ok' ? balance.value : null))
const m365Limited = computed(() => (m365Balance.value?.services ?? []).filter((s) => s.limit != null && s.limit > 0))
const showM365 = computed(() => m365On.value && (m365Entry.value != null || m365Limited.value.length > 0 || m365Balance.value?.limit != null))
const m365Note = computed(() => {
  const b = balance.value
  if (!b) return 'Reading your limit from Microsoft…'
  switch (b.state) {
    case 'ok': return m365Limited.value.length || b.limit ? '' : 'No monthly limit is set for you.'
    case 'denied': return "Your limit can't be shown: TokenScope is not allowed to read it."
    case 'missing': return 'Microsoft has no limit figure for you yet.'
    case 'failed': return 'Your limit could not be read from Microsoft just now.'
    case 'not-found': return 'Microsoft has not named your account yet, so your limit can not be read.'
    default: return 'Microsoft 365 Copilot is not connected, so there is no limit to show.'
  }
})
const pctOf = (consumed: number | null, limit: number) =>
  consumed == null || limit <= 0 ? null : Math.min(100, Math.round((consumed / limit) * 100))

interface CardView {
  tool: AiToolClass
  figure: string
  unpriced: boolean
  unknown: boolean
  left: LeftFigure | null
  quota: Quota | null
}
const cards = computed<CardView[]>(() =>
  (data.value?.tools ?? [])
    .filter((t) => t.tool !== 'm365-copilot')
    .map((t) => ({
      tool: t.tool,
      figure: toolAmountText({ usd: t.spend_usd, unpriced: t.unpriced }),
      unpriced: t.unpriced === true,
      unknown: t.unpriced === true && codexLowerBoundUsd(Number(t.spend_usd)) === 0,
      ...(t.tool === 'claude'
        ? { left: claudeLeft.value, quota: props.quota ?? null }
        : { left: t.tool === 'github-copilot' ? copilotLeft.value : null, quota: null }),
    })),
)

const hasAnyUsage = computed(() => (data.value?.tools.length ?? 0) > 0 || showM365.value)

</script>

<template>
  <section aria-labelledby="my-ai-heading" class="space-y-4" data-testid="my-ai">
    <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h2 id="my-ai-heading" class="text-[15px] font-bold text-carbon">Your AI</h2>
      <span class="text-[11px] font-bold uppercase tracking-wide text-carbon-3" data-testid="my-ai-this-month">This month</span>
      <span v-if="data" class="text-[22px] font-bold text-carbon leading-none" style="font-variant-numeric: tabular-nums" data-testid="my-ai-total">{{ totalUnknown ? 'Unknown' : fmtUsd(data.total_usd) }}</span>
      <span v-if="data && m365Unpriced" class="text-xs text-carbon-3" data-testid="my-ai-total-incomplete">excludes Microsoft credits that are not priced</span>
      <span v-if="data && codexUnpriced && !totalUnknown" class="text-xs text-carbon-3" data-testid="my-ai-total-codex-incomplete">excludes Codex usage that is not priced</span>
      <span v-if="data" class="text-xs text-carbon-3">{{ monthLabel }}, UTC days. What you used, not what is charged to a unit.</span>
    </div>

    <FetchErrorBanner v-if="failed" :error="error" label="your AI usage" @retry="read()" />
    <p v-else-if="loading" class="text-[12.5px] text-carbon-3" role="status" aria-busy="true" data-testid="my-ai-loading">Loading your AI usage…</p>

    <UiCard v-else-if="data && !hasAnyUsage" data-testid="my-ai-empty">
      <p class="text-[13px] text-carbon-2">No AI usage recorded for you in {{ monthLabel }} yet.</p>
    </UiCard>

    <template v-else-if="data">
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4" data-testid="my-ai-cards">
        <UiCard v-for="c in cards" :key="c.tool" :data-testid="`my-ai-card-${c.tool}`">
          <div class="flex items-center gap-2 text-[13px] font-semibold text-carbon">
            <span class="inline-block w-2.5 h-2.5 rounded-full" :style="{ background: LANE_COLOUR[c.tool] }" aria-hidden="true" />
            {{ AI_TOOL_LABEL[c.tool] }}
          </div>
          <div class="mt-2 font-bold text-carbon leading-none" :class="c.unknown ? 'text-[18px]' : 'text-[26px]'" style="font-variant-numeric: tabular-nums" :data-testid="`my-ai-spend-${c.tool}`">{{ c.figure }}</div>
          <div class="text-[11.5px] text-carbon-3 mt-1" :data-testid="`my-ai-used-${c.tool}`">{{ c.unknown ? 'used this month, amount unknown' : 'used this month' }}</div>
          <p v-if="c.unpriced" class="text-[11.5px] text-carbon-3 mt-1" :data-testid="`my-ai-unpriced-${c.tool}`">
            {{ c.unknown ? 'Too little of this usage is priced to show an amount: it is unknown, not $0.' : 'Some of this usage has no price yet, so the amount is a lower bound: the rest is unknown, not $0.' }}
          </p>
          <template v-if="c.left">
            <p class="mt-3 text-[13px] text-carbon" :data-testid="`my-ai-left-${c.tool}`">
              <template v-if="c.left.overUsd > 0">
                <span class="font-semibold" :class="c.quota?.quota_is_guide ? '' : 'text-rag-red'">{{ fmtUsd(c.left.overUsd) }} over</span> your {{ fmtUsd(c.left.limitUsd) }}
              </template>
              <template v-else>
                <span class="font-semibold">{{ fmtUsd(c.left.leftUsd) }} left</span> of your {{ fmtUsd(c.left.limitUsd) }}
              </template>
              <template v-if="c.quota">
                quota ({{ fmtUsd(c.quota.base_allowance_usd) }} allowance + {{ fmtUsd(c.quota.allocation_usd) }} your share of project budgets)
                <span v-if="c.quota.quota_is_guide" class="block text-[11.5px] text-carbon-3 mt-1" data-testid="my-ai-even-share">A guide, not a limit: a budget nobody has split counts as an even share between its members, and one with no share set for you counts as nothing.</span>
              </template>
              <template v-else>included allowance</template>
            </p>
            <div class="h-1.5 rounded bg-calm-2 mt-1.5" role="progressbar" :aria-valuenow="c.left.pct" aria-valuemin="0" aria-valuemax="100" :aria-label="`Share of your ${AI_TOOL_LABEL[c.tool]} limit used`">
              <div class="h-1.5 rounded" :style="{ width: `${c.left.pct}%`, background: LANE_COLOUR[c.tool] }" />
            </div>
            <p v-if="resetsOn" class="text-[11.5px] text-carbon-3 mt-1">Resets {{ fmtUtcDay(resetsOn) }} (UTC)</p>
          </template>
          <p v-else class="mt-3 text-[12px] text-carbon-3" :data-testid="`my-ai-nolimit-${c.tool}`">No limit to compare this against.</p>
        </UiCard>

        <UiCard v-if="showM365" data-testid="my-ai-card-m365-copilot">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 text-[13px] font-semibold text-carbon">
              <span class="inline-block w-2.5 h-2.5 rounded-full" :style="{ background: LANE_COLOUR['m365-copilot'] }" aria-hidden="true" />
              {{ AI_TOOL_LABEL['m365-copilot'] }}
            </div>
            <EstimatedBadge />
          </div>
          <div class="mt-2 flex items-baseline gap-2 flex-wrap">
            <span v-if="m365Unpriced && spendOf('m365-copilot') === 0" class="text-[18px] font-bold text-carbon leading-none" data-testid="my-ai-spend-m365-copilot">Not priced</span>
            <span v-else class="text-[26px] font-bold text-carbon leading-none" style="font-variant-numeric: tabular-nums" data-testid="my-ai-spend-m365-copilot">{{ fmtUsd(spendOf('m365-copilot')) }}</span>
            <span v-if="m365Entry?.credits" class="text-[11.5px] text-carbon-3">{{ formatCredits(Number(m365Entry.credits)) }}</span>
          </div>
          <div class="text-[11.5px] text-carbon-3 mt-1">used this month</div>
          <p v-if="m365Unpriced" class="text-[11.5px] text-carbon-3 mt-1" data-testid="my-ai-m365-unpriced">{{ m365UnpricedText }} not priced: no credit price is set for this month, so the dollars are incomplete.</p>
          <ul v-if="m365Limited.length" class="mt-3 space-y-2" data-testid="my-ai-m365-limits">
            <li v-for="s in m365Limited" :key="s.serviceId" class="text-[12.5px] text-carbon">
              <span class="font-semibold">{{ s.serviceId }}:</span>
              <template v-if="s.remaining != null"> {{ formatCredits(s.remaining) }} left of {{ formatCredits(s.limit ?? 0) }}</template>
              <template v-else> limit {{ formatCredits(s.limit ?? 0) }}</template>
              <span v-if="s.allowed === false" class="font-semibold text-rag-red"> Stopped until it resets.</span>
              <div v-if="pctOf(s.consumed, s.limit ?? 0) != null" class="h-1.5 rounded bg-calm-2 mt-1" role="progressbar" :aria-valuenow="pctOf(s.consumed, s.limit ?? 0) ?? 0" aria-valuemin="0" aria-valuemax="100" :aria-label="`Share of your ${s.serviceId} limit used`">
                <div class="h-1.5 rounded" :style="{ width: `${pctOf(s.consumed, s.limit ?? 0)}%`, background: LANE_COLOUR['m365-copilot'] }" />
              </div>
            </li>
          </ul>
          <p v-if="m365Note" class="mt-3 text-[12px] text-carbon-3" data-testid="my-ai-m365-note">{{ m365Note }}</p>
          <p v-else-if="m365Balance" class="text-[11.5px] text-carbon-3 mt-1">Resets {{ fmtUtcDay(m365Balance.resetsOn) }} (UTC). Microsoft sets and enforces the limit.</p>
        </UiCard>
      </div>

    </template>
  </section>
</template>
