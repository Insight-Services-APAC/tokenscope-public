<script setup lang="ts">
import UiCard from '../../ui/Card.vue'
import ExportCsvButton from '../ExportCsvButton.vue'
import type { ExportParams } from '../export-url'
import { fmtUsd, fmtInstant } from '../../../composables/useFormat'
import { chargeText } from '../charge-text'
import { useViewerZone } from '../../../composables/useViewerZone'
import type { FinanceChangedSinceRecorded } from '../finance-report-types'

defineProps<{ changed: FinanceChangedSinceRecorded; exportParams?: ExportParams; exportFilename?: string }>()

const { timeZone } = useViewerZone()

function signed(n: number | null): string {
  if (n === null) return 'Unknown'
  return `${n > 0 ? '+' : n < 0 ? '-' : ''}${fmtUsd(Math.abs(n))}`
}
</script>

<template>
  <UiCard data-testid="finance-changed-since-recorded">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Changed since recorded</div>
      <div class="text-[11px] text-carbon-3" data-testid="finance-changed-total">
        {{ changed.units.length }} {{ changed.units.length === 1 ? 'Business Unit' : 'Business Units' }} moved · net chargeable {{ signed(changed.totalDiffUsd) }}
      </div>
    </div>
    <p class="text-[11px] text-carbon-3 leading-snug mb-3 max-w-2xl" data-testid="finance-changed-when">
      This month was recorded {{ fmtInstant(changed.recordedAt, timeZone) }}.
      <template v-if="changed.lastLandedAt">
        Provider data has landed since, most recently {{ fmtInstant(changed.lastLandedAt, timeZone) }}.
      </template>
      <template v-else>
        The figures below compare the record with the month as it reads now.
      </template>
    </p>

    <div class="overflow-x-auto">
      <table class="w-full text-[12px]">
        <thead>
          <tr class="text-left text-carbon-3 text-[11px]">
            <th scope="col" class="py-1 pr-3 font-medium">Business Unit</th>
            <th scope="col" class="py-1 px-3 font-medium text-right">Recorded</th>
            <th scope="col" class="py-1 px-3 font-medium text-right">Now</th>
            <th scope="col" class="py-1 pl-3 font-medium text-right">Change</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="u in changed.units"
            :key="u.couId ?? 'unallocated'"
            class="border-t border-calm-1 align-top"
            data-testid="finance-changed-row"
          >
            <th scope="row" class="py-1.5 pr-3 text-left font-medium text-carbon-1">
              {{ u.displayName }}
              <span v-if="u.lanes.length" class="block text-[11px] font-normal text-carbon-3">
                <span v-for="(l, i) in u.lanes" :key="l.lane" data-testid="finance-changed-lane">{{ i ? ' · ' : '' }}{{ l.label }} {{ signed(l.diffUsd) }}</span>
              </span>
              <span v-if="u.chargeIncomplete" class="block text-[11px] font-normal text-carbon-2" data-testid="finance-changed-incomplete">OpenAI gave no price for part of this, so the change covers only the priced part.</span>
            </th>
            <td class="py-1.5 px-3 text-right tabular-nums text-carbon-2">{{ chargeText(u.thenUsd, u.chargeIncomplete) }}</td>
            <td class="py-1.5 px-3 text-right tabular-nums text-carbon-2">{{ chargeText(u.nowUsd, u.chargeIncomplete) }}</td>
            <td class="py-1.5 pl-3 text-right tabular-nums font-semibold text-carbon-1">{{ signed(u.diffUsd) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="exportParams && exportFilename" class="flex justify-end pt-2 print:hidden" data-testid="finance-changed-export">
      <ExportCsvButton endpoint="/api/v1/reports/export" :params="exportParams" :filename="exportFilename" />
    </div>
  </UiCard>
</template>
