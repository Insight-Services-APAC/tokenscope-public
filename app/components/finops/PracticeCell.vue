<script setup lang="ts">
import { computed } from 'vue'
import type { PracticeCell } from '#shared/finops/practice'
import PracticeChange from './PracticeChange.vue'
import PracticeTrend from './PracticeTrend.vue'
import { shareCounts, shareText, shareView, type Better } from '../../utils/finops-practice'

const props = defineProps<{ cell: PracticeCell; weeks: string[]; weeksPending: number; colour: string }>()

const measured = computed(() => {
  const c = props.cell
  if (c.kind === 'missing') return null
  const share = c.kind === 'share' ? c : null
  const hasFigure = share === null || shareView(share) === 'figure'
  const better: Better = share ? 'down' : 'up'
  return {
    better,
    value: hasFigure ? c.value : null,
    noFigure: (share ? shareView(share) === 'too-few' : c.kind === 'rate' && c.tooFew) ? 'Too small to judge' : 'Not enough data to judge yet',
    counts: share ? shareCounts(share) : [],
    points: c.points,
    change: c.change,
    source: c.source,
  }
})
</script>

<template>
  <td v-if="measured" class="px-3 py-3 align-top">
    <template v-if="measured.value !== null">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class="text-[22px] leading-8 font-bold text-carbon tabular-nums" data-testid="practice-figure">{{ shareText(measured.value) }}</span>
        <PracticeTrend :weeks="weeks" :points="measured.points" :weeks-pending="weeksPending" :colour="colour" unit="share" />
      </div>
      <PracticeChange :value="measured.value" :change="measured.change" :better="measured.better" unit="share" />
    </template>
    <p v-else class="m-0 text-sm font-semibold text-carbon-2" data-testid="practice-no-figure">{{ measured.noFigure }}</p>
    <p v-for="c in measured.counts" :key="c" class="m-0 mt-1 text-xs text-carbon-2" data-testid="practice-count">{{ c }}</p>
    <p class="m-0 mt-1 text-xs text-carbon-3" data-testid="practice-source">From {{ measured.source }}</p>
  </td>
  <td v-else-if="cell.kind === 'missing'" class="px-3 py-3 align-top bg-calm-2 text-carbon-3">
    <p class="m-0 text-sm font-semibold" data-testid="practice-missing">Not collected by TokenScope</p>
    <p class="m-0 mt-1 text-xs" data-testid="practice-missing-text">{{ cell.text }}</p>
  </td>
</template>
