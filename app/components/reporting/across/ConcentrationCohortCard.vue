<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import { useChartTheme } from '../charts/useChartTheme'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import type { ConcentrationStats } from '../across-report-types'

const props = defineProps<{ stats: ConcentrationStats | null }>()

const MIN_COHORT = 30

const { readVar } = useChartTheme()

const BAND_TOKENS = ['--brand-hunger', '--brand-harmony', '--brand-vision', '--calm'] as const

const cohorts = computed(() => props.stats?.cohorts ?? [])

const show = computed(
  () =>
    props.stats != null &&
    props.stats.activeUsers >= MIN_COHORT &&
    props.stats.totalUsd > 0 &&
    cohorts.value.length > 0,
)

const bands = computed(() =>
  cohorts.value.map((c, i) => ({
    ...c,
    colour: readVar(BAND_TOKENS[Math.min(i, BAND_TOKENS.length - 1)]!) || 'transparent',
  })),
)

const headline = computed(() => {
  const s = props.stats
  if (!s) return null
  const topDecile = cohorts.value.slice(0, 2)
  const people = topDecile.reduce((a, c) => a + c.count, 0)
  if (people === 0) return null
  return {
    people,
    of: s.activeUsers,
    sharePct: s.top10,
    usd: s.totalUsd * s.top10,
  }
})
</script>

<template>
  <UiCard v-if="show && headline" data-testid="concentration-cohort-card">
    <div class="text-sm font-semibold text-carbon-1 mb-0.5">Concentration</div>
    <p class="text-[11px] text-carbon-3 mb-3">How few people the spend actually sits with</p>

    <p class="text-[15px] leading-snug text-carbon mb-1" data-testid="concentration-headline">
      <b class="font-bold tabular-nums">{{ headline.people }} of {{ headline.of }}</b>
      active developers — the top 10% — account for
      <b class="font-bold tabular-nums">{{ fmtPct(headline.sharePct) }}</b>
      of attributed spend
      <span class="tabular-nums">({{ fmtUsd(headline.usd) }})</span>.
    </p>

    <div class="flex h-6 rounded-md overflow-hidden mt-2.5" data-testid="concentration-bar">
      <i
        v-for="b in bands"
        :key="b.key"
        class="block h-full"
        :style="{ width: `${(b.sharePct * 100).toFixed(1)}%`, background: b.colour }"
        :title="`${b.label} · ${b.count} people · ${fmtPct(b.sharePct)} · ${fmtUsd(b.totalUsd)}`"
      />
    </div>

    <ul class="flex flex-wrap gap-x-4 gap-y-1.5 mt-2.5 text-[11px] text-carbon-2 tabular-nums">
      <li
        v-for="b in bands"
        :key="b.key"
        class="flex items-center gap-1.5"
        :data-testid="`concentration-cohort-${b.key}`"
      >
        <span
          class="inline-block w-2 h-2 rounded-sm shrink-0"
          :style="{ background: b.colour }"
          aria-hidden="true"
        />
        <span>
          {{ b.label }} · {{ b.count }} {{ b.count === 1 ? 'person' : 'people' }} ·
          {{ fmtPct(b.sharePct) }} · {{ fmtUsd(b.totalUsd) }}
        </span>
      </li>
    </ul>
  </UiCard>
</template>
