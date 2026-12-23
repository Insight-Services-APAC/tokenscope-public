<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'
import { outlookHeadline } from '#shared/projects/outlook-headline'
import { isSpendFloor } from '#shared/projects/spend-floor'
import { fmtUsd } from '../../composables/useFormat'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import { rowAmount } from '../usage/tool-amount'
import AssignedFreshnessNote from './AssignedFreshnessNote.vue'
import InfoDot from '../ui/InfoDot.vue'
import OutlookChart from './OutlookChart.vue'
import OutlookRequests from './OutlookRequests.vue'
import ProjectTools, { type M365Session } from './ProjectTools.vue'

const props = defineProps<{
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
  base: string
  canManage?: boolean
  m365Sessions?: M365Session[] | undefined
  periodWord?: string
  assignedFreshness?: AssignedFreshness | null
}>()
const emit = defineEmits<{ retry: []; changed: []; budget: [] }>()

const frame = computed(() => props.outlook?.frame)
const floor = computed(() => isSpendFloor(props.outlook))
const headline = computed(() => (props.outlook ? outlookHeadline(props.outlook) : null))
const noSpendWords = computed(() => {
  const when = frame.value?.since_label ?? ''
  if (props.outlook?.lower_bound) return `The usage ${when} has no price yet.`
  return `No spend ${when}${frame.value?.closed_month ? '' : ' yet'}.`
})
// why(invariant): the split is counted over the outlook's own days, so where those are not the page's month the headings name them.
const splitWhen = computed(() => (frame.value && !frame.value.closed_month && (frame.value.kind === 'project' || frame.value.range_note) ? `, ${frame.value.since_label}` : ''))
// why(invariant): the agents' run cost is one more line in both lists, so each adds up to the headline; with no agents or the source off there is no line.
const runLine = computed(() => {
  const p = props.outlook?.parts?.find((x) => x.part === 'run')
  return p && (Number(p.cost_usd) > 0 || p.lower_bound || p.under_cent) ? p : null
})
const kindMax = computed(() => Math.max(0, Number(runLine.value?.cost_usd ?? 0), ...(props.outlook?.by_kind ?? []).map((k) => Number(k.cost_usd))))
const widthOf = (v: string, max: number) => `${max > 0 ? Math.max(1, (Number(v) / max) * 100) : 0}%`

// why(invariant): the models are asked for over the outlook on screen, a closed month or the live frame, never the period just picked.
const toolQuery = computed(() => ({ month: frame.value?.closed_month }))

const requests = computed(() => (props.outlook?.requests?.items.length ? props.outlook.requests : null))
const requestLine = computed(() => {
  const r = requests.value
  if (!r) return ''
  const first = r.items[0]!
  if (r.items.length > 1) return `${r.items.length} people's requests for more budget are waiting: ${fmtUsd(r.total_usd)} a month in all.`
  return `${first.requester_display_name ?? first.requester_email.split('@')[0]} asks for ${fmtUsd(first.amount_usd)} a month more budget.`
})
const reviewing = ref(false)
const requestsBox = ref<HTMLElement | null>(null)
async function review() {
  reviewing.value = !reviewing.value
  if (!reviewing.value) return
  await nextTick()
  requestsBox.value?.focus()
}
defineExpose({ review: () => (reviewing.value ? undefined : review()) })
const canChangeBudget = computed(() => props.canManage && !frame.value?.closed_month && !props.outlook?.project.ended)
</script>

<template>
  <section aria-label="Budget and spend" class="space-y-4" data-testid="project-outlook">
    <p v-if="state === 'loading'" class="text-[13px] text-carbon-3" role="status" data-testid="outlook-loading">Working out the budget…</p>
    <div v-else-if="state === 'error' || !outlook || !headline" class="flex items-center gap-2" data-testid="outlook-error">
      <p class="text-[13px] text-brand-heart">Could not load the budget, the spend or any requests waiting.</p>
      <UiButton kind="secondary" size="sm" data-testid="outlook-retry" @click="emit('retry')">Retry</UiButton>
    </div>
    <template v-else>
      <div v-if="requests" class="rounded-lg border border-calm-2 bg-white px-4 py-2.5" data-testid="outlook-requests-card">
        <p class="flex items-center justify-between gap-3 flex-wrap text-sm text-carbon">
          <span data-testid="outlook-request-line">{{ requestLine }}</span>
          <UiButton kind="secondary" size="sm" :aria-expanded="reviewing" aria-controls="outlook-review" data-testid="outlook-review" @click="review">{{ reviewing ? 'Close' : 'Review' }}</UiButton>
        </p>
        <div v-if="reviewing" id="outlook-review" ref="requestsBox" tabindex="-1" class="mt-3 outline-none">
          <OutlookRequests :project-id="outlook.project.id" :ended="outlook.project.ended" :requests="requests" :today="outlook.frame.today" @changed="emit('changed')" />
        </div>
      </div>

      <div>
        <p class="text-[21px] leading-snug font-bold max-w-[900px]" :class="headline.over ? 'text-brand-heart' : 'text-carbon'" data-testid="outlook-sentence">
          {{ headline.text }}
          <InfoDot label="How this is counted">
            <template v-if="outlook.frame.closed_month">The whole month against that month's budget.</template>
            <template v-else-if="outlook.frame.kind === 'month'">The project has no end date, so this is the current month against its monthly budget.</template>
            <template v-else>From the first day of spend or the day the project was created, whichever is earlier, to its end date. The budget is the monthly budgets of those months, added up.</template>
            <template v-if="!outlook.frame.closed_month"> The pace is an estimate from the last 14 settled days.</template>
          </InfoDot>
        </p>
        <AssignedFreshnessNote v-if="assignedFreshness && assignedFreshness.state !== 'current'" class="mt-1" :freshness="assignedFreshness" what="total" />
        <p v-if="outlook.frame.range_note" class="text-[12px] text-carbon-2 mt-1" data-testid="outlook-range-note">{{ outlook.frame.range_note }}</p>
        <p v-if="outlook.dollars_incomplete && !outlook.incomplete_reasons" class="text-[13px] font-semibold text-rag-amber mt-1" data-testid="outlook-incomplete">{{ outlook.dollars_incomplete }}.</p>
        <ul v-if="outlook.incomplete_reasons" class="list-disc pl-5 text-[13px] font-semibold text-rag-amber mt-1" data-testid="outlook-incomplete">
          <li v-for="r in outlook.incomplete_reasons" :key="r">{{ r }}</li>
        </ul>
        <p v-if="headline.over && !outlook.frame.closed_month && !outlook.project.ended" class="text-[13px] text-carbon-2 mt-1" data-testid="outlook-over">
          Work carries on. Nothing is blocked.<template v-if="!canManage"> The manager can change the budget.</template>
        </p>
        <UiButton v-if="canChangeBudget && (headline.over || headline.noBudget)" kind="secondary" size="sm" class="mt-2" data-testid="outlook-change-budget" @click="emit('budget')">
          {{ headline.noBudget ? 'Set a budget' : 'Change the budget' }}
        </UiButton>
      </div>

      <UiCard data-testid="outlook-chart-card">
        <div class="max-w-[820px]">
          <OutlookChart :chart="outlook.chart" :used-usd="outlook.used_usd" :budget-usd="outlook.budget_usd" :lower-bound="floor" />
        </div>
      </UiCard>

      <p v-if="!outlook.by_kind.length && !outlook.by_tool.length && !runLine" class="text-[13px] text-carbon-2" data-testid="outlook-bought-empty">{{ noSpendWords }}</p>
      <div v-else class="grid gap-4 md:grid-cols-2">
        <UiCard>
          <h2 class="text-[15px] font-bold text-carbon mb-1">By tool{{ splitWhen }}</h2>
          <ProjectTools :tools="outlook.by_tool" :base="base" :window-query="toolQuery" :from="outlook.frame.from" :m365-sessions="m365Sessions" :period-word="periodWord" />
          <p v-if="runLine" class="flex justify-between gap-3 py-2 text-sm text-carbon border-t border-calm-2" data-testid="outlook-tool-agent-run">
            <span>{{ runLine.label }}</span><span class="font-bold tabular-nums">{{ rowAmount(runLine) }}</span>
          </p>
        </UiCard>
        <UiCard data-testid="outlook-bought">
          <h2 class="text-[15px] font-bold text-carbon mb-1">By kind of work{{ splitWhen }}</h2>
          <ul class="list-none p-0 m-0 divide-y divide-calm-2" data-testid="outlook-kinds">
            <li v-for="k in outlook.by_kind" :key="k.label" class="py-2" :data-testid="`outlook-kind-${k.activity ?? 'none'}`">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span>{{ k.label }}</span>
                <span class="font-bold tabular-nums">{{ rowAmount(k) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
                <div class="h-full rounded" :class="k.activity === null ? 'bg-carbon-3' : 'bg-brand-harmony'" :style="{ width: widthOf(k.cost_usd, kindMax) }" />
              </div>
            </li>
            <li v-if="runLine" class="py-2" data-testid="outlook-kind-agent-run">
              <div class="flex justify-between gap-3 text-sm text-carbon">
                <span>{{ runLine.label }}</span>
                <span class="font-bold tabular-nums">{{ rowAmount(runLine) }}</span>
              </div>
              <div class="h-[6px] rounded bg-calm-2 mt-1" aria-hidden="true">
                <div class="h-full rounded" :style="{ width: widthOf(runLine.cost_usd, kindMax), background: 'var(--brand-zeal)' }" />
              </div>
            </li>
          </ul>
          <template v-if="outlook.parts">
            <h3 class="text-[13px] font-bold text-carbon mt-3">In parts</h3>
            <ul class="list-none p-0 m-0 mt-1 space-y-1" data-testid="outlook-parts">
              <li v-for="p in outlook.parts" :key="p.part" class="flex justify-between gap-3 text-[13px] text-carbon" :data-testid="`outlook-part-${p.part}`">
                <span>{{ p.label }}</span>
                <span class="tabular-nums">{{ rowAmount(p) }}</span>
              </li>
            </ul>
          </template>
        </UiCard>
      </div>
    </template>
  </section>
</template>
