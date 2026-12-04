<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd } from '../../composables/useFormat'

export interface BrokenDownSegment {
  key: string
  label: string
  usd: number
  colour: string
  detail?: string
}

const props = withDefaults(
  defineProps<{
    segments: BrokenDownSegment[]
    total: number
    label: string
    legend?: boolean
    amounts?: boolean
  }>(),
  { legend: true, amounts: true },
)

const HATCH =
  'repeating-linear-gradient(135deg, var(--calm-2) 0 6px, var(--calm) 6px 12px)'

const drawn = computed(() =>
  props.segments
    .filter((s) => s.usd > 0)
    .map((s) => ({
      ...s,
      width: props.total > 0 ? Math.min((s.usd / props.total) * 100, 100) : 0,
      background: s.colour === 'hatch' ? HATCH : s.colour,
    })),
)
const spoken = computed(() =>
  drawn.value.length
    ? `${props.label}: ${drawn.value.map((s) => `${s.label} ${fmtUsd(s.usd)}`).join(', ')}`
    : `${props.label}: nothing to break down`,
)
</script>

<template>
  <div data-testid="broken-down-bar">
    <div
      class="flex h-[10px] w-full overflow-hidden rounded-full bg-calm-1"
      role="img"
      :aria-label="spoken"
    >
      <span
        v-for="s in drawn"
        :key="s.key"
        class="block h-full"
        :style="{ width: `${s.width}%`, background: s.background }"
        :data-segment="s.key"
      />
    </div>
    <ul v-if="legend && drawn.length" class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-carbon-2">
      <li v-for="s in drawn" :key="s.key" class="inline-flex items-center gap-1.5" :data-legend="s.key">
        <span
          class="inline-block h-[10px] w-[10px] rounded-[3px]"
          :style="{ background: s.background }"
          aria-hidden="true"
        />
        <span>
          {{ s.label }}<template v-if="s.detail">, {{ s.detail }}</template>
          <template v-if="amounts">{{ ' ' }}<span class="tabular-nums text-carbon">{{ fmtUsd(s.usd) }}</span></template>
        </span>
      </li>
    </ul>
  </div>
</template>
