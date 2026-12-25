<script setup lang="ts">
import { computed, ref } from 'vue'
import type { WorkItemsResponse } from '#shared/work/report'
import { MODEL_TIER_LABELS } from '#shared/reports/types'
import { fmtPct, fmtSharePct, fmtUsd } from '../../composables/useFormat'
import { modelTierColor, seriesColor } from '../../composables/useChartScale'
import { floorAmount } from '../usage/tool-amount'
import BrokenDownBar, { type BrokenDownSegment } from '../usage/BrokenDownBar.vue'
import WorkItemDetailPanel from './WorkItemDetailPanel.vue'

const props = defineProps<{
  report: WorkItemsResponse | null | undefined
  base: string
  failed?: boolean
  windowQuery: Record<string, string | undefined>
  initiallyOpen?: boolean
}>()
const emit = defineEmits<{ retry: [] }>()

// why(invariant): the section exists only when the window has work-item spend; otherwise the page is exactly what it was.
const full = computed(() => (props.report && props.report.has_work_items ? props.report : null))

const view = ref<'items' | 'use-cases'>('items')
const shown = ref(props.initiallyOpen === true)
const medianText = computed(() => {
  const v = full.value?.tiles.median_cost_per_delivered_usd ?? null
  return v === null ? 'n/a' : Number(v) === 0 ? `under ${fmtUsd(0.01)}` : fmtUsd(v)
})
const line = computed(() => {
  const t = full.value?.tiles
  if (!t) return ''
  if (full.value?.classified_only) return 'no work items named'
  const half = t.median_cost_per_delivered_usd
  if (half === null) return `${t.delivered_items} delivered`
  return `${t.delivered_items} delivered, half cost ${Number(half) === 0 ? medianText.value : `about ${medianText.value} or less`}`
})
const open = ref<string | null>(null)
const toggle = (item: string) => {
  open.value = open.value === item ? null : item
}

// why(invariant): activity colours follow the report's own order, so one activity is one colour on the page.
const colourOf = (activity: string): string => {
  const i = full.value?.activities.indexOf(activity) ?? -1
  return seriesColor(i < 0 ? (full.value?.activities.length ?? 0) : i)
}

const rows = computed(() =>
  (full.value?.items ?? []).map((it) => ({
    ...it,
    segments: it.by_activity.map<BrokenDownSegment>((a) => ({
      key: a.activity,
      label: a.activity,
      usd: Number(a.cost_usd),
      colour: colourOf(a.activity),
    })),
  })),
)

// why(invariant): a project with classified activity but no work item shows one row, "Not tied to a work item", split by activity; the tiles, the use-case view and the inferred note describe work items, so they are left out.
const classifiedOnly = computed(() => full.value?.classified_only === true)
const notTiedByActivity = computed<BrokenDownSegment[]>(() =>
  (full.value?.not_tied_by_activity ?? []).map((a) => ({ key: a.activity, label: a.activity, usd: Number(a.cost_usd), colour: colourOf(a.activity) })),
)

const notTied = computed(() => Number(full.value?.not_tied_usd ?? 0))
const notTiedSegments: BrokenDownSegment[] = [{ key: 'not-tied', label: 'Not tied to a work item', usd: 1, colour: 'hatch' }]

const tiles = computed(() => full.value?.tiles)
const splitText = computed(() => {
  const t = tiles.value
  const total = Number(full.value?.work_item_total_usd ?? 0)
  if (!t || t.unpriced || total <= 0) return 'n/a'
  return `${fmtPct(Number(t.claude_usd) / total)} / ${fmtPct(Number(t.copilot_usd) / total)}`
})

const legend = computed(() => (full.value?.activities ?? []).map((a) => ({ activity: a, colour: colourOf(a) })))

const useCaseRows = computed(() =>
  (full.value?.use_cases ?? []).map((u) => ({
    ...u,
    segments: u.tiers.map<BrokenDownSegment>((t) => ({
      key: t.tier,
      label: MODEL_TIER_LABELS[t.tier],
      usd: Number(t.cost_usd),
      colour: modelTierColor(t.tier),
    })),
  })),
)
</script>

<template>
  <section v-if="full && tiles" aria-labelledby="work-items-heading" data-testid="project-work-items" class="bg-white rounded-xl shadow-[var(--shadow-card)] border border-brand-harmony/[0.04] px-6 py-4">
    <div class="flex items-baseline justify-between gap-3 flex-wrap">
      <h2 id="work-items-heading" class="text-[15px] font-bold text-carbon">
        <button type="button" class="text-left" :aria-expanded="shown" data-testid="work-items-toggle" @click="shown = !shown">
          <span aria-hidden="true">{{ shown ? '▾' : '▸' }}</span> Cost per work item: <span class="font-normal" data-testid="work-items-line">{{ line }}</span>
        </button>
      </h2>
      <div v-if="shown && !classifiedOnly" class="inline-flex rounded-md border border-calm-2 overflow-hidden" role="group" aria-label="View">
        <button
          type="button"
          class="px-3 py-1 text-[13px] font-semibold cursor-pointer"
          :class="view === 'items' ? 'bg-brand-harmony text-white' : 'text-carbon-2'"
          :aria-pressed="view === 'items'"
          data-testid="work-items-view-items"
          @click="view = 'items'"
        >By work item</button>
        <button
          type="button"
          class="px-3 py-1 text-[13px] font-semibold cursor-pointer"
          :class="view === 'use-cases' ? 'bg-brand-harmony text-white' : 'text-carbon-2'"
          :aria-pressed="view === 'use-cases'"
          data-testid="work-items-view-use-cases"
          @click="view = 'use-cases'"
        >By use case</button>
      </div>
    </div>
    <template v-if="shown">
    <p v-if="classifiedOnly" class="text-[13px] text-carbon-2 mt-1 max-w-[900px]" data-testid="work-items-classified-only-note">
      None of this project's spend carries a work item, so it is shown by the kind of work the agents classified it as. Work items are read from branch names that start with an issue number or key, such as 123-fix-login or ABC-12/fix-login.
    </p>
    <p v-else class="text-[13px] text-carbon-2 mt-1 max-w-[900px]">
      Spend the agents marked with a work item, split by the kind of work. Fixes after a review, a failed check or a staging finding count as rework on the item they fix.
    </p>

    <div v-if="!classifiedOnly" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 mt-4" data-testid="work-items-tiles">
      <div class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3" data-testid="wi-tile-delivered">
        <div class="text-[12px] text-carbon-2">Delivered work items</div>
        <div class="text-[22px] font-bold text-carbon tabular-nums">{{ tiles.delivered_items }}</div>
      </div>
      <div class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3" data-testid="wi-tile-median">
        <div class="text-[12px] text-carbon-2">Median cost per delivered item</div>
        <div class="text-[22px] font-bold text-carbon tabular-nums">{{ medianText }}</div>
      </div>
      <div class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3" data-testid="wi-tile-rework">
        <div class="text-[12px] text-carbon-2">Rework share</div>
        <div class="text-[22px] font-bold tabular-nums" :class="tiles.rework_warn ? 'text-rag-amber' : 'text-carbon'" :data-warn="tiles.rework_warn ? 'true' : 'false'">
          {{ tiles.rework_share === null ? 'n/a' : fmtPct(tiles.rework_share) }}
        </div>
        <div v-if="tiles.rework_warn" class="text-[12px] text-rag-amber font-semibold">Above {{ fmtPct(0.2) }}</div>
      </div>
      <div class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3" data-testid="wi-tile-completion">
        <div class="text-[12px] text-carbon-2">Completion rate</div>
        <div class="text-[22px] font-bold text-carbon tabular-nums">{{ tiles.completion_rate === null ? 'n/a' : fmtPct(tiles.completion_rate) }}</div>
        <div class="text-[12px] text-carbon-2">
          <template v-if="tiles.started_items > 0">{{ tiles.started_delivered }} of {{ tiles.started_items }} started this period were delivered. {{ floorAmount(tiles.started_not_delivered_usd, !!tiles.started_unpriced) }} went on the ones that were not.</template>
          <template v-else>No work item started this period.</template>
        </div>
      </div>
      <div class="rounded-lg border border-calm-2 bg-calm-1 px-4 py-3" data-testid="wi-tile-split">
        <div class="text-[12px] text-carbon-2">Claude / Copilot</div>
        <div class="text-[22px] font-bold text-carbon tabular-nums">{{ splitText }}</div>
        <div v-if="Number(tiles.openai_usd) > 0" class="text-[12px] text-carbon-2" data-testid="wi-tile-split-openai">OpenAI Codex {{ floorAmount(tiles.openai_usd, !!tiles.unpriced) }}</div>
        <div v-if="Number(tiles.other_usd) > 0" class="text-[12px] text-carbon-2">Other tools {{ floorAmount(tiles.other_usd, !!tiles.unpriced) }}</div>
      </div>
    </div>

    <ul v-if="classifiedOnly" class="list-none p-0 m-0 mt-4 divide-y divide-calm-2" data-testid="work-items-list">
      <li class="grid grid-cols-[minmax(120px,1.2fr)_3fr_auto] items-center gap-3 py-2" data-testid="work-item-not-tied">
        <span class="text-[13px] text-carbon-2">Not tied to a work item</span>
        <span v-if="full.unpriced" class="text-[13px] text-carbon-2" data-testid="work-item-not-tied-amounts">{{ (full.not_tied_by_activity ?? []).map((a) => `${a.activity} ${floorAmount(a.cost_usd, true)}`).join(', ') }}</span>
        <BrokenDownBar v-else :segments="notTiedByActivity" :total="Number(full.not_tied_usd)" label="Not tied to a work item: spend by activity" :legend="classifiedOnly" />
        <span class="text-[13px] tabular-nums text-carbon text-right min-w-[72px]">{{ floorAmount(full.not_tied_usd, !!full.unpriced) }}</span>
      </li>
    </ul>

    <template v-else-if="view === 'items'">
      <ul class="flex flex-wrap gap-x-4 gap-y-1 mt-4 list-none p-0 text-[12px] text-carbon-2" data-testid="work-items-legend">
        <li v-for="l in legend" :key="l.activity" class="inline-flex items-center gap-1.5">
          <span class="inline-block w-2 h-2 rounded-sm" :style="{ background: l.colour }" aria-hidden="true" />{{ l.activity }}
        </li>
      </ul>
      <ul class="list-none p-0 m-0 mt-2 divide-y divide-calm-2" data-testid="work-items-list">
        <li v-for="r in rows" :key="r.work_item" :data-testid="`work-item-row-${r.work_item}`">
          <div class="grid grid-cols-[minmax(120px,1.2fr)_3fr_auto_auto_auto] items-center gap-3 py-2">
            <button
              type="button"
              class="text-left text-[13px] font-semibold text-carbon break-words cursor-pointer hover:underline"
              :aria-expanded="open === r.work_item"
              :data-testid="`work-item-open-${r.work_item}`"
              @click="toggle(r.work_item)"
            >{{ r.work_item }}</button>
            <span v-if="r.unpriced" />
            <BrokenDownBar v-else :segments="r.segments" :total="Number(r.cost_usd)" :label="`${r.work_item}: spend by activity`" :legend="false" />
            <span class="text-[13px] tabular-nums text-carbon text-right min-w-[72px]">{{ floorAmount(r.cost_usd, !!r.unpriced) }}</span>
            <span
              class="text-[13px] tabular-nums text-right min-w-[56px]"
              :class="r.rework_warn ? 'text-rag-amber font-bold' : 'text-carbon-2'"
              :data-testid="`work-item-rework-${r.work_item}`"
              :data-warn="r.rework_warn ? 'true' : 'false'"
            >{{ r.rework_share === null ? 'n/a' : fmtPct(r.rework_share) }}<span class="sr-only">{{ r.rework_warn ? ' rework, above 20%' : ' rework' }}</span></span>
            <span class="text-[12px] min-w-[96px]" :class="r.delivered ? 'text-rag-green font-semibold' : 'text-carbon-3'" :data-testid="`work-item-delivered-${r.work_item}`">
              {{ r.delivered ? 'Delivered' : 'Not delivered' }}
            </span>
          </div>
          <WorkItemDetailPanel v-if="open === r.work_item" :base="base" :item="r.work_item" :window-query="windowQuery" class="mb-2" />
        </li>
        <li v-if="full.items_hidden > 0" class="py-2 text-[13px] text-carbon-2" data-testid="work-items-hidden">
          and {{ full.items_hidden }} more work {{ full.items_hidden === 1 ? 'item' : 'items' }}, {{ floorAmount(full.hidden_usd, !!full.hidden_unpriced) }} in total. The tiles count them all.
        </li>
        <li v-if="notTied > 0" class="grid grid-cols-[minmax(120px,1.2fr)_3fr_auto_auto_auto] items-center gap-3 py-2" data-testid="work-item-not-tied">
          <span class="text-[13px] text-carbon-2">Not tied to a work item</span>
          <BrokenDownBar :segments="notTiedSegments" :total="1" label="Not tied to a work item" :legend="false" />
          <span class="text-[13px] tabular-nums text-carbon text-right min-w-[72px]">{{ floorAmount(full.not_tied_usd, !!full.unpriced) }}</span>
          <span class="text-[13px] text-carbon-3 text-right min-w-[56px]">n/a</span>
          <span class="min-w-[96px]" />
        </li>
      </ul>
      <p v-if="notTied > 0" class="text-[12px] text-carbon-3 mt-1">
        Not tied to a work item is the project's total for this period less the work items above: sessions with no work item, and Copilot usage that arrives only as daily totals.
      </p>
    </template>

    <template v-else>
      <p class="text-[13px] text-carbon-2 mt-4 max-w-[900px]">
        Each kind of work and use case, with the model tiers it ran on. A frontier share above half is marked. Check whether routine use cases, such as dependency updates or release notes, need a frontier model.
      </p>
      <table class="w-full text-[13px] mt-2" data-testid="work-items-use-cases">
        <thead>
          <tr class="text-left text-carbon-2 text-[12px]">
            <th scope="col" class="font-semibold py-1">Activity</th>
            <th scope="col" class="font-semibold">Use case</th>
            <th scope="col" class="font-semibold text-right">Cost</th>
            <th scope="col" class="font-semibold text-right">Work items</th>
            <th scope="col" class="font-semibold w-[28%]">Model mix</th>
            <th scope="col" class="font-semibold text-right">Frontier</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in useCaseRows" :key="`${u.activity}|${u.use_case}`" class="border-t border-calm-2" :data-testid="`use-case-row-${u.activity}-${u.use_case}`">
            <td class="py-1.5">{{ u.activity }}</td>
            <td>{{ u.use_case }}</td>
            <td class="text-right tabular-nums">{{ floorAmount(u.cost_usd, !!u.unpriced) }}</td>
            <td class="text-right tabular-nums">{{ u.work_items }}</td>
            <td class="pr-3"><BrokenDownBar v-if="!u.unpriced" :segments="u.segments" :total="Number(u.cost_usd)" :label="`${u.activity}, ${u.use_case}: model mix`" :legend="false" /></td>
            <td class="text-right tabular-nums" :class="u.mostly_frontier ? 'text-rag-amber font-bold' : ''" :data-warn="u.mostly_frontier ? 'true' : 'false'">
              {{ u.frontier_share === null ? 'n/a' : fmtSharePct(u.frontier_share) }}<span v-if="u.mostly_frontier" class="sr-only"> of the spend, mostly frontier models</span>
            </td>
          </tr>
        </tbody>
      </table>
    </template>

    <p v-if="!classifiedOnly" class="text-[12px] text-carbon-3 mt-3" data-testid="work-items-footnote">
      <template v-if="tiles.unpriced">
        Some usage has no price, so the amounts are lower bounds and no share is given.
      </template>
      <template v-else-if="full.inferred_share !== null && full.inferred_share > 0">
        {{ fmtSharePct(full.inferred_share) }} of this spend is inferred: the work item or kind of work came from detection or the assistant, not from a person or an orchestrator.
      </template>
      <template v-else>
        The work item and kind of work on this spend were set by a person or an orchestrator. None of it is inferred.
      </template>
      Today is left out of the weekly trends until it settles.
    </p>
    </template>
  </section>
  <section v-else-if="failed" aria-labelledby="work-items-heading" data-testid="project-work-items-error" class="bg-white rounded-xl shadow-[var(--shadow-card)] border border-brand-harmony/[0.04] p-6">
    <h2 id="work-items-heading" class="text-[17px] font-extrabold text-carbon">Cost per work item</h2>
    <p class="mt-2 text-[13px] text-rag-amber font-semibold" role="alert">
      The work items could not be read.
      <button type="button" class="underline font-semibold" data-testid="project-work-items-retry" @click="emit('retry')">Try again</button>
    </p>
  </section>
</template>
