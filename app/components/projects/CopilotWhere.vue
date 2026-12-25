<script setup lang="ts">
import { fmtUsd } from '../../composables/useFormat'
import { monthLabel } from '../reporting/window-labels'

defineProps<{
  surfaces?: { surface: string; label: string; cost_usd: string }[] | null
  repositories?: { bound_repositories: number; lines: { month: string; repository: string | null; cost_usd: string }[] } | null
}>()
</script>

<template>
  <div v-if="surfaces?.length || repositories?.lines.length" class="grid gap-4 md:grid-cols-2">
    <UiCard v-if="surfaces?.length" data-testid="copilot-surfaces">
      <h2 class="text-[15px] font-bold text-carbon">Copilot by surface</h2>
      <ul class="list-none p-0 m-0 mt-1 divide-y divide-calm-2 text-sm">
        <li v-for="s in surfaces" :key="s.surface" class="flex justify-between gap-3 py-1.5 text-carbon" :data-testid="`copilot-surface-${s.surface}`">
          <span>{{ s.label }}</span>
          <span class="font-bold tabular-nums">{{ fmtUsd(s.cost_usd) }}</span>
        </li>
      </ul>
    </UiCard>
    <UiCard v-if="repositories?.lines.length" data-testid="copilot-by-repository">
      <h2 class="text-[15px] font-bold text-carbon">Copilot by repository</h2>
      <p class="text-[12px] text-carbon-3" data-testid="copilot-by-repository-note">From GitHub's monthly bill. Not added to this project's total.</p>
      <ul class="list-none p-0 m-0 mt-1 divide-y divide-calm-2 text-sm">
        <li v-for="l in repositories.lines" :key="`${l.month}|${l.repository}`" class="flex justify-between gap-3 py-1.5 text-carbon" data-testid="copilot-by-repository-line">
          <span class="min-w-0 break-words">{{ l.repository ?? 'All repositories' }} <span class="text-carbon-3">{{ monthLabel(l.month.slice(0, 7)) }}</span></span>
          <span class="font-bold tabular-nums">{{ fmtUsd(l.cost_usd) }}</span>
        </li>
      </ul>
    </UiCard>
  </div>
</template>
