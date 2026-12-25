<script setup lang="ts">
import type { ProjectRow } from './model'
import TotalsFreshnessChip from '../TotalsFreshnessChip.vue'

defineProps<{ row: ProjectRow }>()
</script>

<template>
  <p v-if="row.card.totals_freshness" :data-testid="`totals-freshness-${row.card.code}`">
    <TotalsFreshnessChip :freshness="row.card.totals_freshness" show="text" />
  </p>
  <p v-if="row.card.dollars_incomplete" class="text-[11px] font-semibold text-rag-amber" :data-testid="`incomplete-${row.card.code}`">{{ row.card.dollars_incomplete }}</p>
</template>
