<script setup lang="ts">

import { computed } from 'vue'
import UiPbar from '../ui/Pbar.vue'
import { fmtInstant, fmtUsd } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { NOT_JUDGED_LINE } from './drawer-copy'

const props = defineProps<{
  body: Record<string, unknown>
  closed?: boolean
}>()

function num(k: string): number | null {
  const v = props.body[k]
  return typeof v === 'number' ? v : null
}

const project = (props.body.project as string | undefined) ?? 'this project'
const usedUsd = num('usedUsd')
// why(invariant): with usage that has no price the figures are floors: said so, and no share of them by source.
const atLeast = props.body.atLeast === true
const capUsd = num('capUsd')
const overByRaw = num('overBy')
const overBy =
  overByRaw !== null
    ? overByRaw
    : usedUsd !== null && capUsd !== null
      ? Math.max(0, usedUsd - capUsd)
      : null
const pct = usedUsd !== null && capUsd !== null && capUsd > 0 ? usedUsd / capUsd : null
const otelPct = atLeast ? null : num('otelPct')
const anthroPct = atLeast ? null : num('anthroPct')

const { timeZone: viewerZone } = useViewerZone()
const checkedRaw = props.body.checkedAt
const checkedAt = computed(() => (typeof checkedRaw === 'string' ? fmtInstant(checkedRaw, viewerZone.value) : null))
const notJudgedRaw = props.body.notJudgedSince
const notJudgedSince = computed(() => (typeof notJudgedRaw === 'string' ? fmtInstant(notJudgedRaw, viewerZone.value) : null))

const suggestedTopupUsd = overBy !== null ? Math.max(50, Math.ceil(overBy / 10) * 10) : null
</script>

<template>
  <section class="space-y-5">
    <div v-if="pct !== null && usedUsd !== null && capUsd !== null">
      <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        Consumption
      </div>
      <UiPbar :pct="pct" size="lg" />
      <div class="text-xs text-carbon-2 mt-2 flex justify-between">
        <span>{{ atLeast ? `At least ${Math.floor(pct * 100)}` : Math.round(pct * 100) }}% used</span>
        <span style="font-variant-numeric: tabular-nums">
          {{ atLeast ? 'at least ' : '' }}{{ fmtUsd(usedUsd) }} of {{ fmtUsd(capUsd) }}
        </span>
      </div>
    </div>
    <div v-else class="text-xs text-carbon-3 italic">
      Consumption numbers not included in this alert; open the project view for live state.
    </div>
    <div v-if="!closed" data-testid="over-budget-suggested-action">
      <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        Suggested action
      </div>
      <p v-if="suggestedTopupUsd !== null && pct !== null && !atLeast" class="text-sm text-carbon-2 leading-relaxed">
        Add a {{ fmtUsd(suggestedTopupUsd, { whole: true }) }} top-up to cover the
        {{ Math.max(1, Math.round((pct - 1) * 100)) }}% over, or open the project to
        discuss with the team. TokenScope won't block sessions.
      </p>
      <p v-else class="text-sm text-carbon-2 leading-relaxed">
        Open the project to talk through next steps. TokenScope won't block
        sessions while you decide.
      </p>
    </div>
    <p v-if="notJudgedSince" class="text-xs text-carbon-2 leading-relaxed" data-testid="over-budget-not-judged">
      {{ NOT_JUDGED_LINE(notJudgedSince) }}
    </p>
    <div v-if="otelPct !== null || anthroPct !== null">
      <div class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 mb-2">
        How we know
      </div>
      <ul class="text-xs text-carbon-2 leading-relaxed space-y-1">
        <li v-if="otelPct !== null">
          OTel-attributed sessions: {{ Math.round(otelPct * 100) }}% of {{ project }}'s spend
        </li>
        <li v-if="anthroPct !== null">
          Anthropic Analytics API backfill: {{ Math.round(anthroPct * 100) }}% (developers not yet on the plugin)
        </li>
        <li>Actuals lag ~1 hr behind real-time.</li>
        <li v-if="checkedAt" data-testid="over-budget-checked-at">
          These figures are from the hourly check at {{ checkedAt }}. The project page shows the current figure, which can differ while assigned usage is still being worked out.
        </li>
      </ul>
    </div>
  </section>
</template>
