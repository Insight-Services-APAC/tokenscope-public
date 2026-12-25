<script setup lang="ts">
import { computed, ref } from 'vue'
import KitAtLeast from '../kit/KitAtLeast.vue'
import KitBudgetBar from '../kit/KitBudgetBar.vue'
import KitCard from '../kit/KitCard.vue'
import { kitFloorUsd, kitUsd } from '../kit/format'
import { OVER_ALLOWANCE_NOTHING_TO_DO, overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import type { HomeTotal } from './home-total'
import type { HomeUsage } from './types'
import type { RealCost } from '#shared/schemas/my-month'

const props = defineProps<{ usage: HomeUsage; total: HomeTotal; month: string; forecast: number | null }>()

const budget = computed(() => Number(props.usage.headline.quota?.total_usd ?? 0) || null)
const nothingYet = computed(() => props.total.shown === 0 && !props.total.unpriced)

const real = computed(() => (props.usage.real_cost?.differs ? props.usage.real_cost : null))

// why(perf): the make-up is its own read, made only when the person points at the line.
const makeUp = ref<RealCost['licences'] | 'loading' | 'failed' | null>(null)
const showing = ref(false)
async function open() {
  showing.value = true
  if (makeUp.value && makeUp.value !== 'failed') return
  makeUp.value = 'loading'
  try {
    makeUp.value = (await $fetch<RealCost>('/api/v1/me/real-cost', { query: { month: props.usage.headline.month } })).licences
  } catch {
    makeUp.value = 'failed'
  }
}
const money = (usd: string | null) => (usd === null ? 'not known' : kitUsd(Number(usd)))

const cap = computed(() => Number(props.usage.unallocated.soft_cap_usd ?? 0))
const off = computed(() => Number(props.usage.unallocated.at_least_usd ?? props.usage.unallocated.total_cost_usd))
const offFloor = computed(() => props.usage.unallocated.at_least_usd !== undefined)
const offShare = computed(() => (!props.total.short && !offFloor.value && props.total.usd > 0 ? `${Math.round((Number(props.usage.unallocated.total_cost_usd) / props.total.usd) * 100)}% of my use` : undefined))
</script>

<template>
  <div class="flex min-w-0 flex-col gap-4">
    <KitCard data-testid="my-budget">
      <h2 class="mb-1 text-[15px] font-bold text-carbon">
        {{ budget === null ? 'My use' : 'My budget' }}, {{ month }}
        <span v-if="real" class="text-[13px] font-medium text-carbon-3">at full price</span>
      </h2>
      <p v-if="nothingYet" class="py-2 text-carbon-3" data-testid="nothing-yet">Nothing recorded in {{ month }} yet.</p>
      <KitBudgetBar v-else :used="total.shown" :budget="budget" :forecast="forecast" :at-least="total.atLeast" data-mtd-scalar="usage" />
      <div v-if="real" class="relative mt-3" @mouseenter="open" @mouseleave="showing = false" @focusin="open" @focusout="showing = false" @keydown.esc="showing = false">
        <NuxtLink to="/usage?view=cost" class="flex flex-wrap items-baseline gap-x-2 rounded-lg bg-real-cost-bg px-3 py-2 hover:underline" data-testid="real-cost">
          <span>What it really cost</span>
          <b class="text-real-cost"><template v-if="real.at_least && Number(real.total_usd) <= 0">Unknown</template><template v-else>{{ real.at_least ? kitFloorUsd(Number(real.total_usd)) : kitUsd(Number(real.total_usd)) }}<KitAtLeast v-if="real.at_least" /></template></b>
          <span class="ml-auto font-bold text-brand-harmony" aria-hidden="true">›</span>
        </NuxtLink>
        <div v-if="showing" class="absolute inset-x-0 top-full z-20 rounded-lg border border-rule bg-white px-3 py-2 text-[13px] text-carbon shadow-lg" role="status" data-testid="real-cost-make-up">
          <p v-if="makeUp === 'loading'" class="text-carbon-3">Loading</p>
          <p v-else-if="makeUp === 'failed'">Couldn't read what it is made of.</p>
          <ul v-else-if="makeUp">
            <li v-for="l in makeUp" :key="l.key" class="flex justify-between gap-3 py-0.5">
              <span>{{ l.label }}<span class="block text-carbon-3">{{ l.how }}</span></span>
              <b class="whitespace-nowrap">{{ money(l.cost_usd) }}</b>
            </li>
          </ul>
        </div>
      </div>
    </KitCard>

    <KitCard data-testid="without-project">
      <div :title="cap > 0 ? 'Allowance: what I can use without a project each month. Going over blocks nothing.' : undefined">
        <KitBudgetBar
          v-if="cap > 0 && !offFloor"
          small
          heading="Without a project"
          :used="off"
          :at-least="total.late && off > 0"
          :budget="cap"
          budget-label="Allowance"
          :note="offShare"
        />
        <h2 v-else class="mb-1 text-[15px] font-bold text-carbon">Without a project</h2>
        <p v-if="!(cap > 0 && !offFloor)" class="text-xl font-bold">
          <template v-if="offFloor && off <= 0">No price yet</template>
          <template v-else>{{ offFloor ? kitFloorUsd(off) : kitUsd(off) }}<KitAtLeast v-if="offFloor" /></template>
          <span v-if="cap > 0" class="ml-2 text-sm font-medium text-carbon-3">allowance {{ kitUsd(cap) }}</span>
        </p>
        <p v-if="overAllowanceNothingToDo(usage.allowance_ask)" class="mt-2 text-[13px] text-carbon-2" data-testid="over-allowance-quiet">
          {{ OVER_ALLOWANCE_NOTHING_TO_DO }}
        </p>
      </div>
    </KitCard>
  </div>
</template>
