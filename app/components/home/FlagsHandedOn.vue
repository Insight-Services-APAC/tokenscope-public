<script setup lang="ts">
import { clientMeta, fmtTimeAgo, fmtUsd } from '../../composables/useFormat'

export interface HandedOnFlag {
  id: string
  day: string
  tool: string
  over_usd: string
  status: 'waiting' | 'accepted' | 'flagged-wrong'
  escalated_at: string | null
  decided_at: string | null
  decided_by: string | null
}

defineProps<{ flags: HandedOnFlag[]; dayLabel: (day: string) => string }>()

function outcome(f: HandedOnFlag): string {
  if (f.status === 'waiting') return 'Waiting for an admin'
  if (f.status === 'accepted') return `${f.decided_by}: "It's all correct"`
  return `${f.decided_by}: "Flag as wrong" (one session excluded)`
}
</script>

<template>
  <UiCard v-if="flags.length" data-testid="flags-handed-on" class="mb-4">
    <UiEyebrow>Usage flags you escalated</UiEyebrow>
    <ul class="mt-3 divide-y divide-calm-2">
      <li
        v-for="f in flags"
        :key="f.id"
        class="flex items-center justify-between gap-3 py-2 text-sm flex-wrap"
        :data-testid="`flag-handed-on-${f.id}`"
      >
        <span class="text-carbon">
          <span class="font-bold">{{ dayLabel(f.day) }}</span>,
          {{ clientMeta(f.tool).name }}: {{ fmtUsd(f.over_usd) }} uncorroborated
        </span>
        <span
          class="text-[13px]"
          :class="f.status === 'waiting' ? 'text-carbon-3' : 'text-carbon-2 font-semibold'"
          :data-testid="`flag-handed-on-status-${f.id}`"
        >
          {{ outcome(f) }}<template v-if="f.decided_at">, {{ fmtTimeAgo(f.decided_at) }}</template>
        </span>
      </li>
    </ul>
  </UiCard>
</template>
