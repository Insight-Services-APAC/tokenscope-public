<script setup lang="ts">
import UiPbar from '../ui/Pbar.vue'
import UiBadge from '../ui/Badge.vue'
import { computed } from 'vue'
import { fmtInstant, fmtUsd } from '../../composables/useFormat'
import { formatMonthWords } from '#shared/format/month-words'
import {
  PACE_MIN_DAYS,
  budgetPace,
  budgetPaceKind,
  budgetPaceLabel,
  projectedMonthEnd,
} from '../../composables/useRagState'
import { useViewerZone } from '../../composables/useViewerZone'
import { MISSING, NOT_JUDGED_LINE } from './drawer-copy'

const props = defineProps<{
  body: Record<string, unknown>
  canTopUp?: boolean
  closed?: boolean
}>()

function num(k: string): number | null {
  const v = props.body[k]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

const usedUsd = num('usedUsd')
// why(invariant): a floor still shows how near the budget is, but no pace or month end is worked from it.
const atLeast = props.body.atLeast === true
const capUsd = num('capUsd')
const day = num('dayOfMonth')
const daysInMonth = num('daysInMonth')
const { timeZone: viewerZone } = useViewerZone()
const notJudgedRaw = props.body.notJudgedSince
const notJudgedSince = computed(() => (typeof notJudgedRaw === 'string' ? fmtInstant(notJudgedRaw, viewerZone.value) : null))
const pct = usedUsd !== null && capUsd !== null && capUsd > 0 ? usedUsd / capUsd : null

const pace =
  !atLeast && usedUsd !== null && capUsd !== null && day !== null && daysInMonth !== null
    ? budgetPace(usedUsd, capUsd, day, daysInMonth)
    : null
const projected =
  !atLeast && usedUsd !== null && day !== null && daysInMonth !== null && day >= PACE_MIN_DAYS && day < daysInMonth
    ? projectedMonthEnd(usedUsd, day, daysInMonth)
    : null
const monthEnd = (() => {
  const m = typeof props.body.month === 'string' ? /^(\d{4})-(\d{2})/.exec(props.body.month) : null
  if (!m || daysInMonth === null) return null
  return formatMonthWords(
    'en-GB',
    { day: 'numeric', month: 'short', timeZone: 'UTC' },
    new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, daysInMonth)),
  )
})()
</script>

<template>
  <section class="space-y-5">
    <div>
      <div class="flex items-baseline gap-2 flex-wrap">
        <span class="text-2xl font-bold text-carbon" style="font-variant-numeric: tabular-nums" data-testid="nearly-used-spend">
          {{ usedUsd !== null ? `${atLeast ? 'at least ' : ''}${fmtUsd(usedUsd)}` : MISSING }}
        </span>
        <span class="text-sm text-carbon-2" style="font-variant-numeric: tabular-nums" data-testid="nearly-used-of">
          of {{ capUsd !== null ? fmtUsd(capUsd) : MISSING }}
          <template v-if="day !== null && daysInMonth !== null"> · day {{ day }} of {{ daysInMonth }} (UTC)</template>
        </span>
      </div>
      <UiPbar v-if="pct !== null" :pct="pct" size="lg" class="mt-3" />
      <p v-if="pace && projected !== null && monthEnd" class="mt-2 text-xs text-carbon-2 flex items-center gap-2 flex-wrap" data-testid="nearly-used-pace">
        <UiBadge :kind="budgetPaceKind(pace)">{{ budgetPaceLabel(pace) }}</UiBadge>
        <span>on pace for about <strong>{{ fmtUsd(projected, { whole: true }) }}</strong> by {{ monthEnd }}</span>
      </p>
      <p v-else-if="atLeast" class="mt-2 text-xs text-carbon-2" data-testid="nearly-used-floor">
        Some usage has no price yet, so there is no month-end figure.
      </p>
      <p v-else-if="day !== null && day < PACE_MIN_DAYS" class="mt-2 text-xs text-carbon-3" data-testid="nearly-used-too-early">
        Too early in the month to project.
      </p>
      <p class="mt-2 text-[11px] text-carbon-3">These figures are from when the alert was sent. The project page shows today's.</p>
      <p v-if="notJudgedSince" class="mt-2 text-xs text-carbon-2 leading-relaxed" data-testid="nearly-used-not-judged">
        {{ NOT_JUDGED_LINE(notJudgedSince) }}
      </p>
    </div>
    <div v-if="!closed">
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">What you can do</h3>
      <p v-if="canTopUp" class="text-sm text-carbon-2 leading-relaxed" data-testid="nearly-used-can-top-up">
        Add a top-up, or look at what is driving the spend on the project page. Members can also ask you for more budget.
      </p>
      <p v-else class="text-sm text-carbon-2 leading-relaxed" data-testid="nearly-used-member">
        Look at what is driving the spend on the project page. If the project needs more, ask for more budget there;
        the project's manager decides.
      </p>
    </div>
    <div v-if="!closed">
      <h3 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">What happens if you do nothing</h3>
      <p class="text-sm text-carbon-2 leading-relaxed">
        Nothing is blocked. Budgets here are for reporting. You will get an "Over budget" alert if spend goes
        over the project's budget.
      </p>
    </div>
  </section>
</template>
