<script setup lang="ts">
import { computed } from 'vue'
import { copilotMayBeMissing } from '#shared/usage/needs-you'
import { OVER_ALLOWANCE_NOTHING_TO_DO, noneRecordedYet, noPriceYet, overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import MeLensDisclosure from '../me/LensDisclosure.vue'
import { fmtUsd } from '../../composables/useFormat'
import { toolAmount } from '../usage/tool-amount'
import { lateFeedsSentence } from '#shared/usage/late-feeds'
import { budgetPace, budgetPaceKind, budgetPaceLabel } from '../../composables/useRagState'
import { monthLongWords } from '#shared/format/month-words'
import { homeTotal } from './home-total'
import type { HomeBucket, HomeUsage } from './types'

const props = defineProps<{ usage: HomeUsage; needs: string | null; toolsUnsure: boolean }>()
const lateLine = computed(() => lateFeedsSentence(props.usage.late_feeds))
const total = computed(() => homeTotal(props.usage, props.toolsUnsure))

const month = computed(() => monthLongWords(props.usage.headline?.month || props.usage.month_to_date))
const unallocated = computed(() => Number(props.usage.unallocated?.total_cost_usd ?? 0))
const nothing = computed(() => props.usage.has_ever_emitted === false && total.value.usd === 0 && !total.value.unpriced)
const nothingPriced = computed(() => total.value.unpriced && total.value.text === null)
// why(invariant): with figures late, stalled or stopped, a zero is what has arrived, not what was used.
const nothingRecorded = computed(() => !total.value.unpriced && total.value.text === null)
const cap = computed(() => Number(props.usage.unallocated?.soft_cap_usd ?? 0))

// why(invariant): with some of it unpriced the amount is a floor, and a bar would show how much of the allowance is left, which nobody knows.
const showBar = computed(() => cap.value > 0 && !!props.usage.allowance_ask && props.usage.unallocated.at_least_usd === undefined)

const hasShare = (b: HomeBucket) => Number(b.allocation_total_usd) > 0 || (b.budget_share !== undefined && ['set', 'sole', 'even'].includes(b.budget_share))
function shareText(b: HomeBucket): string {
  if (b.assigned_only) return 'assigned'
  if (b.budget_share === 'even') return `even share ${fmtUsd(b.allocation_total_usd)}`
  if (b.budget_share === 'sole') return `budget ${fmtUsd(b.allocation_total_usd)}`
  if (hasShare(b)) return `your part ${fmtUsd(b.allocation_total_usd)}`
  return b.budget_share === 'unset' ? 'no share set for you' : 'no budget set'
}

const rows = computed(() => {
  const rr = props.usage.headline?.run_rate
  return (props.usage.buckets ?? [])
    .map((b) => {
      const alloc = Number(b.allocation_total_usd)
      const floor = b.at_least_usd !== undefined
      const used = Number(b.at_least_usd ?? b.cost_usd)
      const pct = alloc > 0 ? used / alloc : 0
      const pace = budgetPace(used, alloc, rr?.days_elapsed ?? 0, rr?.days_in_month ?? 0)
      // why(invariant): an even share is a guide, so it carries no verdict; with some usage unpriced the pace isn't known, while a floor over the budget is over it.
      const verdict = b.budget_share !== 'even' && (pace === 'over' || (pace === 'pace-over' && !floor)) ? pace : null
      return { ...b, pct, verdict }
    })
    .sort((a, b) => Number(a.ended) - Number(b.ended) || b.pct - a.pct || Number(b.cost_usd) - Number(a.cost_usd))
})
const hasEvenShare = computed(() => rows.value.some((r) => r.budget_share === 'even'))
</script>

<template>
  <UiCard accent="harmony" data-testid="hero-summary">
    <div class="text-[22px] sm:text-[26px] font-bold text-carbon leading-snug" data-testid="hero-line">
      <h2 class="inline">
        <template v-if="nothingRecorded">{{ noneRecordedYet(`in ${month}`) }}</template>
        <template v-else-if="nothing">No usage yet this month.</template>
        <template v-else-if="nothingPriced">{{ noPriceYet(`in ${month}`) }}</template>
        <template v-else>
          You've used
          <span
            style="font-variant-numeric: tabular-nums"
            data-testid="month-band-total"
            data-mtd-scalar="usage"
          >{{ total.text }}</span> so far in {{ month }}.
        </template>
      </h2>
      <!-- why(invariant): the region is there before its words, so a screen reader announces them when the last source has answered. -->
      <span role="status" data-testid="needs-you">{{ needs ? ` ${needs}` : '' }}</span>
    </div>
    <p v-if="total.unpriced && !nothingPriced" class="text-[12px] text-carbon-3 mt-1" data-testid="incomplete-note">
      Some usage has no price yet, so it isn't in this amount.
    </p>
    <p v-if="lateLine" class="text-[12px] text-carbon-3 mt-1" data-testid="late-feeds">{{ lateLine }}</p>

    <UiBadge
      v-if="copilotMayBeMissing(usage)"
      kind="outline"
      class="mt-2"
      title="TokenScope cannot confirm it sees every GitHub organisation, so some of your Copilot usage may be missing. An admin can fix this."
      data-testid="me-copilot-coverage"
    >Copilot usage may be incomplete</UiBadge>

    <p v-if="!rows.length" class="mt-4 text-sm text-carbon-2">
      No project assignments yet. Ask your admin to assign you to a project; it'll show here.
    </p>
    <ul v-else class="mt-4 divide-y divide-calm-2 border-t border-calm-2" data-testid="project-bucket-list">
      <li
        v-for="b in rows"
        :key="b.project_code"
        class="py-3 flex flex-wrap items-center gap-x-4 gap-y-1"
        :class="b.ended ? 'opacity-70' : ''"
        :data-testid="`usage-bucket-${b.project_code}`"
      >
        <div class="w-full sm:w-[260px] min-w-0">
          <NuxtLink
            v-if="!b.assigned_only"
            :to="`/projects/${b.project_code}`"
            class="text-sm font-bold text-carbon hover:text-brand-harmony hover:underline"
          >{{ b.display_name }}</NuxtLink>
          <span v-else class="text-sm font-bold text-carbon">{{ b.display_name }}</span>
          <span v-if="b.ended" class="ml-2 px-1.5 py-0.5 rounded text-[10px] font-bold bg-calm-2 text-carbon-2" data-testid="ended-badge">Ended</span>
          <span v-if="b.source === 'contributed' && !b.assigned_only" class="ml-2 text-[11px] text-carbon-3" data-testid="contributed-badge">contributed, not assigned</span>
          <div class="text-[11px] text-carbon-3" :data-testid="b.assigned_only ? `bucket-assigned-${b.project_code}` : undefined">{{ shareText(b) }}</div>
        </div>
        <div class="flex-1 min-w-[80px] flex items-center gap-2">
          <UiPbar v-if="hasShare(b) && b.at_least_usd === undefined" :pct="b.pct" :guide="b.budget_share === 'even'" class="flex-1" />
          <UiBadge v-if="b.verdict" :kind="budgetPaceKind(b.verdict)" :data-testid="`pace-${b.project_code}`">{{ budgetPaceLabel(b.verdict) }}</UiBadge>
        </div>
        <span class="ml-auto text-sm font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ toolAmount({ usd: b.cost_usd, at_least_usd: b.at_least_usd }) }}</span>
      </li>
    </ul>

    <div v-if="!nothing" class="py-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-calm-2" data-testid="not-on-a-project">
      <div class="w-full sm:w-[260px]">
        <NuxtLink to="/usage" class="text-sm font-bold text-carbon hover:text-brand-harmony hover:underline">Not on a project</NuxtLink>
        <div v-if="cap > 0" class="text-[11px] text-carbon-3" data-testid="hero-unallocated-state">allowance {{ fmtUsd(cap) }}</div>
      </div>
      <div class="flex-1 min-w-[80px]">
        <UiPbar v-if="showBar" :pct="unallocated / cap" guide data-testid="allowance-bar" />
      </div>
      <span class="ml-auto text-sm font-bold text-carbon" style="font-variant-numeric: tabular-nums">{{ toolAmount({ usd: String(unallocated), at_least_usd: usage.unallocated.at_least_usd }) }}</span>
    </div>

    <p v-if="overAllowanceNothingToDo(usage.allowance_ask)" class="text-[12px] text-carbon-2 pb-2" data-testid="over-allowance-quiet">
      {{ OVER_ALLOWANCE_NOTHING_TO_DO }}
    </p>
    <p v-if="cap > 0 && !nothing && !usage.allowance_ask?.asked" class="text-[11px] text-carbon-3" data-testid="allowance-meaning">
      Allowance: what you can use without a project each month. Going over blocks nothing.
    </p>
    <p v-if="hasEvenShare" class="text-[11px] text-carbon-3 mt-1" data-testid="even-share-meaning">
      Even share: the project's budget divided equally between its people, because nobody set an amount for you. It's a guide, not a limit.
    </p>

    <MeLensDisclosure variant="line" :disclosure="usage.disclosure" class="mt-3" />
    <UiFreshness v-if="usage.has_ever_emitted !== false" :minutes="usage.freshness_minutes_ago" class="mt-2" />
  </UiCard>
</template>
