<script setup lang="ts">
import { computed } from 'vue'
import CcHeaderNotes from '../reporting/cost-centre/CcHeaderNotes.vue'
import { fmtUsd } from '../../composables/useFormat'
import { monthLongWords } from '#shared/format/month-words'
import { personalLensCopy, type SpendLens } from '#shared/usage/lens'
import { usageSentence } from '#shared/usage/usage-sentence'
import { copilotMayBeMissing } from '#shared/usage/needs-you'
import { lateFeedsSentence } from '#shared/usage/late-feeds'
import { toolAmount } from './tool-amount'
import { totalFloor } from './total-floor'
import type { ConsumptionResp } from './types'

const props = defineProps<{ usage: ConsumptionResp; lens: SpendLens; switching: boolean }>()

const tiles = computed(() => props.usage.hero_tiles ?? null)
const first = computed(() => tiles.value?.tiles[0])
// why(invariant): the headline's own amount is this month's, so it never stands in for a window whose amount is unknown.
const total = computed(() => (first.value ? first.value.value_usd : props.usage.headline?.mtd_usd) ?? '0')
const state = computed(() => {
  const t = totalFloor(props.usage)
  if (props.lens !== 'chargeback') return t
  // why(invariant): the server says whether the charge has a price; usage nobody is charged for takes nothing from it.
  const unpriced = (first.value ? first.value.charge_incomplete : props.usage.headline?.charge_incomplete) === true
  return { ...t, unpriced, floor: unpriced || t.late }
})
const lateLine = computed(() => lateFeedsSentence(state.value.lateFeeds))
// why(invariant): the amount as it will be stated, so a floor that rounds down to nothing is never written "at least $0.00".
const stated = computed(() => Number(state.value.floor ? (first.value?.floor_usd ?? total.value) : total.value))
const totalText = computed(() => `${state.value.floor ? 'at least ' : ''}${fmtUsd(stated.value)}`)
// why(invariant): nothing chargeable is not nothing used, so on that lens the usage total decides too.
const noAmount = computed(() => !(stated.value > 0) && !(props.lens === 'chargeback' && Number(props.usage.where_it_went?.total_usd ?? 0) > 0))
const nothingPriced = computed(() => state.value.unpriced && noAmount.value)
const nothingRecorded = computed(() => state.value.floor && !state.value.unpriced && noAmount.value)
const period = computed(() => {
  const w = tiles.value?.window
  const month = monthLongWords(w ? (w.is_month ? w.month ?? '' : '') : props.usage.headline?.month ?? '')
  return month ? `in ${month}` : 'in this window'
})

const windowLabel = computed(() => {
  const w = tiles.value?.window
  if (w && !w.is_month) return `${w.from} → ${w.to}`
  return monthLongWords(w?.month ?? props.usage.headline?.month ?? '', true)
})
const dayLine = computed(() => {
  const w = tiles.value?.window
  return w?.is_month && w.days_elapsed != null && w.days_in_month != null ? `day ${w.days_elapsed} of ${w.days_in_month}` : null
})
const basis = computed(() => personalLensCopy(props.lens, tiles.value?.window?.is_month ?? true).basis)

const sentence = computed(() => {
  const w = props.usage.where_it_went
  if (props.lens === 'usage' && !w && !state.value.floor) return `You used ${totalText.value}.`
  const top = [...(w?.rows ?? [])].sort((a, b) => Number(b.mine_usd) - Number(a.mine_usd))[0]
  // why(invariant): the sentence names only an amount it can state, so a row whose floor is nothing is left to its own line.
  const topUsd = Number(top?.mine_at_least_usd ?? top?.mine_usd ?? 0)
  return usageSentence({
    lens: props.lens,
    totalUsd: stated.value,
    totalText: totalText.value,
    top: top && topUsd > 0 ? { name: top.display_name, usd: topUsd, text: toolAmount({ usd: top.mine_usd, at_least_usd: top.mine_at_least_usd }) } : null,
    noProjectUsd: Number(w?.untagged_at_least_usd ?? w?.untagged_usd ?? 0),
    noProjectText: toolAmount({ usd: w?.untagged_usd ?? '0', at_least_usd: w?.untagged_at_least_usd }),
    unpricedOnProject: w?.rows.some((r) => r.mine_at_least_usd !== undefined),
    floor: state.value.floor ? { period: period.value, current: state.value.current, nothingPriced: nothingPriced.value, nothingRecorded: nothingRecorded.value } : undefined,
  })
})
const parts = computed(() => {
  const s = sentence.value
  const lower = s.toLowerCase().indexOf(totalText.value.toLowerCase())
  const t = totalText.value
  return lower < 0
    ? { before: s, total: '', after: '' }
    : { before: s.slice(0, lower), total: s.slice(lower, lower + t.length), after: s.slice(lower + t.length) }
})
</script>

<template>
  <UiCard accent="harmony" data-testid="month-band">
    <div :class="switching ? 'opacity-50' : ''" :aria-busy="switching ? 'true' : 'false'" data-testid="month-band-figures">
      <p class="text-[11px] text-carbon-3" data-testid="mtd-basis">
        <span class="font-bold uppercase tracking-wide">{{ windowLabel }}</span> · {{ basis }}<template v-if="dayLine"> · {{ dayLine }}</template>
      </p>
      <h2 class="text-[22px] sm:text-[26px] font-bold text-carbon leading-snug mt-1" data-testid="usage-sentence">
        {{ parts.before }}<span v-if="parts.total" style="font-variant-numeric: tabular-nums" data-testid="mtd-scalar" :data-mtd-scalar="lens">{{ parts.total }}</span>{{ parts.after }}
      </h2>
      <p v-if="state.unpriced && !nothingPriced" class="text-[12px] text-carbon-3 mt-1" data-testid="incomplete-note">
        Some usage has no price yet{{ parts.total ? ", so it isn't in this amount" : '' }}.
      </p>
      <p v-if="lateLine" class="text-[12px] text-carbon-3 mt-1" data-testid="late-feeds">{{ lateLine }}</p>
    </div>
    <div class="flex items-center gap-2 flex-wrap mt-2" data-testid="me-chip-row">
      <CcHeaderNotes :provider-states="usage.providerStates ?? []" :coverage="null" :lane="lens" />
      <UiBadge
        v-if="copilotMayBeMissing(usage)"
        kind="outline"
        title="TokenScope cannot confirm it sees every GitHub organisation, so some of your Copilot usage may be missing. An admin can fix this."
        data-testid="me-copilot-coverage"
      >Copilot usage may be incomplete</UiBadge>
      <UiFreshness :minutes="usage.freshness_minutes_ago" />
    </div>
  </UiCard>
</template>
