<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ProjectOpportunitiesBody } from '#shared/finops/opportunities'
import { CAMPAIGN_CHECKPOINTS } from '#shared/finops/campaigns'
import { FINOPS_MIN_GROUP, PROJECT_LEVER_COLUMNS, PROJECT_LEVER_NAMES } from '#shared/finops/levers'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { campaignSeedLink } from '../../../utils/finops-campaign-form'
import { formatDay, formatRange, usdWhole } from '../../../utils/finops-format'

definePageMeta({ layout: 'finops', middleware: 'finops' })

const route = useRoute()
const id = computed(() => String(route.params.id ?? ''))

const { data, error, refresh } = await useFetch<ProjectOpportunitiesBody>(() => `/api/v1/finops/projects/${encodeURIComponent(id.value)}`, {
  key: computed(() => `finops-project-${id.value}`),
  retry: false,
})

useHead({ title: computed(() => `${data.value?.project.code ?? 'Project'} | FinOps`) })

const crumbs = computed(() => [
  { label: 'FinOps', to: '/finops' },
  { label: 'Opportunities', to: '/finops' },
  { label: data.value ? `${data.value.project.code} ${data.value.project.name}` : 'Project' },
])
const cellMax = computed(() =>
  Math.max(0, ...(data.value?.members ?? []).flatMap((m) => PROJECT_LEVER_COLUMNS.map((c) => m.levers[c.key].high))),
)
const withFinding = computed(() => (data.value?.members ?? []).filter((m) => PROJECT_LEVER_COLUMNS.some((c) => m.levers[c.key].high > 0)).length)
const LIST_ROWS = 12
const allMembers = ref(false)
const members = computed(() => (allMembers.value ? data.value?.members : data.value?.members?.slice(0, LIST_ROWS)) ?? [])
const totalRows = computed(() => {
  const totals = data.value?.totals
  if (!totals) return []
  return PROJECT_LEVER_COLUMNS.map((c) => ({ key: c.key, name: PROJECT_LEVER_NAMES[c.key], range: totals[c.key] })).sort((a, b) => b.range.high - a.range.high)
})
const totalMax = computed(() => Math.max(0, ...totalRows.value.map((t) => t.range.high)))
const CAMPAIGN_DAYS = Math.max(...CAMPAIGN_CHECKPOINTS)
const campaignDay = (dayIndex: number) => Math.min(dayIndex, CAMPAIGN_DAYS)
const SHADES = ['bg-brand-harmony/15', 'bg-brand-harmony/30', 'bg-brand-harmony/45'] as const
const shade = (high: number) => {
  if (high <= 0 || cellMax.value <= 0) return 'border border-dashed border-calm-2'
  return SHADES[Math.min(SHADES.length - 1, Math.floor((high / cellMax.value) * SHADES.length))]
}
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-project">
    <UiBreadcrumb :crumbs="crumbs" class="mb-3" />
    <UiFetchErrorBanner v-if="error" :error="error" class="mb-4" @retry="refresh" />

    <template v-else-if="data">
      <UiPageHead eyebrow="Project opportunities" :title="data.project.name" sub="Who on the project could save what, lever by lever" class="!mb-5">
        <template #actions>
          <UiButton kind="primary" :to="campaignSeedLink({ kind: 'project', id: data.project.id })" data-testid="finops-project-start-campaign">Start a campaign for this project</UiButton>
        </template>
      </UiPageHead>
      <UiEmptyState
        v-if="!data.clock.leverDay"
        data-testid="finops-project-empty"
        headline="No savings figures yet"
        sub="The FinOps savings snapshot runs every hour and records the last settled day. Figures appear here after its first run."
      />
      <template v-else>
        <UiWarning v-if="data.peoplePending > 0" class="mb-5" data-testid="finops-project-people-pending">
          Savings for {{ data.peoplePending }} {{ data.peoplePending === 1 ? 'person' : 'people' }} who spent on this project are not worked
          out for this day yet, so these figures leave them out and may be lower than the real savings.
        </UiWarning>

        <section aria-label="Project" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3 mb-3">
          <UiCard class="!px-5 !py-4">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Project</h2>
            <p class="text-xl font-bold font-mono text-carbon m-0 mt-1.5">{{ data.project.code }}</p>
          </UiCard>
          <UiCard class="!px-5 !py-4">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">{{ BU_LABEL }}</h2>
            <p class="text-xl font-bold text-carbon m-0 mt-1.5">{{ data.project.unitName ?? 'None' }}</p>
          </UiCard>
          <UiCard class="!px-5 !py-4">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Members with spend</h2>
            <p class="text-xl font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ data.suppressed ? `Fewer than ${FINOPS_MIN_GROUP}` : data.project.members }}</p>
          </UiCard>
          <UiCard class="!px-5 !py-4">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">AI spend in window</h2>
            <p class="text-xl font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ data.suppressed ? 'Not shown' : usdWhole(data.project.spendUsd) }}</p>
            <p v-if="data.clock.leverDay" class="text-xs text-carbon-2 m-0">{{ formatDay(data.clock.windowStart) }} to {{ formatDay(data.clock.leverDay) }}</p>
          </UiCard>
          <UiCard class="!px-5 !py-4">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Estimated savings</h2>
            <p class="text-xl font-bold m-0 mt-1.5 tabular-nums" :class="data.combined ? 'text-rag-green' : 'text-carbon'" data-testid="finops-project-combined">
              {{ data.combined ? formatRange(data.combined) : 'Not shown' }}
            </p>
            <p v-if="data.combined" class="text-xs text-carbon-2 m-0">a month, overlap removed</p>
          </UiCard>
        </section>

        <UiCard v-if="data.suppressed" data-testid="finops-project-suppressed">
          <p class="text-sm text-carbon-2 m-0">
            This project has fewer than {{ FINOPS_MIN_GROUP }} people with spend, and named people are turned off, so its figures are not shown.
          </p>
        </UiCard>

        <div class="grid grid-cols-1 xl:grid-cols-[minmax(0,2.3fr)_minmax(0,1fr)] gap-3 items-start mt-3">
        <div v-if="data.totals" class="min-w-0">
          <UiCard v-if="data.members" flush data-testid="finops-project-members">
            <div class="px-6 pt-5 pb-2">
              <h2 class="text-lg font-bold text-carbon m-0">Each member by lever</h2>
              <p class="text-xs text-carbon-2 m-0 mt-1">
                Low end of each range, dollars a month (the high end is double). Levers overlap, do not add across a row.
                {{ withFinding }} of {{ data.members.length }} members have a finding.
              </p>
            </div>
            <div class="relative overflow-x-auto">
              <table class="w-full text-sm">
                <caption class="sr-only">Each member by lever, dollars a month. Levers overlap, do not add across a row.</caption>
                <thead>
                  <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                    <th scope="col" class="px-6 py-2 font-bold">Member</th>
                    <th scope="col" class="px-3 py-2 font-bold text-right">Spend</th>
                    <th v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" scope="col" class="px-3 py-2 font-bold text-center w-[12%] min-w-16" :title="PROJECT_LEVER_NAMES[c.key]">{{ c.label }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="m in members" :key="m.teammateId" class="border-t border-calm-2" data-testid="finops-member-row">
                    <th scope="row" class="px-6 py-2 text-left font-semibold">
                      <NuxtLink :to="`/finops/people/${m.teammateId}`" class="text-brand-harmony hover:underline">{{ m.name }}</NuxtLink>
                    </th>
                    <td class="px-3 py-2 text-right tabular-nums">{{ usdWhole(m.spendUsd) }}</td>
                    <td v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" class="px-1 py-1">
                      <div class="h-10 rounded-md flex items-center justify-center font-bold tabular-nums text-carbon" :class="shade(m.levers[c.key].high)">
                        <template v-if="m.levers[c.key].high > 0">{{ usdWhole(m.levers[c.key].low) }}</template>
                        <span v-else class="sr-only">No finding</span>
                      </div>
                    </td>
                  </tr>
                </tbody>
                <tfoot>
                  <tr class="border-t-2 border-calm-2 bg-calm-1" data-testid="finops-member-total">
                    <th scope="row" class="px-6 py-2 text-left font-bold">Project total</th>
                    <td class="px-3 py-2 text-right tabular-nums font-bold">{{ usdWhole(data.project.spendUsd) }}</td>
                    <td v-for="c in PROJECT_LEVER_COLUMNS" :key="c.key" class="px-3 py-2 text-center tabular-nums font-bold">{{ usdWhole(data.totals[c.key].low) }}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
            <button
              v-if="data.members.length > LIST_ROWS"
              type="button"
              class="mx-6 mt-3 text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
              :aria-expanded="allMembers"
              data-testid="finops-members-more"
              @click="allMembers = !allMembers"
            >{{ allMembers ? 'Show fewer' : `Show all ${data.members.length} members` }}</button>
            <p class="px-6 py-3 text-xs text-carbon-2 m-0">
                Context, turn and tool levers are per person, not per project. Shading runs from smaller to larger saving; an empty cell means no finding. Opening a person is recorded in the audit trail.
              </p>
          </UiCard>
          <UiCard v-else data-testid="finops-project-members-off">
            <p class="text-sm text-carbon-2 m-0">Named people are turned off for FinOps in this organisation, so only the project's totals are shown.</p>
          </UiCard>
        </div>
        <div class="grid gap-3 min-w-0">
          <UiCard v-if="data.totals" class="!p-5" data-testid="finops-project-totals">
            <h2 class="text-lg font-bold text-carbon m-0">What the project would save <span class="text-xs font-normal text-carbon-2">a month. Levers overlap, do not add.</span></h2>
            <ul class="list-none m-0 p-0 mt-3 space-y-3">
              <li v-for="t in totalRows" :key="t.key">
                <div class="flex items-baseline justify-between gap-3 text-sm">
                  <span class="font-semibold text-carbon">{{ t.name }}</span>
                  <span class="tabular-nums font-bold whitespace-nowrap">{{ formatRange(t.range) }}</span>
                </div>
                <FinopsRangeBar class="mt-1" :range="t.range" :max="totalMax" />
              </li>
            </ul>
            <p class="flex items-baseline justify-between gap-3 m-0 mt-4 pt-3 border-t border-calm-2 font-bold text-carbon">
              <span>Combined, overlap removed</span>
              <span class="tabular-nums whitespace-nowrap">{{ formatRange(data.combined) }}</span>
            </p>
          </UiCard>
          <UiCard v-for="c in data.campaigns" :key="c.id" accent="harmony" class="!p-5" data-testid="finops-project-campaign">
            <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">{{ c.dayIndex === null ? 'Campaign waiting to start' : 'Active campaign' }}</h2>
            <p class="m-0 mt-1 text-lg font-bold"><NuxtLink :to="`/finops/campaigns/${c.id}`" class="text-brand-harmony underline">{{ c.name }}</NuxtLink></p>
            <template v-if="c.dayIndex !== null">
              <p class="text-sm text-carbon-2 m-0 mt-1">Day {{ campaignDay(c.dayIndex) }} of {{ CAMPAIGN_DAYS }}</p>
              <div class="h-2.5 mt-1.5 rounded-full bg-calm-1" aria-hidden="true">
                <div class="h-full rounded-full bg-brand-harmony" :style="{ width: `${(campaignDay(c.dayIndex) / CAMPAIGN_DAYS) * 100}%` }" />
              </div>
            </template>
            <p v-else class="text-sm text-carbon-2 m-0 mt-1">Starts {{ formatDay(c.startDay) }}</p>
            <p class="text-xs text-carbon-2 m-0 mt-2">Audience: {{ c.audience }}</p>
          </UiCard>
        </div>
        </div>
      </template>
    </template>
  </div>
</template>
