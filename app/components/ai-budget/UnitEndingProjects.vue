<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { dayMonth, usd0 } from '#shared/ai-budget/unit-opening'
import { ENDING_DAYS, endingLead, followsText, type UnitEnding } from '#shared/ai-budget/unit-project-path'

const props = defineProps<{ unitId: string }>()
const data = ref<UnitEnding | null>(null)
const failed = ref(false)
let seq = 0

// why(invariant): the panel is drawn only for a whole response with at least one project; loading, an empty answer, a 403 or a 404 draw nothing, and a failure draws one line.
function whole(r: unknown): r is UnitEnding {
  const e = r as Partial<UnitEnding> | null
  return !!e && Array.isArray(e.projects) && typeof e.totalMonthlyUsd === 'number' && typeof e.totalPeople === 'number'
}

async function load(): Promise<void> {
  const mine = ++seq
  data.value = null
  failed.value = false
  try {
    const r = await $fetch<UnitEnding>(`/api/v1/ai-budget/unit-opening/${props.unitId}/ending`, { retry: false })
    if (!whole(r)) throw new Error('ending malformed')
    if (mine === seq) data.value = r
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode
    if (mine === seq && code !== 403 && code !== 404) failed.value = true
  }
}
watch(() => props.unitId, load, { immediate: true })

const lead = computed(() => (data.value ? endingLead(data.value) : ''))
const show = computed(() => failed.value || (data.value !== null && data.value.projects.length > 0))
</script>

<template>
  <section v-if="show" class="mb-4 border border-line rounded-md p-3" data-testid="unit-ending" aria-labelledby="unit-ending-heading">
    <h3 id="unit-ending-heading" class="text-[11px] font-semibold tracking-wide uppercase text-carbon-2 m-0 mb-1">Ending in the next {{ ENDING_DAYS }} days</h3>
    <p v-if="failed" class="text-[13px] text-carbon-2 m-0" role="alert">The projects ending soon could not be loaded.</p>
    <template v-else-if="data">
      <p class="text-[14px] text-carbon m-0 mb-2" data-testid="unit-ending-lead">{{ lead }}</p>
      <div class="overflow-x-auto">
        <table class="w-full text-[13px] border-collapse" data-testid="unit-ending-table">
          <caption class="sr-only">Projects of this unit ending in the next {{ ENDING_DAYS }} days</caption>
          <thead>
            <tr class="text-left text-carbon-2">
              <th scope="col" class="font-medium py-1 pr-3">Project</th>
              <th scope="col" class="font-medium py-1 pr-3">Ends</th>
              <th scope="col" class="font-medium py-1 pr-3 text-right">Usage a month</th>
              <th scope="col" class="font-medium py-1 pr-3 text-right">People</th>
              <th scope="col" class="font-medium py-1">What follows</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in data.projects" :key="p.projectId" class="border-t border-line" :data-testid="`unit-ending-row-${p.projectId}`">
              <th scope="row" class="font-normal text-left py-1 pr-3">{{ p.name }}</th>
              <td class="py-1 pr-3">{{ dayMonth(p.endsOn) }}</td>
              <td class="py-1 pr-3 text-right tabular-nums">{{ usd0(p.usageMonthlyUsd) }}</td>
              <td class="py-1 pr-3 text-right tabular-nums">{{ p.people }}</td>
              <td class="py-1">{{ followsText(p) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="text-[12px] text-carbon-2 m-0 mt-2">"Usage a month" is the mean of the last three settled months. "What follows" counts people on the project who are placed on another project of this unit that runs past the end.</p>
    </template>
  </section>
</template>
