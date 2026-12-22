<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import OutlookChart from './OutlookChart.vue'
import OutlookRequests from './OutlookRequests.vue'

const props = defineProps<{
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
}>()
const emit = defineEmits<{ retry: []; changed: [] }>()

const usd = (v: string) => `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`
// why(invariant): in a total that leaves out usage with no price, a part at $0.00 is that usage, so it reads Unknown and never as a free one.
const partUsd = (v: string) => (props.outlook?.lower_bound && Number(v) === 0 ? 'Unknown' : usd(v))
const noSpendWords = computed(() => {
  if (props.outlook?.lower_bound) return `The usage ${frameWord.value} has no price yet.`
  return `No spend ${frameWord.value}${props.outlook?.frame.closed_month ? '' : ' yet'}.`
})
const frameWord = computed(() => props.outlook?.frame.since_label ?? '')
// why(invariant): the agents' run cost is one more line in the list, scaled with the kinds of work, so the lines add up to the headline; with no agents or the source off there is no parts block and no line.
const runLine = computed(() => {
  const p = props.outlook?.parts?.find((x) => x.part === 'run')
  return p && Number(p.cost_usd) > 0 ? p : null
})
const kindMax = computed(() => Math.max(0, Number(runLine.value?.cost_usd ?? 0), ...(props.outlook?.by_kind ?? []).map((k) => Number(k.cost_usd))))
const toolMax = computed(() => Math.max(0, ...(props.outlook?.by_tool ?? []).map((t) => Number(t.total_usd))))
const showRequests = computed(() => !!props.outlook?.requests && props.outlook.requests.items.length > 0)
const widthOf = (v: string, max: number) => `${max > 0 ? Math.max(2, Math.round((Number(v) / max) * 100)) : 0}%`
</script>

<template>
  <section aria-label="Budget against time" data-testid="project-outlook">
    <p v-if="state === 'loading'" class="text-[13px] text-carbon-3" data-testid="outlook-loading">Working out the outlook for this project…</p>
    <div v-else-if="state === 'error' || !outlook" class="flex items-center gap-2" data-testid="outlook-error">
      <p class="text-[13px] text-brand-heart">Could not load the budget outlook, so the budget, the pace and any requests waiting are not shown here.</p>
      <UiButton kind="secondary" size="sm" data-testid="outlook-retry" @click="emit('retry')">Retry</UiButton>
    </div>
    <template v-else>
      <p class="text-[19px] leading-snug font-semibold text-carbon max-w-[900px] mb-1" data-testid="outlook-sentence">{{ outlook.sentence }}</p>
      <p class="text-[12px] text-carbon-3 mb-4" data-testid="outlook-basis">
        Counted {{ frameWord }}
        <template v-if="outlook.frame.closed_month">: the whole month against that month's budget. A closed month has no forecast.</template>
        <template v-else-if="outlook.frame.kind === 'month'">: the project has no end date, so this is the current month against its monthly budget.</template>
        <template v-else>: from the first day of spend or the day the project was created, whichever is earlier, to its end date. The budget is the monthly budgets in force over those months, added up.</template>
        <span v-if="outlook.frame.range_note" data-testid="outlook-range-note"> {{ outlook.frame.range_note }}</span>
        <span v-if="outlook.dollars_incomplete &&!outlook.incomplete_reasons" class="font-semibold text-rag-amber" data-testid="outlook-incomplete"> {{ outlook.dollars_incomplete }}.</span>
        <template v-if="!outlook.frame.closed_month"> Forecasts are estimates from the last 14 settled days.</template>
      </p>
      <ul v-if="outlook.incomplete_reasons" class="list-disc pl-5 text-[13px] font-semibold text-rag-amber mb-3" data-testid="outlook-incomplete">
        <li v-for="r in outlook.incomplete_reasons" :key="r">{{ r }}</li>
      </ul>
      <div class="grid gap-4 lg:grid-cols-3">
        <UiCard class="lg:col-span-1" data-testid="outlook-chart-card">
          <UiEyebrow>Budget against time</UiEyebrow>
          <div class="mt-2">
            <OutlookChart :chart="outlook.chart" :used-usd="outlook.used_usd" :budget-usd="outlook.budget_usd" :lower-bound="outlook.lower_bound === true" />
          </div>
        </UiCard>

        <UiCard data-testid="outlook-bought">
          <UiEyebrow>What the money bought</UiEyebrow>
          <p v-if="outlook.by_kind.length === 0 && !runLine" class="text-[13px] text-carbon-2 mt-2" data-testid="outlook-bought-empty">{{ noSpendWords }}</p>
          <ul v-else class="list-none p-0 mt-2 space-y-2" data-testid="outlook-kinds">
            <li v-for="k in outlook.by_kind" :key="k.label" :data-testid="`outlook-kind-${k.activity ?? 'none'}`">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span :class="k.activity === null ? 'italic text-carbon-2' : ''">{{ k.label }}</span>
                <span class="tabular-nums">{{ partUsd(k.cost_usd) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
                <div class="h-full rounded bg-brand-harmony" :style="{ width: widthOf(k.cost_usd, kindMax) }" />
              </div>
            </li>
            <li v-if="runLine" data-testid="outlook-kind-agent-run">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span>{{ runLine.label }}</span>
                <span class="tabular-nums">{{ usd(runLine.cost_usd) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
                <div class="h-full rounded" :style="{ width: widthOf(runLine.cost_usd, kindMax), background: 'var(--brand-zeal)' }" />
              </div>
            </li>
          </ul>

          <template v-if="outlook.parts">
            <UiEyebrow class="mt-5 block">In parts</UiEyebrow>
            <ul class="list-none p-0 mt-2 space-y-1" data-testid="outlook-parts">
              <li v-for="p in outlook.parts" :key="p.part" class="flex justify-between gap-3 text-sm text-carbon" :data-testid="`outlook-part-${p.part}`">
                <span>{{ p.label }}</span>
                <span class="tabular-nums">{{ partUsd(p.cost_usd) }}</span>
              </li>
            </ul>
          </template>

          <UiEyebrow class="mt-5 block">By tool, and how it got here</UiEyebrow>
          <p v-if="outlook.by_tool.length === 0" class="text-[13px] text-carbon-2 mt-2">{{ noSpendWords }}</p>
          <ul v-else class="list-none p-0 mt-2 space-y-2" data-testid="outlook-tools">
            <li v-for="t in outlook.by_tool" :key="t.tool" :data-testid="`outlook-tool-${t.tool}`">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span>{{ t.label }}</span>
                <span class="tabular-nums">{{ partUsd(t.total_usd) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
                <div class="h-full rounded bg-brand-harmony" :style="{ width: widthOf(t.total_usd, toolMax) }" />
              </div>
              <p class="text-[12px] text-carbon-2 mt-0.5">
                <span v-for="(b, i) in t.bases" :key="b.basis">{{ i > 0 ? ' · ' : '' }}{{ b.label }} {{ partUsd(b.cost_usd) }}</span>
              </p>
            </li>
          </ul>
        </UiCard>

        <UiCard v-if="showRequests && outlook.requests" data-testid="outlook-requests-card">
          <OutlookRequests :project-id="outlook.project.id" :ended="outlook.project.ended" :requests="outlook.requests" :today="outlook.frame.today" @changed="emit('changed')" />
        </UiCard>
        <UiCard v-else-if="outlook.viewer.can_decide" data-testid="outlook-requests-none">
          <UiEyebrow>Requests waiting for you</UiEyebrow>
          <p class="text-[13px] text-carbon-2 mt-2">No requests are waiting.</p>
        </UiCard>
      </div>
    </template>
  </section>
</template>
