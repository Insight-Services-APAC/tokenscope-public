<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { WorkItemDetail } from '#shared/work/report'
import { MODEL_TIER_LABELS } from '#shared/reports/types'
import { floorAmount } from '../usage/tool-amount'
import { modelTierColor } from '../../composables/useChartScale'
import WorkItemTrend from './WorkItemTrend.vue'

const props = defineProps<{
  base: string
  item: string
  windowQuery: Record<string, string | undefined>
}>()

const detail = ref<WorkItemDetail | null>(null)
const state = ref<'loading' | 'error' | 'ready'>('loading')

// why(invariant): only the newest request may write, so a slow answer for the previous window never shows under the new one.
let latest = 0
async function load() {
  const mine = ++latest
  state.value = 'loading'
  try {
    const got = await $fetch<WorkItemDetail>(`${props.base}/work-items/item`, {
      query: { ...props.windowQuery, item: props.item },
    })
    if (mine !== latest) return
    detail.value = got
    state.value = 'ready'
  } catch {
    if (mine !== latest) return
    state.value = 'error'
  }
}
onMounted(load)
watch(() => [props.base, props.item, JSON.stringify(props.windowQuery)], () => void load())
</script>

<template>
  <div class="px-3 py-3 bg-calm-1 rounded-md" data-testid="work-item-detail">
    <p v-if="state === 'loading'" class="text-[13px] text-carbon-2" role="status">Loading this work item.</p>
    <p v-else-if="state === 'error' || !detail" class="text-[13px] text-rag-amber font-semibold" role="alert">
      This work item could not be read.
      <button type="button" class="underline font-semibold" data-testid="work-item-detail-retry" @click="load">Try again</button>
    </p>
    <div v-else class="grid gap-4 md:grid-cols-2">
      <section aria-label="Spend by activity and use case">
        <h4 class="text-[12px] font-bold uppercase tracking-[1px] text-carbon-3 mb-1">By activity and use case</h4>
        <table class="w-full text-[13px]" data-testid="work-item-by-use-case">
          <tbody>
            <tr v-for="u in detail.by_use_case" :key="`${u.activity}|${u.use_case}`">
              <th scope="row" class="text-left font-normal py-0.5">{{ u.activity }}, {{ u.use_case }}</th>
              <td class="text-right tabular-nums">{{ floorAmount(u.cost_usd, !!detail.unpriced) }}</td>
            </tr>
          </tbody>
        </table>
      </section>
      <section aria-label="Spend by harness">
        <h4 class="text-[12px] font-bold uppercase tracking-[1px] text-carbon-3 mb-1">By harness</h4>
        <table class="w-full text-[13px]" data-testid="work-item-by-harness">
          <tbody>
            <tr v-for="h in detail.by_harness" :key="h.harness">
              <th scope="row" class="text-left font-normal py-0.5">{{ h.harness }}</th>
              <td class="text-right tabular-nums">{{ floorAmount(h.cost_usd, !!detail.unpriced) }}</td>
            </tr>
          </tbody>
        </table>
      </section>
      <section aria-label="Spend by model">
        <h4 class="text-[12px] font-bold uppercase tracking-[1px] text-carbon-3 mb-1">By model</h4>
        <table class="w-full text-[13px]" data-testid="work-item-by-model">
          <tbody>
            <tr v-for="m in detail.by_model" :key="m.model">
              <th scope="row" class="text-left font-normal py-0.5">
                <span class="inline-block w-2 h-2 rounded-sm mr-1.5" :style="{ background: modelTierColor(m.tier) }" aria-hidden="true" />
                {{ m.model }}<span class="text-carbon-3">, {{ MODEL_TIER_LABELS[m.tier] }}</span>
              </th>
              <td class="text-right tabular-nums">{{ floorAmount(m.cost_usd, !!detail.unpriced) }}</td>
            </tr>
          </tbody>
        </table>
      </section>
      <section aria-label="Weekly spend">
        <h4 class="text-[12px] font-bold uppercase tracking-[1px] text-carbon-3 mb-1">Week by week</h4>
        <WorkItemTrend v-if="detail.weeks.length" :weeks="detail.weeks" />
        <p v-else class="text-[13px] text-carbon-2" data-testid="work-item-no-weeks">{{ detail.unpriced ? 'No weekly trend, because some usage has no price.' : 'No settled days yet.' }}</p>
      </section>
    </div>
  </div>
</template>
