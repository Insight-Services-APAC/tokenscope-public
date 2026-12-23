<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { budgetLineBasisLabel, type BudgetSpendLine, type BudgetSpendLinesResponse } from '#shared/usage/budget-spend-lines'
import { OUTLOOK_NO_KIND_LABEL } from '#shared/schemas/project-outlook'
import { fmtTokens, fmtUtcDay } from '../../composables/useFormat'
import { codexUsdText } from '../ai-budget/view-state'
import { focusRow } from './focus-row'

const props = defineProps<{ base: string; person: string; name: string; windowQuery: Record<string, string | undefined> }>()

const query = computed(() => ({ ...props.windowQuery, person: props.person }))
// why(perf): this component mounts when the row is opened, so a person's sessions are read then and never with the page.
const { data, error, refresh } = useLazyFetch<BudgetSpendLinesResponse | null>(() => `${props.base}/spend-lines`, {
  key: computed(() => `person-lines:${props.base}:${Object.values(query.value).join(':')}`),
  query,
  server: false,
  default: () => null,
})
defineExpose({ refresh })

const NEWEST = 5
const all = ref(false)
const list = ref<HTMLElement | null>(null)
async function showAll() {
  all.value = true
  await nextTick()
  focusRow(list.value, NEWEST)
}
const lines = computed(() => data.value?.lines ?? [])
const shown = computed(() => (all.value ? lines.value : lines.value.slice(0, NEWEST)))

// why(invariant): every sum is taken from the exact amounts and rounded once, with the same toFixed(2) the server uses for the total; adding the cents each line shows would turn hundreds of small lines into dollars nobody spent, or into none.
const exactOf = (parts: Pick<BudgetSpendLine, 'exact_usd'>[]): number => parts.reduce((n, p) => n + Number(p.exact_usd), 0)
const firmText = (usd: number, costsSomething: boolean): string => (costsSomething && usd.toFixed(2) === '0.00' ? 'under $0.01' : codexUsdText(Number(usd.toFixed(2)), false))
const amountText = (parts: Pick<BudgetSpendLine, 'exact_usd' | 'unpriced'>[]): string => {
  const usd = exactOf(parts)
  return parts.some((p) => p.unpriced) ? codexUsdText(usd, true) : firmText(usd, usd > 0)
}
// why(invariant): one line shows the server's own cents: a Copilot day split by surface is cut there so its lines add up to the day, and explain_spend reads the same.
const lineText = (l: BudgetSpendLine): string => (l.under_cent ? 'under $0.01' : codexUsdText(Number(l.cost_usd), l.unpriced))
const totalText = computed(() => {
  const total = Number(data.value?.total_usd ?? 0)
  return data.value?.total_unpriced === true ? codexUsdText(total, true) : firmText(total, exactOf(lines.value) > 0)
})

const dayOf = (l: BudgetSpendLine): string => fmtUtcDay(l.last_at ?? l.day)
const workOf = (l: BudgetSpendLine): string =>
  l.activities.length > 1
    ? l.activities.map((a) => `${a.activity ?? OUTLOOK_NO_KIND_LABEL} ${amountText([a])}`).join(', ')
    : (l.activities[0]?.activity ?? OUTLOOK_NO_KIND_LABEL)
const howOf = (l: BudgetSpendLine): string => l.how || budgetLineBasisLabel(l.bases[0]?.basis ?? 'other', data.value?.viewer ?? 'self')
const resumed = (l: BudgetSpendLine): boolean => Number(l.lifetime_cost_usd) - Number(l.cost_usd) >= 0.005 || (l.lifetime_unpriced && !l.unpriced)
</script>

<template>
  <div class="pb-3 pl-4 text-[13px] text-carbon" data-testid="person-lines">
    <p v-if="error" data-testid="person-lines-error">
      Couldn't load this list. <button type="button" class="underline" @click="refresh()">Try again</button>
    </p>
    <p v-else-if="!data" class="text-carbon-3" role="status">Loading…</p>
    <p v-else-if="!lines.length" class="text-carbon-3">No sessions or provider-reported days here in this period.</p>
    <template v-else>
      <ul ref="list" class="list-none p-0 m-0" :aria-label="`${name}, newest first`">
        <li v-for="l in shown" :key="l.key" class="py-1 flex justify-between gap-3" :data-testid="`spend-line-${l.kind}`">
          <span class="min-w-0 break-words">
            {{ dayOf(l) }} · {{ l.tool_label }}<template v-if="l.surface_label"> ({{ l.surface_label }})</template> · {{ workOf(l) }}
            <span class="block text-[11px] text-carbon-3">{{ howOf(l) }}<template v-if="l.tokens > 0"> · {{ fmtTokens(l.tokens) }} tokens</template></span>
          </span>
          <span class="whitespace-nowrap text-right tabular-nums">
            {{ lineText(l) }}
            <span v-if="resumed(l)" class="block text-[11px] text-carbon-3" data-testid="spend-line-lifetime">{{ codexUsdText(Number(l.lifetime_cost_usd), l.lifetime_unpriced) }} here in all</span>
          </span>
        </li>
      </ul>
      <button v-if="!all && lines.length > NEWEST" type="button" class="w-full flex justify-between py-1 font-semibold text-brand-harmony hover:underline" data-testid="person-lines-earlier" @click="showAll">
        <span>{{ lines.length - NEWEST }} earlier</span><span class="tabular-nums">{{ amountText(lines.slice(NEWEST)) }}</span>
      </button>
      <p v-if="data.more" class="text-[11px] text-carbon-3" data-testid="person-lines-more">Only the newest {{ data.limit }} are listed: {{ amountText(lines) }} of {{ totalText }}.</p>
    </template>
  </div>
</template>
