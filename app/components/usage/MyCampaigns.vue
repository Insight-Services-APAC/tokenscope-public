<script setup lang="ts">
import { computed } from 'vue'
import { MEASURE_LABELS, type MyCampaignCard } from '#shared/finops/campaigns'
import { useMyCampaigns } from './use-advice'
import { formatDay } from '../../utils/finops-format'
import { formatMeasure, progressText, targetGoal } from '../../utils/finops-campaign'

const { data, error, refresh } = useMyCampaigns()
const campaigns = computed(() => data.value?.campaigns ?? [])

function groupLine(c: MyCampaignCard): string | null {
  if (!c.group) return null
  const { baseline, latest } = c.group
  if (baseline === null && latest === null) return null
  if (latest === null) return `${formatMeasure(c.measure, baseline)} in the 8 weeks before the start`
  return `${formatMeasure(c.measure, baseline)} before the start, ${formatMeasure(c.measure, latest)} on ${formatDay(c.group.latestDay)}`
}

function withheldLine(c: MyCampaignCard): string {
  if (c.groupWithheld === 'under-five') return 'Group figures are shown for five people or more.'
  if (c.groupWithheld === 'no-result') return "Figures appear after the first night's result."
  return 'No group figures to show yet.'
}
</script>

<template>
  <UiAuxFetchError v-if="error" :error="error" label="your campaigns" testid="my-campaigns-error" @retry="refresh" />
  <UiCard v-else-if="campaigns.length" accent="harmony" data-testid="my-campaigns">
    <UiEyebrow>Campaigns you're part of</UiEyebrow>
    <p class="text-[11px] text-carbon-3 mt-0.5 mb-3">Your organisation's FinOps team is asking your group to try these. Figures are for the whole group, never for one person.</p>
    <div class="space-y-3">
      <div v-for="c in campaigns" :key="c.id" class="rounded-lg border border-calm-2 bg-white/70 px-4 py-3" :data-testid="`my-campaign-${c.id}`">
        <p class="text-sm font-semibold text-carbon m-0">{{ c.name }}</p>
        <p class="text-[12px] text-carbon-2 m-0 mt-0.5">{{ c.ask }}</p>
        <p class="text-[11px] text-carbon-3 m-0 mt-1">
          {{ c.audienceLabel }} · {{ c.leverName }} · {{ progressText(c.dayIndex, c.startDay) }}
        </p>
        <p class="text-[12px] text-carbon m-0 mt-1.5">
          <span class="font-semibold">{{ MEASURE_LABELS[c.measure] }}</span>, aiming for {{ targetGoal(c.measure, c.target) }}
        </p>
        <p v-if="groupLine(c)" class="text-[12px] text-carbon-2 m-0 mt-0.5 tabular-nums" :data-testid="`my-campaign-group-${c.id}`">The group: {{ groupLine(c) }}.</p>
        <p v-else class="text-[12px] text-carbon-2 m-0 mt-0.5" :data-testid="`my-campaign-no-group-${c.id}`">{{ withheldLine(c) }}</p>
        <p v-if="c.nextCheckpoint" class="text-[11px] text-carbon-3 m-0 mt-1">Next checkpoint: day {{ c.nextCheckpoint.day }}, {{ formatDay(c.nextCheckpoint.date) }}.</p>
        <p v-else class="text-[11px] text-carbon-3 m-0 mt-1">Every checkpoint is reached. Decision date: {{ formatDay(c.decisionDay) }}.</p>
      </div>
    </div>
  </UiCard>
</template>
