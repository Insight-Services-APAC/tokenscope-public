<script setup lang="ts">
import { computed } from 'vue'
import { fmtUsd, fmtUtcDay } from '../../composables/useFormat'
import { leftFigure } from '#shared/usage/me-ai-budget'
import { shiftUtcDay, utcMonthEnd } from '#shared/reports/clock'
import type { ConsumptionResp } from './types'

// why(invariant): the quota is one figure for every tool and always the current month's, whatever window the page shows; the server works out what counts against it.
const props = defineProps<{ quota: ConsumptionResp['month']; month: string; unpriced?: boolean; late?: boolean }>()

const left = computed(() => leftFigure(Number(props.quota.quota_usd), Number(props.quota.quota_used_usd ?? 0)))
// why(invariant): usage with no price, or not yet received, leaves only a floor: it can show the quota is passed, never what is left of it.
const floor = computed(() => props.unpriced === true || props.late === true)
const leftUnknown = computed(() => floor.value && !(left.value && left.value.overUsd > 0))
const guide = computed(() => props.quota.quota_is_guide === true)
const assigned = computed(() => Number(props.quota.quota_assigned_usd ?? 0))
const resetsOn = computed(() => shiftUtcDay(utcMonthEnd(`${props.month}-01`), 1))
</script>

<template>
  <div v-if="left && quota.quota_used_usd !== undefined" class="text-[13px] text-carbon mb-3" data-testid="my-ai-quota">
    <p>
      This month:
      <template v-if="left.overUsd > 0">
        <span class="font-semibold" :class="guide ? '' : 'text-rag-red'">{{ floor ? 'at least ' : '' }}{{ fmtUsd(left.overUsd) }} over</span> your {{ fmtUsd(left.limitUsd) }}
      </template>
      <template v-else-if="leftUnknown">
        <span class="font-semibold">at least {{ fmtUsd(left.usedUsd) }} used</span> of your {{ fmtUsd(left.limitUsd) }}
      </template>
      <template v-else>
        <span class="font-semibold">{{ fmtUsd(left.leftUsd) }} left</span> of your {{ fmtUsd(left.limitUsd) }}
      </template>
      quota for all tools together (<template v-if="Number(quota.base_allowance_usd) > 0">{{ fmtUsd(quota.base_allowance_usd) }} allowance + </template>{{ fmtUsd(quota.allocation_usd) }} your share of project budgets).
    </p>
    <div v-if="!leftUnknown" class="h-1.5 rounded bg-calm-2 mt-1.5" role="progressbar" :aria-valuenow="left.pct" aria-valuemin="0" aria-valuemax="100" aria-label="Share of your quota used, all tools together">
      <div class="h-1.5 rounded bg-brand-harmony" :style="{ width: `${left.pct}%` }" />
    </div>
    <p class="text-[11.5px] text-carbon-3 mt-1">
      <template v-if="leftUnknown">{{ unpriced ? 'Some usage has no price yet' : "Some usage hasn't arrived yet" }}, so what is left isn't known</template><template v-else>{{ floor ? 'At least ' : '' }}{{ fmtUsd(left.usedUsd) }} used</template><template v-if="assigned > 0">, leaving out {{ fmtUsd(assigned) }} on assigned projects</template> · Resets {{ fmtUtcDay(resetsOn) }} (UTC)
    </p>
    <p v-if="guide" class="text-[11.5px] text-carbon-3 mt-1" data-testid="my-ai-even-share">A guide, not a limit: a budget nobody has split counts as an even share between its members, and one with no share set for you counts as nothing.</p>
  </div>
</template>
