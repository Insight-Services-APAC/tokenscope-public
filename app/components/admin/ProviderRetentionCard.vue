<script setup lang="ts">
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
export interface ProviderRetentionMonthRow {
  month: string
  status: 'retired' | 'ready' | 'refused' | 'not-checked'
  reason: string | null
  checkedAt: string | null
}

export interface ProviderRetentionData {
  enabled: boolean
  retentionMonths: number
  archivedThrough: string | null
  months: ProviderRetentionMonthRow[]
  lateArrivals: { source: string; date: string; provider: string; firstSeenAt: string; lastSeenAt: string; passes: number }[]
}

const { timeZone } = useViewerZone()
const checkedAtWords = (iso: string): string => fmtInstant(iso, timeZone.value, { seconds: true })

withDefaults(defineProps<{ data: ProviderRetentionData; checking?: boolean }>(), { checking: false })
defineEmits<{ check: [] }>()

const WORDS: Record<ProviderRetentionMonthRow['status'], string> = {
  retired: 'Retired',
  ready: 'Ready',
  refused: 'Not ready',
  'not-checked': 'Not checked yet',
}
</script>

<template>
  <div class="flex flex-col gap-3" data-testid="admin-provider-retention">
    <p class="text-xs text-carbon-3 max-w-2xl" data-testid="provider-retention-intro">
      Model and person detail of provider data is kept for {{ data.retentionMonths }} months. The archiver is
      <strong>{{ data.enabled ? 'on' : 'off' }}</strong>
      <span v-if="!data.enabled"> (retiring ready months is switched on in the deployment settings: see Background Workers in the TokenScope guide)</span>.
      A month is ready when every report that reads provider data returns the same figures without it. Totals by
      Business Unit, region and provider never change.
    </p>
    <div class="flex flex-wrap items-center gap-3">
      <button
        type="button"
        class="text-xs font-semibold px-3 py-1.5 rounded border border-calm-2 text-carbon hover:bg-calm-1 disabled:opacity-50"
        :disabled="checking"
        data-testid="provider-retention-check"
        @click="$emit('check')"
      >
        {{ checking ? 'Checking…' : 'Check months now' }}
      </button>
      <span class="text-xs text-carbon-3">A dry run that retires nothing. Each check records a few months as ready or why not, the months checked longest ago first.</span>
    </div>
    <p v-if="!data.months.length" class="text-sm text-carbon-3 italic" data-testid="provider-retention-empty">
      No month is older than {{ data.retentionMonths }} months yet.
    </p>
    <ul v-else class="divide-y divide-calm-2" data-testid="provider-retention-months">
      <li
        v-for="m in data.months"
        :key="m.month"
        class="py-1.5 flex items-start gap-3 text-sm"
        :data-testid="`provider-retention-${m.month}`"
      >
        <span class="font-mono w-20 shrink-0">{{ m.month.slice(0, 7) }}</span>
        <UiBadge :kind="m.status === 'refused' ? 'hunger' : m.status === 'not-checked' ? 'vision' : 'harmony'">
          {{ WORDS[m.status] }}
        </UiBadge>
        <span v-if="m.reason" class="text-carbon-3">{{ m.reason }}</span>
        <span v-if="m.checkedAt && m.status !== 'retired'" class="ml-auto shrink-0 text-xs text-carbon-3" data-testid="provider-retention-checked-at">
          checked {{ checkedAtWords(m.checkedAt) }}
        </span>
      </li>
    </ul>
    <div v-if="data.lateArrivals.length" data-testid="provider-retention-late">
      <h3 class="text-sm font-bold text-carbon">Arrived after archive</h3>
      <p class="text-xs text-carbon-3 max-w-2xl">
        The provider sent data for a day that is already archived. It was logged and not applied.
      </p>
      <ul class="divide-y divide-calm-2">
        <li v-for="l in data.lateArrivals" :key="`${l.source}-${l.date}`" class="py-1 text-xs">
          <span class="font-mono">{{ l.date }}</span> · {{ l.provider }} · {{ l.source }} · seen {{ l.passes }}
          {{ l.passes === 1 ? 'time' : 'times' }}, last {{ l.lastSeenAt.slice(0, 10) }}
        </li>
      </ul>
    </div>
  </div>
</template>
