<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectRow } from './model'
import KitMonthLine from '../../kit/KitMonthLine.vue'
import KitAtLeast from '../../kit/KitAtLeast.vue'
import KitStatePill from '../../kit/KitStatePill.vue'
import { CLICK_CARD, CLICK_NAME } from '../../kit/clickable'
import { kitFloorUsd, kitUsd } from '../../kit/format'
import TotalsFreshnessChip from '../TotalsFreshnessChip.vue'
import { monthName } from '#shared/ai-budget/unit-project-path'
import { fmtUtcDay } from '../../../composables/useFormat'
import ProjectPageLink from './ProjectPageLink.vue'
import ProjectRowNotes from './ProjectRowNotes.vue'

const props = defineProps<{ row: ProjectRow; month: string; daysInMonth: number }>()
const p = computed(() => props.row.card)
const split = computed(() => p.value.people_split)
// why(invariant): segments are shares of the card's own total, so whatever is not one of these people stays empty track.
const segments = computed(() => {
  const used = props.row.used
  // why(invariant): no one's share is drawn of a total that is a floor.
  if (!(used > 0) || props.row.atLeast) return []
  const theirs = (split.value?.others_usd ?? []).map((v, i) => ({ key: `other-${i}`, usd: Number(v), colour: 'var(--use-muted)' }))
  return [{ key: 'mine', usd: props.row.mine, colour: 'var(--use)' }, ...theirs]
    .filter((x) => x.usd > 0)
    .map((x) => ({ ...x, width: Math.min(100, (x.usd / used) * 100) }))
})
// why(invariant): the server names the top other person whenever anyone else used the project; with nobody else's use only the membership is known.
const others = computed<{ top: { name: string; usd: number; more: number } | null; words: string }>(() => {
  const s = split.value
  if (s?.top) return { top: { name: s.top.name, usd: Number(s.top.usd), more: s.more }, words: '' }
  const members = Math.max(0, p.value.member_count - 1)
  return { top: null, words: members === 0 ? 'Only me' : `${members} other${members === 1 ? '' : 's'}` }
})
// why(invariant): in a project total that is a floor, a person's part may be one too, and a part with nothing priced is not $0.
const part = (usd: number) => (!props.row.atLeast ? kitUsd(usd) : usd > 0 ? `at least ${kitFloorUsd(usd)}` : 'Unknown')
const ahead = computed(() => {
  const { forecast, budget } = props.row
  // why(invariant): a month end of nothing is noise, not a figure.
  if (forecast === null || forecast <= 0) return null
  const gap = budget === null ? null : forecast - budget
  return { forecast, gap }
})
</script>

<template>
  <article
    class="relative flex min-w-0 flex-col gap-2 rounded-xl border border-calm-2 bg-white p-4"
    :class="CLICK_CARD"
    :data-testid="`project-card-${p.code}`"
  >
    <header class="flex items-start justify-between gap-2">
      <div class="min-w-0">
        <h3 class="truncate text-[15px] font-bold text-brand-harmony" :class="CLICK_NAME" :title="p.display_name">{{ p.display_name }}</h3>
        <p class="text-[11px] text-carbon-3">{{ p.code }}<template v-if="p.end_date && !p.ended"> · ends {{ fmtUtcDay(p.last_day ?? p.end_date, { year: true }) }}</template></p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-1">
        <KitStatePill v-if="row.rising" class="relative z-10" state="rising" :title="`The last 7 settled days were ${Math.round((p.velocity.delta_pct ?? 0) * 100)}% above the 4-week average`" data-testid="velocity-flag" />
        <KitStatePill :state="row.standing.state" :label="row.standing.label" :data-testid="`pace-${p.code}`" />
        <TotalsFreshnessChip :freshness="p.totals_freshness" show="chip" />
      </div>
    </header>

    <p class="tabular-nums" :data-testid="`spend-line-${p.code}`">
      <span class="text-2xl font-bold tracking-tight">{{ row.atLeast && row.used <= 0 ? 'No price yet' : row.atLeast ? kitFloorUsd(row.used) : kitUsd(row.used) }}<KitAtLeast v-if="row.atLeast && row.used > 0" /></span>
      <span class="ml-1.5 text-[13px] text-carbon-3">{{ row.budget === null ? 'no budget set' : `of ${kitUsd(row.budget)}` }}{{ p.end_date ? ` in ${monthName(month)}` : '' }}</span>
    </p>

    <KitMonthLine
      v-if="row.used > 0 && row.days.length"
      compact
      :month="month"
      :days="row.days"
      :days-in-month="daysInMonth"
      :partial-last="row.partialLast"
      :forecast="row.forecast"
      :budget="row.budget"
      :at-least="row.atLeast"
    />

    <p v-if="ahead" class="text-[13px] text-carbon-2" :data-testid="`heading-${p.code}`">
      Heading for <b>{{ kitUsd(ahead.forecast) }}</b><template v-if="ahead.gap !== null">, {{ kitUsd(Math.abs(ahead.gap)) }} {{ ahead.gap > 0 ? 'over' : 'to spare' }}</template>
    </p>
    <ProjectRowNotes :row="row" />

    <div class="mt-auto" :data-testid="`mine-${p.code}`">
      <div v-if="segments.length" class="flex h-2 gap-0.5 overflow-hidden rounded-sm bg-use-soft" aria-hidden="true" :data-testid="`mine-share-bar-${p.code}`">
        <div v-for="x in segments" :key="x.key" class="h-full shrink-0" :style="{ width: `${x.width}%`, background: x.colour }" :data-segment="x.key === 'mine' ? 'mine' : 'other'" />
      </div>
      <p class="mt-1 flex justify-between gap-3 text-[13px] tabular-nums text-carbon-3">
        <span class="shrink-0"><span class="mr-1.5 inline-block h-2.5 w-2.5 rounded-sm bg-use" aria-hidden="true" />Me <b class="text-carbon">{{ part(row.mine) }}</b></span>
        <span v-if="others.top" class="flex min-w-0 gap-1" :title="others.top.name"><span class="truncate">{{ others.top.name }}</span><span class="shrink-0"><b class="text-carbon">{{ part(others.top.usd) }}</b><template v-if="others.top.more > 0">, {{ others.top.more }} more</template></span></span>
        <span v-else>{{ others.words }}</span>
      </p>
    </div>

    <ProjectPageLink :code="p.code" :name="p.display_name" stretched />
  </article>
</template>
