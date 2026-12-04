<script setup lang="ts">
import PreviewBadge from './PreviewBadge.vue'
import { useM365 } from '../../composables/useM365'
import { useRefreshOnVisible } from '../../composables/useRefreshOnVisible'
import { formatCredits, type M365SummaryBody } from './types'

const { data, absent, ready, refresh } = useM365<M365SummaryBody>('/api/v1/m365/summary')
useRefreshOnVisible(refresh)
</script>

<template>
  <p v-if="!absent && ready && data && data.connected" class="-mt-2 mb-4 text-[12.5px] text-carbon-2 flex flex-wrap items-center gap-2" data-testid="m365-home-line">
    <span class="inline-block w-2 h-2 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
    <span>Plus Microsoft 365 Copilot: {{ formatCredits(data.serviceCredits) }}, whole company<template v-if="data.missingDays">, {{ data.missingDays }} day{{ data.missingDays === 1 ? '' : 's' }} not reported yet</template>.</span>
    <PreviewBadge />
  </p>
</template>
