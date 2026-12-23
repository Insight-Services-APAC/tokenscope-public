<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../components/ui/Card.vue'
import UiEmptyState from '../../components/ui/EmptyState.vue'
import UiFetchErrorBanner from '../../components/ui/FetchErrorBanner.vue'
import UiPageHead from '../../components/ui/PageHead.vue'
import PracticeCell from '../../components/finops/PracticeCell.vue'
import PracticeFigure from '../../components/finops/PracticeFigure.vue'
import { formatDayShort } from '../../utils/finops-format'
import { toolColour, toolUseNote, trendProgress } from '../../utils/finops-practice'
import { FINOPS_WINDOW_DAYS, LEVER_NAMES } from '#shared/finops/levers'
import { HABIT_DEFINITIONS, PRACTICE_TOOLS, PRACTICE_TOOL_NAMES, type PracticeBody, type PracticeRow } from '#shared/finops/practice'

definePageMeta({ layout: 'finops', middleware: 'finops' })
useHead({ title: 'Practice | FinOps' })

const route = useRoute()
const router = useRouter()
const regionId = computed<string | null>(() => (typeof route.query.region === 'string' ? route.query.region : null))

const { data, error, status, refresh } = useLazyFetch<PracticeBody>('/api/v1/finops/practice', {
  key: 'finops-practice',
  query: computed(() => (regionId.value ? { region: regionId.value } : {})),
  retry: false,
})

function pickRegion(id: string | null) {
  router.replace({ query: id ? { region: id } : {} })
}

const loading = computed(() => status.value === 'pending' || status.value === 'idle')
const ready = computed(() => !loading.value && !error.value && !!data.value?.clock.day)
const behind = computed(() => ready.value && data.value!.clock.day !== data.value!.clock.settledThrough)
const exportHref = computed(() => `/api/v1/finops/practice/export${regionId.value ? `?region=${encodeURIComponent(regionId.value)}` : ''}`)
const windowLabel = computed(() => (data.value ? `${formatDayShort(data.value.clock.windowStart)} to ${formatDayShort(data.value.clock.day)}` : ''))

const toolNames = PRACTICE_TOOLS.map((t) => PRACTICE_TOOL_NAMES[t])
const toolList = `${toolNames.slice(0, -1).join(', ')} and ${toolNames.at(-1)}`
const scopeName = computed(() => {
  if (!regionId.value) return 'the whole organisation'
  return data.value?.scope.regions.find((r) => r.id === regionId.value)?.name ?? 'one region'
})

const leverOf = (key: PracticeRow['key']) => (key === 'cache-hit-rate' ? null : LEVER_NAMES[HABIT_DEFINITIONS[key].lever])
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-practice">
    <UiPageHead eyebrow="FinOps" title="How developers use their AI tools" :sub="`Habits across ${toolList}, for ${scopeName}`" class="!mb-5">
      <template v-if="data && !error" #actions>
        <div class="flex flex-wrap items-center gap-3">
          <p v-if="ready" class="m-0 px-3 py-2 rounded-lg border border-calm-2 bg-white text-sm text-carbon-2" data-testid="practice-window">
            Period <span class="font-semibold text-carbon">{{ behind ? `${FINOPS_WINDOW_DAYS} days` : `Last ${FINOPS_WINDOW_DAYS} settled days` }}</span>
            <span class="text-carbon-3"> · {{ windowLabel }}</span>
          </p>
          <label class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-calm-2 bg-white text-sm text-carbon-2">
            Scope
            <select
              class="bg-transparent font-semibold text-carbon py-0.5 focus-visible:outline-2 focus-visible:outline-brand-harmony"
              :value="regionId ?? ''"
              data-testid="practice-scope"
              @change="pickRegion(($event.target as HTMLSelectElement).value || null)"
            >
              <option value="">Whole organisation</option>
              <option v-for="r in data.scope.regions" :key="r.id" :value="r.id">{{ r.name }}</option>
            </select>
          </label>
          <a
            v-if="ready"
            :href="exportHref"
            download
            class="inline-flex items-center px-[18px] py-2.5 rounded-lg border border-calm bg-white text-sm font-bold text-carbon no-underline hover:border-brand-harmony hover:text-brand-harmony focus-visible:outline-2 focus-visible:outline-brand-harmony"
            data-testid="practice-export"
          >Export CSV</a>
        </div>
      </template>
    </UiPageHead>

    <UiCard v-if="loading" class="min-h-[320px]" aria-busy="true" data-testid="practice-loading">
      <p class="text-sm text-carbon-2 m-0" role="status">Reading the practice figures.</p>
    </UiCard>

    <UiFetchErrorBanner v-else-if="error" :error="error" label="the practice figures" @retry="refresh()" />

    <template v-else-if="data">
      <UiEmptyState v-if="!ready" data-testid="practice-empty" headline="No practice figures yet" sub="They appear within a few hours." />

      <template v-else>
        <p v-if="behind" class="text-sm text-carbon-2 mt-0 mb-3" role="status" data-testid="practice-behind">These figures run to {{ formatDayShort(data.clock.day) }}. The days since then are not worked out yet.</p>
        <p v-if="data.weeksPending > 0" class="text-sm text-carbon-2 mt-0 mb-3" data-testid="practice-weeks-pending">{{ trendProgress(data.weeks.length, data.weeksPending) }}</p>

        <section aria-label="Key figures" class="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
          <UiCard class="!px-5 !py-4" data-testid="practice-active">
            <h2 class="text-[11px] leading-5 font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Active developers</h2>
            <p class="text-[28px] leading-8 font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ data.activeDevelopers }}</p>
            <p class="text-xs text-carbon-2 m-0">sent usage detail from at least one tool in {{ FINOPS_WINDOW_DAYS }} days</p>
          </UiCard>
          <PracticeFigure label="AI cost per active developer day" unit="usd" :figure="data.costPerDevDay" :weeks="data.weeks" :weeks-pending="data.weeksPending" note="for the active developers" data-testid="practice-cost" />
          <PracticeFigure label="Share of spend on frontier models" unit="share" :figure="data.frontierShare" :weeks="data.weeks" :weeks-pending="data.weeksPending" note="of priced spend on models with a known tier" data-testid="practice-frontier" />
        </section>

        <UiCard flush data-testid="practice-habits">
          <div class="px-3 sm:px-6 pt-5 pb-3">
            <h2 id="practice-habits-h" class="text-lg font-bold text-carbon m-0">Share of people who show each habit</h2>
            <p class="text-sm text-carbon-2 m-0 mt-1">
              Of the people with enough data to judge, in {{ behind ? 'these' : 'the last' }} {{ FINOPS_WINDOW_DAYS }} settled days, with {{ data.weeks.length }} weeks of trend. Lower is better.
              Cache hit rate is a share of prompt tokens, where higher is better.
            </p>
          </div>
          <div class="relative overflow-x-auto" role="region" tabindex="0" aria-labelledby="practice-habits-h" data-testid="practice-scroll">
            <table class="w-full min-w-[720px] sm:min-w-[900px] table-fixed text-sm">
              <caption class="sr-only">Share of people who show each habit, by tool</caption>
              <thead>
                <tr class="text-left align-top">
                  <th scope="col" class="sticky left-0 z-[1] bg-white w-[150px] sm:w-[280px] px-3 sm:pl-6 py-2 text-[11px] font-bold uppercase tracking-[1px] text-carbon-3">Habit</th>
                  <th v-for="t in data.tools" :key="t.tool" scope="col" :abbr="t.name" class="px-3 py-2 font-normal" :data-testid="`practice-tool-${t.tool}`">
                    <span class="flex items-center gap-2 font-bold text-carbon">
                      <span class="inline-block w-2.5 h-2.5 rounded-full shrink-0" :style="{ background: toolColour(t.tool) }" aria-hidden="true" />{{ t.name }}
                    </span>
                    <span class="block mt-0.5 text-xs text-carbon-2" data-testid="practice-tool-use">{{ toolUseNote(t) }}</span>
                    <span v-if="t.firstDay" class="block text-xs text-carbon-2" data-testid="practice-tool-first">First used {{ formatDayShort(t.firstDay) }}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in data.rows" :key="r.key" class="border-t border-calm-2" :data-testid="`practice-row-${r.key}`">
                  <th scope="row" :abbr="r.name" class="sticky left-0 z-[1] bg-white px-3 sm:pl-6 py-3 text-left align-top font-normal">
                    <span class="block font-semibold text-carbon">{{ r.name }}</span>
                    <span v-if="leverOf(r.key)" class="block text-xs text-carbon-3" data-testid="practice-lever">Lever: {{ leverOf(r.key) }}</span>
                    <span class="block mt-1 text-xs text-carbon-2">{{ r.detail }}</span>
                    <span v-if="r.enoughUse" class="block mt-1 text-xs text-carbon-3" data-testid="practice-enough">Enough data: {{ r.enoughUse }}</span>
                  </th>
                  <PracticeCell
                    v-for="t in data.tools"
                    :key="t.tool"
                    :cell="r.cells[t.tool]"
                    :weeks="data.weeks"
                    :weeks-pending="data.weeksPending"
                    :colour="toolColour(t.tool)"
                    :data-testid="`practice-cell-${r.key}-${t.tool}`"
                  />
                </tr>
              </tbody>
            </table>
          </div>
          <p class="px-3 sm:px-6 py-4 m-0 border-t border-calm-2 text-sm text-carbon-2" data-testid="practice-grey-note">A grey cell means TokenScope does not have the signal, not that the habit is absent.</p>
        </UiCard>
      </template>
    </template>
  </div>
</template>
