<script setup lang="ts">
import { computed } from 'vue'
import { outlookHeadline } from '#shared/projects/outlook-headline'
import { isSpendFloor } from '#shared/projects/spend-floor'
import { monthLongWords } from '#shared/format/month-words'
import type { AssignedFreshness } from '#shared/usage/assigned-freshness'
import { settlingDescriptor, settlingPill } from '#shared/reports/settling-words'
import { coverageDescriptor, coverageHasGap } from '#shared/reports/coverage-words'
import { vendorLabel, type ProviderState, type ReportCoverageMeta } from '#shared/reports/types'
import KitCard from '../../kit/KitCard.vue'
import KitBudgetBar from '../../kit/KitBudgetBar.vue'
import AssignedFreshnessNote from '../AssignedFreshnessNote.vue'
import InfoDot from '../../ui/InfoDot.vue'
import type { ProjectOutlookResponse } from '#shared/schemas/project-outlook'

const props = defineProps<{
  outlook: ProjectOutlookResponse | null
  state: 'loading' | 'error' | 'ready'
  canChange?: boolean
  canManage?: boolean
  assignedFreshness?: AssignedFreshness | null
  providerStates?: readonly ProviderState[]
  coverage?: ReportCoverageMeta | null
}>()
const emit = defineEmits<{ retry: []; budget: [] }>()

const o = computed(() => (props.state === 'ready' ? props.outlook : null))
const floor = computed(() => isSpendFloor(o.value))
const headline = computed(() => (o.value ? outlookHeadline(o.value) : null))
const settling = computed(() => (props.providerStates ?? []).map((p) => `${vendorLabel(p.vendor)}: ${settlingPill(p.state).toLowerCase()}, ${settlingDescriptor(p.state, p.settlesAt)}.`))
const gap = computed(() => (coverageHasGap(props.coverage) ? coverageDescriptor(props.coverage) : ''))
const title = computed(() => {
  const f = o.value?.frame
  if (!f) return 'Budget'
  if (f.kind === 'project' && !f.closed_month) return `Budget, ${f.since_label}`
  return `Budget, ${monthLongWords((f.closed_month ?? f.from).slice(0, 7))}`
})
// why(invariant): a number that needs words to be read right (a floor, an ended project) is said as a sentence; otherwise the bar says it.
const sentence = computed(() => (o.value && headline.value && (floor.value || o.value.dollars_incomplete || o.value.project.ended) ? headline.value.text : null))
</script>

<template>
  <KitCard :title="title" data-testid="project-outlook">
    <template #actions>
      <InfoDot v-if="o || settling.length" label="How this is counted">
        <template v-if="o?.frame.closed_month">The whole month against that month's budget.</template>
        <template v-else-if="o?.frame.kind === 'month'">The project has no end date, so this is the current month against its monthly budget.</template>
        <template v-else-if="o">From the first day of spend or the day the project was created, whichever is earlier, to its end date. The budget is the monthly budgets of those months, added up.</template>
        <template v-if="o && !o.frame.closed_month"> The month end is an estimate from the last 14 settled days.</template>
        <span v-for="line in settling" :key="line" class="mt-1 block" data-testid="budget-settling">{{ line }}</span>
        <span v-if="coverage?.applicable && !gap" class="mt-1 block" data-testid="budget-coverage">{{ coverageDescriptor(coverage) }}</span>
      </InfoDot>
    </template>
    <p v-if="state === 'loading'" class="text-[13px] text-carbon-3" role="status" data-testid="outlook-loading">Working out the budget…</p>
    <div v-else-if="!o || !headline" class="flex items-center gap-2" data-testid="outlook-error">
      <p class="text-[13px] text-brand-heart">Could not load the budget, the spend or any requests waiting.</p>
      <UiButton kind="secondary" size="sm" data-testid="outlook-retry" @click="emit('retry')">Retry</UiButton>
    </div>
    <template v-else>
      <p v-if="sentence" class="mb-2 text-[14px] font-semibold" :class="headline.over ? 'text-rag-red' : 'text-carbon'" data-testid="outlook-sentence">{{ sentence }}</p>
      <KitBudgetBar
        :used="Number(o.used_usd)"
        :budget="o.budget_usd === null ? null : Number(o.budget_usd)"
        :forecast="o.forecast_end_usd === null ? null : Number(o.forecast_end_usd)"
        :at-least="floor || !!o.dollars_incomplete"
      />
      <AssignedFreshnessNote v-if="assignedFreshness && assignedFreshness.state !== 'current'" class="mt-1" :freshness="assignedFreshness" what="total" />
      <p v-if="gap" class="mt-1 text-[12px] text-carbon-2" data-testid="budget-coverage-gap">{{ gap }}</p>
      <p v-if="o.frame.range_note" class="mt-1 text-[12px] text-carbon-2" data-testid="outlook-range-note">{{ o.frame.range_note }}</p>
      <p v-if="o.dollars_incomplete && !o.incomplete_reasons" class="mt-1 text-[13px] font-semibold text-rag-amber" data-testid="outlook-incomplete">{{ o.dollars_incomplete }}.</p>
      <ul v-if="o.incomplete_reasons" class="mt-1 list-disc pl-5 text-[13px] font-semibold text-rag-amber" data-testid="outlook-incomplete">
        <li v-for="r in o.incomplete_reasons" :key="r">{{ r }}</li>
      </ul>
      <p v-if="headline.over && !o.frame.closed_month && !o.project.ended" class="mt-1 text-[13px] text-carbon-2" data-testid="outlook-over">
        Work carries on. Nothing is blocked.<template v-if="!canManage"> The manager can change the budget.</template>
      </p>
      <UiButton v-if="canChange && !o.frame.closed_month && !o.project.ended && headline.noBudget" kind="secondary" size="sm" class="mt-2 self-start" data-testid="outlook-change-budget" @click="emit('budget')">Set a budget</UiButton>
    </template>
  </KitCard>
</template>
