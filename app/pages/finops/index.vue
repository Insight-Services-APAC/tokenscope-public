<script setup lang="ts">
import { computed, ref } from 'vue'
import type { OpportunitiesBody } from '#shared/finops/opportunities'
import type { MoneyByWorkBody } from '#shared/finops/work-kinds'
import { FINOPS_MIN_GROUP, FINOPS_WINDOW_DAYS, LEVER_NAMES, LICENCE_IDLE_DAYS, LICENCE_LEVER_NAMES, WINDOW_TO_MONTH } from '#shared/finops/levers'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'
import { useAdminAccess } from '../../composables/useAdminAccess'
import { campaignSeedLink } from '../../utils/finops-campaign-form'
import { formatDayShort, formatPct, formatRange, licenceStatus, usdAbout, usdWhole } from '../../utils/finops-format'

definePageMeta({ layout: 'finops', middleware: 'finops' })
useHead({ title: 'Opportunities | FinOps' })

const route = useRoute()
// why(rbac): the seat price pages are open to the organisation-wide Admin only, so only that viewer gets the link; the FinOps role reads where to ask.
const { isPlatform } = useAdminAccess()
const router = useRouter()
const regionId = computed<string | null>(() => (typeof route.query.region === 'string' ? route.query.region : null))

const { data, error, refresh } = await useFetch<OpportunitiesBody>('/api/v1/finops/opportunities', {
  key: 'finops-opportunities',
  query: computed(() => (regionId.value ? { region: regionId.value } : {})),
  retry: false,
})
// why(perf): the panel reads every tool's spend, so it is a request of its own and the savings never wait for it.
const { data: money, error: moneyError, refresh: refreshMoney } = useLazyFetch<MoneyByWorkBody>('/api/v1/finops/money-by-work', {
  key: 'finops-money-by-work',
  query: computed(() => (regionId.value ? { region: regionId.value } : {})),
  server: false,
  retry: false,
})

function pickRegion(id: string | null) {
  router.replace({ query: id ? { region: id } : {} })
}

const exportHref = computed(() => `/api/v1/finops/export${regionId.value ? `?region=${encodeURIComponent(regionId.value)}` : ''}`)
const ready = computed(() => !!data.value?.clock.leverDay)
const LIST_ROWS = 10
const allUnits = ref(false)
const allProjects = ref(false)
const allPeople = ref(false)
const units = computed(() => (allUnits.value ? data.value?.units : data.value?.units.slice(0, LIST_ROWS)) ?? [])
const projects = computed(() => (allProjects.value ? data.value?.projects : data.value?.projects.slice(0, LIST_ROWS)) ?? [])
const people = computed(() => (allPeople.value ? data.value?.people : data.value?.people?.slice(0, LIST_ROWS)) ?? [])

const campaignHref = computed(() => campaignSeedLink(regionId.value ? { kind: 'region', id: regionId.value } : null))
const practiceRows = computed(() => [...(data.value?.practiceLevers ?? [])].sort((a, b) => (b.range?.high ?? -1) - (a.range?.high ?? -1)))
const leverNotes = computed(() => (data.value?.practiceLevers ?? []).filter((l) => l.basis))
const leverChip = (top: string) => (top in LEVER_CHIPS ? LEVER_CHIPS[top]! : top.split(' ')[0]!)
const practiceMax = computed(() => Math.max(0, ...(data.value?.practiceLevers ?? []).map((l) => l.range?.high ?? 0)))
const licenceRows = computed(() => (data.value?.licenceLevers ?? []).map((l) => ({ ...l, status: licenceStatus(l) })))
const licenceMax = computed(() => Math.max(0, ...(data.value?.licenceLevers ?? []).map((l) => l.range?.high ?? 0)))
const unitTotal = computed(() =>
  (data.value?.units ?? []).reduce((a, u) => ({ low: a.low + u.range.low, high: a.high + u.range.high }), { low: 0, high: 0 }),
)
const LEVER_CHIPS: Record<string, string> = Object.fromEntries(Object.values(LICENCE_LEVER_NAMES).map((n) => [n, 'Licence']))
const windowLabel = computed(() =>
  data.value?.clock.leverDay ? `${formatDayShort(data.value.clock.windowStart)} to ${formatDayShort(data.value.clock.leverDay)}` : '',
)
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="finops-opportunities">
    <UiPageHead eyebrow="FinOps" title="Opportunities" class="!mb-5">
      <template v-if="data && !error" #actions>
        <div class="flex flex-wrap items-center gap-3">
          <p v-if="ready" class="m-0 px-3 py-2 rounded-lg border border-calm-2 bg-white text-sm text-carbon-2" data-testid="finops-window">
            Period <span class="font-semibold text-carbon">Last {{ FINOPS_WINDOW_DAYS }} settled days</span>
            <span class="text-carbon-3"> · {{ windowLabel }}</span>
          </p>
          <label class="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-calm-2 bg-white text-sm text-carbon-2">
            Scope
            <select
              class="bg-transparent font-semibold text-carbon py-0.5 focus-visible:outline-2 focus-visible:outline-brand-harmony"
              :value="regionId ?? ''"
              data-testid="finops-scope"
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
            data-testid="finops-export"
          >Export CSV (FOCUS)</a>
          <UiButton kind="primary" :to="campaignHref" data-testid="finops-start-campaign">Start a campaign</UiButton>
        </div>
      </template>
    </UiPageHead>

    <UiFetchErrorBanner v-if="error" :error="error" class="mb-4" @retry="refresh" />

    <template v-else-if="data">
      <UiEmptyState
        v-if="!ready"
        data-testid="finops-empty"
        headline="No savings figures yet"
        sub="The FinOps savings snapshot runs every hour and records the last settled day. Figures appear here after its first run."
      />

      <template v-else>
        <UiWarning v-if="data.peoplePending > 0" class="mb-4" data-testid="finops-people-pending">
          Savings for {{ data.peoplePending }} {{ data.peoplePending === 1 ? 'person' : 'people' }} in this view are not worked out for
          this day yet, so these figures and the export leave them out and may be lower than the real savings.
        </UiWarning>

        <section aria-label="Key figures" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 mb-3">
          <UiCard class="!px-5 !py-4" data-testid="finops-kpi-cache">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Cache hit rate</h2>
              <FinopsKpiPill :tone="data.kpis.cacheHitRate.tone" />
            </div>
            <p class="text-[28px] leading-8 font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ formatPct(data.kpis.cacheHitRate.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of all prompt tokens, cache writes included, read from cache. Good at 50% or more.</p>
          </UiCard>
          <UiCard class="!px-5 !py-4" data-testid="finops-kpi-model-fit">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Model fit</h2>
              <FinopsKpiPill :tone="data.kpis.modelFit.tone" />
            </div>
            <p class="text-[28px] leading-8 font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ formatPct(data.kpis.modelFit.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of spend on the most capable models. Good at 50% or less.</p>
          </UiCard>
          <UiCard class="!px-5 !py-4" data-testid="finops-kpi-anomaly">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[11px] font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Anomaly cost</h2>
              <FinopsKpiPill :tone="data.kpis.anomalyShare.tone" />
            </div>
            <p class="text-[28px] leading-8 font-bold text-carbon m-0 mt-1.5 tabular-nums">{{ formatPct(data.kpis.anomalyShare.value) }}</p>
            <p class="text-xs text-carbon-2 m-0">Of spend on days over three times a person's usual day. Good under 2%.</p>
          </UiCard>
          <UiCard class="!px-5 !py-4" data-testid="finops-kpi-dev-day">
            <h2 class="text-[11px] leading-5 font-bold uppercase tracking-[1.2px] text-carbon-3 m-0">Cost per active developer day</h2>
            <p class="text-[28px] leading-8 font-bold text-carbon m-0 mt-1.5 tabular-nums">
              {{ data.kpis.costPerDevDay.mean === null ? 'No data' : usdWhole(data.kpis.costPerDevDay.mean) }}
            </p>
            <p class="text-xs text-carbon-2 m-0">
              Median {{ data.kpis.costPerDevDay.p50 === null ? 'n/a' : usdWhole(data.kpis.costPerDevDay.p50) }},
              90th percentile {{ data.kpis.costPerDevDay.p90 === null ? 'n/a' : usdWhole(data.kpis.costPerDevDay.p90) }}
            </p>
          </UiCard>
        </section>

        <UiCard class="mb-3 !py-5" data-testid="finops-headline">
          <div class="flex flex-wrap items-center justify-between gap-6">
            <div class="flex-1 min-w-full sm:min-w-[320px]">
              <p class="text-[32px] leading-9 font-bold tracking-[-1px] text-carbon m-0 tabular-nums">{{ formatRange(data.headline) }} <span class="text-base font-normal tracking-normal text-carbon-2">a month in estimated savings</span></p>
              <p class="text-sm text-carbon-2 m-0 mt-1">
                Across <strong class="text-carbon">{{ data.peopleCount }} {{ data.peopleCount === 1 ? 'person' : 'people' }}</strong> spending about {{ usdWhole(data.spendUsd * WINDOW_TO_MONTH) }} a month. Levers overlap, so this total counts each dollar of spend once.
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-6 lg:border-l lg:border-calm-2 lg:pl-6">
              <FinopsHistoryLine :points="data.history" />
              <p v-if="regionId === null" class="text-sm m-0 max-w-[230px]" data-testid="finops-measured">
                <template v-if="data.measured">
                  <NuxtLink :to="`/finops/campaigns/${data.measured.largest.campaignId}`" class="font-semibold text-brand-harmony underline">Measured by a campaign: about {{ usdAbout(data.measured.largest.usdPerMonth) }} a month</NuxtLink>
                  <span class="block text-xs text-carbon-2 mt-1">
                    {{ data.measured.largest.name }}, day {{ data.measured.largest.day }}.
                    <template v-if="data.measured.campaigns > 1">The largest of {{ data.measured.campaigns }}; campaigns can overlap, so they are not added.</template>
                  </span>
                </template>
                <NuxtLink v-else to="/finops/campaigns" class="text-brand-harmony underline">No savings measured by a campaign yet</NuxtLink>
              </p>
            </div>
          </div>
        </UiCard>

        <UiFetchErrorBanner v-if="moneyError" :error="moneyError" class="mb-3" data-testid="finops-money-error" @retry="refreshMoney" />
        <FinopsMoneyByWork v-else-if="money?.leverDay" :money="money" :lever-spend-usd="data.spendUsd" />
        <UiCard v-else class="mb-3 min-h-[320px]" aria-busy="true" data-testid="finops-money-loading">
          <p class="text-sm text-carbon-2 m-0">Reading spend by kind of work.</p>
        </UiCard>

        <div class="grid grid-cols-1 min-[1440px]:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)] gap-3 mb-3 items-start">
        <UiCard flush data-testid="finops-levers">
          <div class="px-6 pt-5 pb-2">
            <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 class="text-lg font-bold text-carbon m-0">Savings by lever <span class="text-xs font-normal text-carbon-2">dollars a month, as a range. Levers overlap, do not add.</span></h2>
              <p class="flex items-center gap-3 text-xs text-carbon-2 m-0" aria-hidden="true">
                <span class="inline-flex items-center gap-1.5"><span class="w-3 h-2.5 rounded-sm bg-brand-harmony" />Low end</span>
                <span class="inline-flex items-center gap-1.5"><span class="w-3 h-2.5 rounded-sm bg-brand-harmony/25" />Up to the high end</span>
              </p>
            </div>
          </div>
          <div class="relative overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by lever, a month. Levers overlap, do not add.</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">Practice levers</th>
                  <th scope="col" class="px-3 py-2 font-bold w-1/4"><span class="sr-only">Range bar</span></th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold text-right">People</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in practiceRows" :key="l.lever" class="border-t border-calm-2" :data-testid="`finops-lever-${l.lever}`">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ l.lever }} {{ l.name }}</th>
                  <td class="px-3 py-2">
                    <FinopsRangeBar v-if="l.range" :range="l.range" :max="practiceMax" />
                  </td>
                  <td class="px-3 py-2 tabular-nums" :class="l.notPriced ? '' : 'whitespace-nowrap'">{{ l.notPriced ?? (l.range ? formatRange(l.range) : 'People only') }}</td>
                  <td class="px-6 py-2 text-right tabular-nums">{{ l.people }}</td>
                </tr>
              </tbody>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3 border-t border-calm-2">
                  <th scope="col" class="px-6 py-2 font-bold">Licence levers</th>
                  <th scope="col" class="px-3 py-2 font-bold"><span class="sr-only">Range bar</span></th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold">Idle seats</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="l in licenceRows" :key="l.lever" class="border-t border-calm-2" :data-testid="`finops-lever-${l.lever}`">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ l.name }}</th>
                  <td class="px-3 py-2"><FinopsRangeBar v-if="l.range" licence :range="l.range" :max="licenceMax" /></td>
                  <td class="px-3 py-2" :data-testid="`finops-licence-status-${l.lever}`">
                    <template v-if="l.status">
                      {{ l.status.text }}<template v-if="l.status.place">
                        An Admin sets it in
                        <NuxtLink v-if="isPlatform" :to="l.status.place.to" class="text-brand-harmony hover:underline">{{ l.status.place.label }}</NuxtLink><template v-else>{{ l.status.place.label }}</template>.
                      </template>
                    </template>
                    <span v-else class="tabular-nums whitespace-nowrap">{{ formatRange(l.range) }}</span>
                  </td>
                  <td class="px-6 py-2 text-carbon-2 tabular-nums">{{ l.idleSeats === null ? 'n/a' : `${l.idleSeats} ${l.idleSeats === 1 ? 'seat' : 'seats'}, no use in ${LICENCE_IDLE_DAYS[l.lever]} days` }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="px-6 pt-3 text-xs text-carbon-2 m-0 border-t border-calm-2">Low end is half the arithmetic saving; high end is all of it.</p>
          <p v-for="l in leverNotes" :key="l.lever" class="px-6 pt-1 text-xs text-carbon-2 m-0" :data-testid="`finops-lever-basis-${l.lever}`"><strong>{{ l.lever }}:</strong> {{ l.basis }}</p>
          <div class="pb-4" />
        </UiCard>

        <UiCard flush data-testid="finops-units">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">By {{ BU_LABEL }}</h2>
            <p v-if="!data.namedPeople" class="text-xs text-carbon-2 m-0 mt-1">
              {{ BU_LABEL_PLURAL }} with fewer than {{ FINOPS_MIN_GROUP }} people are shown together.
            </p>
          </div>
          <div class="relative overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by {{ BU_LABEL }}, a month</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">{{ BU_LABEL }}</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">People</th>
                  <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                  <th scope="col" class="px-6 py-2 font-bold">Top lever</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="u in units" :key="`${u.kind}-${u.unitId ?? u.name}`" class="border-t border-calm-2" data-testid="finops-unit-row">
                  <th scope="row" class="px-6 py-2 text-left font-semibold text-carbon">{{ u.name }}</th>
                  <td class="px-3 py-2 text-right tabular-nums">{{ u.people }}</td>
                  <td class="px-3 py-2 tabular-nums whitespace-nowrap">{{ formatRange(u.range) }}</td>
                  <td class="px-6 py-2">
                    <span
                      v-if="u.topLever"
                      class="inline-flex rounded px-2 py-0.5 text-xs font-bold"
                      :class="leverChip(u.topLever) === 'Licence' ? 'bg-brand-vision-lite text-brand-vision-ink' : 'bg-brand-harmony/10 text-brand-harmony'"
                      :title="u.topLever"
                    >{{ leverChip(u.topLever) }}<span class="sr-only"> ({{ u.topLever }})</span></span>
                    <span v-else class="text-carbon-3">None</span>
                  </td>
                </tr>
              </tbody>
              <tfoot>
                <tr class="border-t-2 border-calm-2 font-semibold">
                  <th scope="row" class="px-6 py-2 text-left">{{ regionId === null ? 'Whole organisation' : 'Whole region' }}</th>
                  <td class="px-3 py-2 text-right tabular-nums">{{ data.peopleCount }}</td>
                  <td class="px-3 py-2 tabular-nums whitespace-nowrap" data-testid="finops-units-total">{{ formatRange(unitTotal) }}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          <button
            v-if="data.units.length > LIST_ROWS"
            type="button"
            class="mx-6 my-3 text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
            :aria-expanded="allUnits"
            data-testid="finops-units-more"
            @click="allUnits = !allUnits"
          >{{ allUnits ? 'Show fewer' : `Show all ${data.units.length} rows` }}</button>
        </UiCard>
        </div>

        <UiCard class="mb-3" flush data-testid="finops-projects">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">By project</h2>
            <p class="text-xs text-carbon-2 m-0 mt-1">
              Open a project to see each lever across its members.
              <template v-if="data.hiddenSmallProjects > 0">
                {{ data.hiddenSmallProjects }} {{ data.hiddenSmallProjects === 1 ? 'project' : 'projects' }} with fewer than {{ FINOPS_MIN_GROUP }} people {{ data.hiddenSmallProjects === 1 ? 'is' : 'are' }} not shown.
              </template>
            </p>
          </div>
          <div v-if="data.projects.length" class="relative overflow-x-auto">
            <table class="w-full text-sm">
              <caption class="sr-only">Savings by project, a month</caption>
              <thead>
                <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                  <th scope="col" class="px-6 py-2 font-bold">Project</th>
                  <th scope="col" class="px-3 py-2 font-bold">{{ BU_LABEL }}</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">Members</th>
                  <th scope="col" class="px-3 py-2 font-bold text-right">Spend in window</th>
                  <th scope="col" class="px-6 py-2 font-bold">$ a month</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="p in projects" :key="p.projectId" class="border-t border-calm-2" data-testid="finops-project-row">
                  <th scope="row" class="px-6 py-2 text-left font-semibold">
                    <NuxtLink :to="`/finops/projects/${p.projectId}`" class="text-brand-harmony hover:underline">{{ p.code }} {{ p.name }}</NuxtLink>
                  </th>
                  <td class="px-3 py-2 text-carbon-2">{{ p.unitName ?? 'None' }}</td>
                  <td class="px-3 py-2 text-right tabular-nums">{{ p.members }}</td>
                  <td class="px-3 py-2 text-right tabular-nums">{{ usdWhole(p.spendUsd) }}</td>
                  <td class="px-6 py-2 tabular-nums">{{ formatRange(p.range) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">No project has spend in the window.</p>
          <button
            v-if="data.projects.length > LIST_ROWS"
            type="button"
            class="mx-6 my-3 text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
            :aria-expanded="allProjects"
            data-testid="finops-projects-more"
            @click="allProjects = !allProjects"
          >{{ allProjects ? 'Show fewer' : `Show all ${data.projects.length} projects` }}</button>
        </UiCard>

        <UiCard flush data-testid="finops-people">
          <div class="px-6 pt-5 pb-2">
            <h2 class="text-lg font-bold text-carbon m-0">People with the largest opportunity</h2>
          </div>
          <p v-if="data.people === null" class="px-6 pb-5 text-sm text-carbon-2 m-0" data-testid="finops-people-off">
            Named people are turned off for FinOps in this organisation. An Admin can turn them on under Detection thresholds, in the Governance dials; each person is then told on My usage.
          </p>
          <template v-else>
            <p class="px-6 text-xs text-carbon-2 m-0">Sorted by dollars, for coaching. Opening a person is recorded in the audit trail.</p>
            <div v-if="data.people.length" class="relative overflow-x-auto mt-2">
              <table class="w-full text-sm">
                <caption class="sr-only">People with the largest opportunity, a month</caption>
                <thead>
                  <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
                    <th scope="col" class="px-6 py-2 font-bold">Person</th>
                    <th scope="col" class="px-3 py-2 font-bold">{{ BU_LABEL }}</th>
                    <th scope="col" class="px-3 py-2 font-bold">Main lever</th>
                    <th scope="col" class="px-3 py-2 font-bold">$ a month</th>
                    <th scope="col" class="px-6 py-2 font-bold">Practice trial started</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="p in people" :key="p.teammateId" class="border-t border-calm-2" data-testid="finops-person-row">
                    <th scope="row" class="px-6 py-2 text-left font-semibold">
                      <NuxtLink :to="`/finops/people/${p.teammateId}`" class="text-brand-harmony hover:underline">{{ p.name }}</NuxtLink>
                    </th>
                    <td class="px-3 py-2 text-carbon-2">{{ p.unitName ?? 'None' }}</td>
                    <td class="px-3 py-2 text-carbon-2">{{ p.mainLever ? `${p.mainLever} ${LEVER_NAMES[p.mainLever]}` : 'None' }}</td>
                    <td class="px-3 py-2 tabular-nums">{{ formatRange(p.range) }}</td>
                    <td class="px-6 py-2">
                      <span class="inline-flex rounded px-2 py-0.5 text-xs font-bold" :class="p.trialStarted ? 'bg-rag-green/10 text-rag-green' : 'bg-calm-1 text-carbon-2'">{{ p.trialStarted ? 'Yes' : 'No' }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p v-else class="px-6 pb-5 text-sm text-carbon-2 m-0">Nobody has a saving in the window.</p>
          <button
            v-if="data.people.length > LIST_ROWS"
            type="button"
            class="mx-6 my-3 text-sm font-semibold text-brand-harmony hover:underline focus-visible:outline-2 focus-visible:outline-brand-harmony"
            :aria-expanded="allPeople"
            data-testid="finops-people-more"
            @click="allPeople = !allPeople"
          >{{ allPeople ? 'Show fewer' : `Show all ${data.people.length} people` }}</button>
          </template>
        </UiCard>
      </template>
    </template>
  </div>
</template>
