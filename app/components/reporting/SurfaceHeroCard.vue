<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import ChartWeeklyLanes from './charts/ChartWeeklyLanes.client.vue'
import { useChartTheme } from './charts/useChartTheme'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { heroHasData, type BuiltSurfaceHero } from './build-surface-hero'

const props = defineProps<{
  built: BuiltSurfaceHero | null
  windowLabel?: string
}>()

const hasData = computed(() => heroHasData(props.built))
const delta = computed(() => props.built?.delta ?? null)

const deltaText = computed(() => {
  const d = delta.value
  if (!d) return null
  const dir = (v: number) => (v >= 0 ? 'up' : 'down')
  const mom =
    d.nonCodeMomPct == null
      ? ''
      : `, ${dir(d.nonCodeMomPct)} ${fmtPct(Math.abs(d.nonCodeMomPct))} MoM`
  const pts =
    d.nonCodeShareDeltaPts == null
      ? ''
      : `, ${dir(d.nonCodeShareDeltaPts)} ${(Math.abs(d.nonCodeShareDeltaPts) * 100).toFixed(1)} pts`
  return (
    `Non-Code surfaces ${fmtUsd(d.nonCodeAvgWeekUsd)}/wk${mom}` +
    ` · share ${fmtPct(d.nonCodeSharePct)}${pts}`
  )
})

function compactUsd(v: number): string {
  const a = Math.abs(v)
  if (a >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`
  if (a >= 1_000) return `$${(v / 1_000).toFixed(1)}K`
  return `$${v.toFixed(0)}`
}

const { colorForKey } = useChartTheme()

const totalUsd = computed(() => props.built?.donut.totalUsd ?? 0)

const laneTotals = computed(() => {
  const total = totalUsd.value
  if (!props.built || total <= 0) return []
  return props.built.donut.slices.map((s) => ({
    lane: s.lane,
    label: s.label,
    usd: s.value,
    sharePct: s.value / total,
    colour: colorForKey(s.lane),
  }))
})
</script>

<template>
  <UiCard data-testid="surface-hero-card">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Where the AI spend goes</div>
      <div class="text-[11px] text-carbon-3" data-testid="surface-hero-basis">
        attributed usage · all surfaces · weekly<template v-if="windowLabel"> · {{ windowLabel }}</template>
      </div>
    </div>

    <p
      v-if="deltaText"
      class="text-[12px] text-carbon-2 mb-2"
      data-testid="surface-hero-delta"
    >
      {{ deltaText }} <span class="text-carbon-3">(last complete 4 weeks vs prior 4)</span>
    </p>

    <ClientOnly v-if="built && hasData">
      <ChartWeeklyLanes
        :weeks="built.weeks"
        :series="built.series"
        mode="usd"
        :in-progress-week="built.inProgressWeek"
        :remainder-items="built.remainderByWeek"
        :value-format="compactUsd"
      />
    </ClientOnly>

    <template v-if="built && hasData && laneTotals.length">
      <div class="flex h-4 rounded overflow-hidden mt-3" data-testid="surface-hero-totals-bar">
        <i
          v-for="l in laneTotals"
          :key="l.lane"
          class="block h-full"
          :style="{ width: `${(l.sharePct * 100).toFixed(1)}%`, background: l.colour }"
          :title="`${l.label} · ${fmtUsd(l.usd)} · ${fmtPct(l.sharePct)}`"
        />
      </div>
      <ul
        class="flex flex-wrap gap-x-4 gap-y-1.5 mt-2 text-[11px] text-carbon-2 tabular-nums"
        data-testid="surface-hero-totals-legend"
      >
        <li
          v-for="l in laneTotals"
          :key="l.lane"
          class="flex items-center gap-1.5"
          :data-testid="`surface-hero-total-${l.lane}`"
        >
          <span
            class="inline-block w-2 h-2 rounded-sm shrink-0"
            :style="{ background: l.colour }"
            aria-hidden="true"
          />
          <span>{{ l.label }} {{ fmtUsd(l.usd) }}</span>
        </li>
      </ul>
    </template>

    <p
      v-else
      class="text-xs text-carbon-3 italic py-8 text-center"
      data-testid="surface-hero-empty"
    >
      No attributed usage in this window yet — the composition fills in as sessions land.
    </p>

  </UiCard>
</template>
