<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import ModelSplitPanel from '../ModelSplitPanel.vue'
import { chargebackScopeClause } from '#shared/reports/types'
import type { AcrossDriversResp } from './across-view-types'

const props = defineProps<{
  models: AcrossDriversResp | null
  monthNote?: string | null
}>()

const isBilled = computed(() => props.models?.measureLanes?.rows === 'billed')
const scopeClause = computed(() => chargebackScopeClause(props.models?.chargebackCoverage))
const caption = computed(() =>
  isBilled.value
    ? `By billed spend, per the provider${scopeClause.value ? ` · ${scopeClause.value}` : ''}`
    : 'By attributed usage',
)
const gaps = computed(() => props.models?.chargebackCoverage?.gaps ?? [])
</script>

<template>
  <UiCard data-testid="across-top-models">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Top models</div>
      <div class="text-[11px] text-carbon-3" data-testid="across-top-models-lane">{{ caption }}</div>
    </div>
    <p
      v-if="monthNote"
      class="text-[11px] text-brand-heart bg-brand-hunger-lite rounded-md px-2.5 py-1 mb-3 inline-block"
    >
      {{ monthNote }}
    </p>

    <div
      v-if="gaps.length"
      class="mb-3 rounded-md border border-calm-2 bg-calm-1/50 px-3 py-2"
      data-testid="across-top-models-gaps"
      role="note"
    >
      <p v-for="(g, i) in gaps" :key="i" class="text-[11px] leading-snug text-carbon-2">
        {{ g.reason }}
      </p>
    </div>

    <ModelSplitPanel
      :rows="models ? models.rows : null"
      :denominator-usd="models?.headlineUsd ?? null"
      :lane="models?.measureLanes?.rows ?? 'attributed'"
      :billed-lane="models?.billedLane"
      :top-n="8"
    />
  </UiCard>
</template>
