<script setup lang="ts">
import { computed } from 'vue'
import { WINDOW_TO_MONTH } from '#shared/finops/levers'
import { WORK_COPY, type MoneyByWorkBody } from '#shared/finops/work-kinds'
import { formatPct, usdWhole, usdWholeOrFloor } from '../../utils/finops-format'

const props = defineProps<{ money: MoneyByWorkBody; leverSpendUsd: number }>()

const rows = computed(() =>
  props.money.rows.map((r) => ({
    ...r,
    copy: WORK_COPY[r.key],
    share: props.money.usd > 0 ? r.usd / props.money.usd : 0,
    amount: usdWholeOrFloor(r.usd * WINDOW_TO_MONTH, r.lower_bound),
  })),
)
const total = computed(() => usdWholeOrFloor(props.money.usd * WINDOW_TO_MONTH, props.money.lower_bound))
const nonePriced = computed(() => props.money.lower_bound === true && total.value === 'Unknown')
</script>

<template>
  <UiCard class="mb-3" flush data-testid="finops-money">
    <div class="px-6 pt-5 pb-2">
      <h2 class="text-lg font-bold text-carbon m-0">Where the money goes</h2>
      <p class="text-sm text-carbon-2 m-0 mt-1">
        <template v-if="nonePriced">The usage in this window has no price yet, so its cost is unknown.</template>
        <template v-else-if="money.lower_bound">Spend is <strong class="text-carbon">{{ total }}</strong> a month across every connected tool. Some usage has no price yet, so it is not in this total.</template>
        <template v-else>About <strong class="text-carbon">{{ total }}</strong> a month across every connected tool.</template>
        The practice savings below are worked out from the {{ usdWhole(leverSpendUsd * WINDOW_TO_MONTH) }} a month measured in coding sessions.
      </p>
    </div>
    <div v-if="rows.length" class="relative overflow-x-auto">
      <table class="w-full text-sm">
        <caption class="sr-only">Spend by kind of work, a month</caption>
        <thead>
          <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
            <th scope="col" class="px-6 py-2 font-bold">Kind of work</th>
            <th scope="col" class="px-3 py-2 font-bold text-right whitespace-nowrap">$ a month</th>
            <th scope="col" class="px-3 py-2 font-bold w-[18%]">{{ money.lower_bound ? 'Share of priced spend' : 'Share' }}</th>
            <th scope="col" class="px-3 py-2 font-bold text-right">People</th>
            <th scope="col" class="px-6 py-2 font-bold">What to do</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in rows" :key="r.key" class="border-t border-calm-2 align-top" :data-testid="`finops-money-${r.key}`">
            <th scope="row" class="px-6 py-3 text-left font-semibold text-carbon">
              {{ r.copy.name }}
              <span class="block text-xs font-normal text-carbon-2">{{ r.copy.tools }}</span>
            </th>
            <td class="px-3 py-3 text-right tabular-nums">{{ r.amount }}</td>
            <td class="px-3 py-3">
              <span class="tabular-nums">{{ r.amount === 'Unknown' ? 'Unknown' : formatPct(r.share) }}</span>
              <span v-if="r.amount !== 'Unknown'" class="block mt-1.5 h-2 min-w-20 rounded-full bg-calm-1/50" aria-hidden="true">
                <span class="block h-full rounded-full" :class="r.key === 'unsplit' ? 'bg-calm' : 'bg-brand-harmony'" :style="{ width: `${Math.min(100, Math.max(0, r.share * 100))}%` }" />
              </span>
            </td>
            <td class="px-3 py-3 text-right tabular-nums">{{ r.people }}</td>
            <td class="px-6 py-3 text-carbon-2 min-w-[260px]">
              {{ r.copy.advice }}
              <a v-if="r.copy.link" :href="r.copy.link.href" target="_blank" rel="noopener" class="text-brand-harmony underline">{{ r.copy.link.label }}</a>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">No spend in the window.</p>
    <p v-if="rows.length" class="px-6 py-3 text-xs text-carbon-2 m-0 border-t border-calm-2">One person can be in more than one row, so the people do not add up.</p>
  </UiCard>
</template>
