<script setup lang="ts">
import UiCard from '../../ui/Card.vue'
import { fmtUsd } from '../../../composables/useFormat'
import FinanceKpiTile from './FinanceKpiTile.vue'
import type { FinanceExemptGap } from '../finance-report-types'

defineProps<{
  gap: FinanceExemptGap
  copilotPending: boolean
}>()
</script>

<template>
  <UiCard data-testid="finance-exempt-gap">
    <div class="flex items-baseline justify-between gap-3 flex-wrap mb-1">
      <div class="text-sm font-semibold text-carbon-1">Exempt / non-chargeable gap</div>
      <div class="text-[11px] text-carbon-3">Indicative usage the bill does not charge · not showback</div>
    </div>
    <p class="text-[11px] text-carbon-3 leading-snug mb-4 max-w-2xl">
      Indicative usage minus what actually charges back.
    </p>

    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
      <FinanceKpiTile label="Indicative usage" :value="fmtUsd(gap.indicativeUsageUsd)" sub="attributed usage" />
      <FinanceKpiTile label="Chargeable" :value="fmtUsd(gap.chargebackUsd)" sub="charged back" />
      <FinanceKpiTile label="Gap" :value="fmtUsd(gap.gapUsd)" sub="usage the bill does not charge" />
    </div>

    <p
      v-if="copilotPending"
      class="mt-3 text-[11px] text-carbon-3 italic leading-snug"
      data-testid="finance-exempt-gap-copilot-caption"
    >
      Chargeable includes Copilot pooled net pending cutover ({{ fmtUsd(gap.copilotChargebackUsd) }}),
      held back from the per-Business Unit Chargeable column.
    </p>
  </UiCard>
</template>
