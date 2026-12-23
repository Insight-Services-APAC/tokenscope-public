<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../ui/Card.vue'
import UiBadge from '../../ui/Badge.vue'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import { chargeText, sumCharges, type Gap } from '../charge-text'
import type { ReportLane } from '../../../composables/useReportState'
import type { AcrossRegionCard, AcrossChargebackRegion } from './across-view-types'

const props = defineProps<{
  cards: AcrossRegionCard[]
  chargebackRows: AcrossChargebackRegion[]
  lane: ReportLane
  // why(invariant): the server's word that the company's charge is known, though a region's may not be.
  totalComplete?: boolean
}>()

const emit = defineEmits<{ select: [regionId: string | null] }>()

const isChargeback = computed(() => props.lane === 'chargeback')

interface Row {
  regionId: string | null
  label: string
  usd: number | null
  incomplete?: Gap
  people: number | null
}

const rows = computed<Row[]>(() =>
  isChargeback.value
    ? [...props.chargebackRows]
        .map((r) => ({ regionId: r.regionId, label: r.label, usd: r.chargeableUsd, incomplete: r.chargeIncomplete, people: null }))
        .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0))
    : [...props.cards]
        .map((c) => ({
          regionId: c.regionId,
          label: c.displayName,
          usd: c.genuineUsd,
          people: c.activeUsers,
        }))
        .sort((a, b) => b.usd - a.usd),
)

const total = computed(() => sumCharges(rows.value))
// why(invariant): a share is not known when the total or the region's own amount is not.
function shareText(r: Row): string {
  if (r.usd === null || r.incomplete || (total.value.incomplete && !props.totalComplete)) return 'Unknown'
  const usd = total.value.usd ?? 0
  return fmtPct(usd > 0 ? (r.usd ?? 0) / usd : 0)
}

const valueHeading = computed(() => (isChargeback.value ? 'Chargeback' : 'Attributed usage'))
</script>

<template>
  <UiCard data-testid="across-region-rank">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Regions</div>
      <div class="text-[11px] text-carbon-3" data-testid="across-region-rank-lane">
        {{ isChargeback ? 'Chargeback by region · sums to chargeable' : 'Attributed usage by region · sums to attributed usage' }}
      </div>
    </div>
    <div class="text-[11px] text-carbon-3 mb-3">Select a region to drill into its regional report.</div>

    <table class="w-full text-sm">
      <thead>
        <tr class="text-[11px] uppercase tracking-wide text-carbon-3 border-b border-calm-2">
          <th scope="col" class="text-left font-semibold py-2">Region</th>
          <th v-if="!isChargeback" scope="col" class="text-right font-semibold py-2 w-[90px]">People</th>
          <th scope="col" class="text-right font-semibold py-2" data-testid="across-region-value-col">
            {{ valueHeading }}
          </th>
          <th scope="col" class="text-right font-semibold py-2 w-[80px]">Share</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="r in rows"
          :key="r.regionId ?? '__unassigned'"
          class="border-b border-calm-1 last:border-0 hover:bg-calm-1/40"
          :data-testid="`across-region-row-${r.regionId ?? 'unassigned'}`"
        >
          <td class="py-2.5">
            <button
              v-if="r.regionId"
              type="button"
              class="font-medium text-left text-carbon-1 hover:text-brand-harmony hover:underline"
              data-testid="across-region-drill"
              @click="emit('select', r.regionId)"
            >{{ r.label }}</button>
            <span v-else class="font-medium text-carbon-2">{{ r.label }}</span>
            <UiBadge v-if="!r.regionId" kind="rag-amber" class="ml-2 align-middle">No region</UiBadge>
          </td>
          <td v-if="!isChargeback" class="py-2.5 text-right tabular-nums text-carbon-2">
            {{ r.people }}
          </td>
          <td class="py-2.5 text-right tabular-nums text-carbon-1">{{ isChargeback ? chargeText(r.usd, r.incomplete) : fmtUsd(r.usd) }}</td>
          <td class="py-2.5 text-right tabular-nums text-carbon-2">{{ shareText(r) }}</td>
        </tr>
        <tr v-if="!rows.length">
          <td
            :colspan="isChargeback ? 3 : 4"
            class="py-8 text-center text-carbon-3 text-sm"
            data-testid="across-region-empty"
          >No region carries spend in this period.</td>
        </tr>
      </tbody>
    </table>
  </UiCard>
</template>
