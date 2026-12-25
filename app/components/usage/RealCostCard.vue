<script setup lang="ts">
import { computed } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitCard from '../kit/KitCard.vue'
import { kitFloorUsd, kitUsd } from '../kit/format'
import type { RealCost } from '#shared/schemas/my-month'

const props = defineProps<{ cost: RealCost }>()
const max = computed(() => Math.max(0.01, ...props.cost.licences.map((l) => Number(l.full_price_usd ?? 0)), ...props.cost.licences.map((l) => Number(l.cost_usd ?? 0))))
const width = (usd: string | null) => (usd === null || Number(usd) <= 0 ? '0%' : `${Math.max(0.6, (Number(usd) / max.value) * 100)}%`)
</script>

<template>
  <KitCard title="What it cost">
    <p class="text-[34px] font-extrabold leading-tight tabular-nums" data-testid="real-total"><template v-if="cost.at_least && Number(cost.total_usd) <= 0">Unknown</template><template v-else>{{ cost.at_least ? kitFloorUsd(Number(cost.total_usd)) : kitUsd(Number(cost.total_usd)) }}<KitAtLeast v-if="cost.at_least" /></template></p>
    <p class="text-[13px] text-carbon-3">Flat plans {{ kitUsd(Number(cost.flat_usd)) }}, charged for my use {{ kitUsd(Number(cost.charged_usd)) }}</p>
    <ul class="mt-2 divide-y divide-calm-2">
      <li v-for="l in cost.licences" :key="l.key" class="grid grid-cols-1 items-center gap-x-4 gap-y-1 py-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_13rem]" :data-testid="`licence-${l.key}`">
        <div class="min-w-0"><b class="font-semibold">{{ l.label }}</b> <span class="text-[13px] text-carbon-3">{{ l.how }}</span></div>
        <div aria-hidden="true">
          <span class="block h-2 rounded-sm bg-use-soft" :style="{ width: width(l.full_price_usd) }" />
          <span class="mt-0.5 block h-2 rounded-sm bg-real-cost" :style="{ width: width(l.cost_usd) }" />
        </div>
        <div class="text-right tabular-nums">
          <span v-if="l.full_price_usd !== null" class="text-carbon-3">{{ kitUsd(Number(l.full_price_usd)) }} at full price, </span>
          <b class="font-semibold">{{ l.cost_usd === null || l.state === 'unknown' ? 'cost not known' : kitUsd(Number(l.cost_usd)) }}</b>
        </div>
      </li>
    </ul>
    <p v-if="cost.projects.length" class="mt-2 text-[13px]">Charged by project: <span v-for="(p, i) in cost.projects" :key="p.code">{{ i ? ', ' : '' }}{{ p.name }} <b>{{ kitUsd(Number(p.usd)) }}</b></span></p>
  </KitCard>
</template>
