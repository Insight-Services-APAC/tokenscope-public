<script setup lang="ts">
import { computed } from 'vue'
import { signedUsd2, splitBarSegments, type ChangeSplit } from '#shared/ai-budget/unit-opening'

const props = defineProps<{ split: ChangeSplit }>()
const bar = computed(() => splitBarSegments(props.split.parts))
const down = computed(() => bar.value.segments.filter((s) => s.side === 'down'))
const up = computed(() => bar.value.segments.filter((s) => s.side === 'up'))
// why(invariant): each part has its own fill as well as its sign and its words, so the bar never relies on colour alone.
const FILL: Record<string, string> = { people: 'bg-carbon', use: 'bg-carbon/60', mix: 'bg-carbon/30 border border-carbon' }
</script>

<template>
  <div class="mb-3" data-testid="unit-change-split">
    <h4 class="text-[12.5px] font-semibold m-0 mb-1">Why the unit moved</h4>
    <p class="text-[13px] m-0 mb-2" data-testid="unit-change-split-sentence">{{ split.sentence }}</p>
    <!-- why(invariant): each half spans half the bar and a segment is its share of the larger side, so both halves are on one scale. -->
    <div class="flex h-4 w-full border border-line rounded-sm" role="img" :aria-label="split.sentence" data-testid="unit-change-split-bar">
      <div class="flex w-1/2 justify-end">
        <span v-for="s in down" :key="s.key" :class="FILL[s.key]" :style="{ width: `${s.widthPct.toFixed(2)}%` }" :data-testid="`unit-change-split-seg-${s.key}`" />
      </div>
      <div class="w-px bg-carbon" aria-hidden="true" />
      <div class="flex w-1/2">
        <span v-for="s in up" :key="s.key" :class="FILL[s.key]" :style="{ width: `${s.widthPct.toFixed(2)}%` }" :data-testid="`unit-change-split-seg-${s.key}`" />
      </div>
    </div>
    <p class="text-[11.5px] text-carbon-2 m-0 mt-0.5" aria-hidden="true">Left of the line saves cost, right of it adds cost.</p>
    <ul class="list-none p-0 m-0 mt-2 text-[13px] grid gap-1" data-testid="unit-change-split-parts">
      <li v-for="p in split.parts" :key="p.key" class="flex items-baseline gap-2">
        <span class="inline-block h-3 w-3 shrink-0 rounded-sm" :class="FILL[p.key]" aria-hidden="true" />
        <span class="grow">{{ p.label }}: <span class="text-carbon-2">{{ p.detail }}</span></span>
        <span class="tabular-nums" :data-testid="`unit-change-split-usd-${p.key}`">{{ signedUsd2(p.usd) }} <span class="sr-only">{{ p.usd < 0 ? 'saves cost' : p.usd > 0 ? 'adds cost' : 'no change' }}</span></span>
      </li>
      <li class="flex justify-between gap-2 border-t border-line pt-1 font-semibold">
        <span>Change in usage with a token count</span>
        <span class="tabular-nums" data-testid="unit-change-split-total">{{ signedUsd2(split.totalUsd) }}</span>
      </li>
    </ul>
    <p class="text-[11.5px] text-carbon-2 m-0 mt-1">{{ split.basis }}</p>
  </div>
</template>
