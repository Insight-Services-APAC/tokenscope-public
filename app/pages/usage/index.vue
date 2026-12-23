<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import DailySpend from '../../components/usage/DailySpend.vue'
import UsageHeadline from '../../components/usage/Headline.vue'
import UsageProjects from '../../components/usage/Projects.vue'
import UsageCounts from '../../components/usage/Counts.vue'
import ToolTable from '../../components/usage/ToolTable.vue'
import AdviceLine from '../../components/usage/AdviceLine.vue'
import Activity from '../../components/usage/Activity.vue'
import AllowanceAsk from '../../components/usage/AllowanceAsk.vue'
import OverReported from '../../components/usage/OverReported.vue'
import Worklist from '../../components/usage/Worklist.vue'
import TagDialogs from '../../components/usage/TagDialogs.vue'
import { floorAmount } from '../../components/usage/tool-amount'
import type { ConsumptionResp } from '../../components/usage/types'
import ReportSkeleton from '../../components/reporting/ReportSkeleton.vue'
import ReportingLineCard from '../../components/reporting/ReportingLineCard.vue'
import DateRangeControl from '../../components/reporting/DateRangeControl.vue'
import InfoDot from '../../components/ui/InfoDot.vue'
import { provideReportStateKeys, WINDOW_STATE_KEYS } from '../../composables/useReportState'
import { useMyAiBudget } from '../../composables/useMyAiBudget'
import { fmtUsd } from '../../composables/useFormat'
import { ADVISORY_INFO, advisorySentence } from '#shared/usage/advisory-copy'
import { personalLensCopy, type SpendLens } from '#shared/usage/lens'

const { session, ensure } = useSession()
await ensure()

const windowDays = ref(30)
const lane = usePersonalLens()
provideReportStateKeys(WINDOW_STATE_KEYS)
const rs = useReportState()

const usageFetch = useFetch<ConsumptionResp>('/api/v1/me/usage', {
  query: computed(() => ({
    window: windowDays.value,
    lane: lane.value,
    month: rs.month.value ?? undefined,
    from: rs.from.value ?? undefined,
    to: rs.to.value ?? undefined,
  })),
  lazy: true,
})
const { data, refresh, pending, error } = usageFetch

const ai = useMyAiBudget(() => ({
  month: rs.month.value ?? undefined,
  from: rs.from.value ?? undefined,
  to: rs.to.value ?? undefined,
}))
const refreshUsage = () => Promise.all([refresh(), ai.on.value ? ai.read() : Promise.resolve()])
await usageFetch

const resolvedLane = computed<SpendLens>(() => data.value?.headline?.lane ?? lane.value)
const laneSwitching = computed(() => lane.value !== resolvedLane.value)
const shownLane = computed<SpendLens>({ get: () => resolvedLane.value, set: (v) => (lane.value = v) })
const windowIsMonth = computed(() => data.value?.hero_tiles?.window?.is_month ?? true)
const captions = computed<Record<SpendLens, string>>(() => ({
  usage: personalLensCopy('usage', windowIsMonth.value).caption,
  chargeback: personalLensCopy('chargeback', windowIsMonth.value).caption,
}))

const { settledThrough, today } = useServerClock()
const advisory = computed(() => Number(data.value?.fidelity.advisory_cost_usd ?? 0))
const firstName = computed(() => (session.value?.displayName ?? '').split(/\s+/)[0] || 'there')
const ask = computed(() => (data.value?.allowance_ask?.asked ? data.value.allowance_ask : null))
const summary = computed(() => ({
  untagged_cost_usd: data.value?.mix.unallocated?.untagged_cost_usd ?? '0.00',
  needs_tagging_count: data.value?.mix.unallocated?.needs_tagging_count ?? 0,
  needs_tagging_sessions: data.value?.mix.unallocated?.needs_tagging_sessions ?? 0,
  needs_tagging_days: data.value?.mix.unallocated?.needs_tagging_days ?? 0,
  at_least: data.value?.mix.unallocated?.at_least_usd !== undefined,
}))

const route = useRoute()
const undecided = ref(false)
// why(invariant): the list also holds earlier months' items, so a link to it opens it when this month has none.
const linked = ref(false)
function openAsked() {
  if (route.hash !== '#worklist') return
  linked.value = true
  void showUndecided()
}
onMounted(openAsked)
watch([() => route.hash, () => !!data.value], openAsked, { flush: 'post' })
// why(invariant): asked with no `tag-items` step means the to-do list has nothing to show, so nothing on the page leads to it.
const noTagging = computed(() => !!ask.value && !ask.value.steps.includes('tag-items'))
const hasUndecided = computed(() => summary.value.needs_tagging_count > 0 || Number(summary.value.untagged_cost_usd) > 0)
const showWorklist = computed(() => !ask.value && (hasUndecided.value || linked.value))
async function showUndecided() {
  undecided.value = true
  await nextTick()
  document.getElementById(showWorklist.value ? 'worklist' : 'allowance-ask')?.scrollIntoView({ block: 'start' })
}

const dialogs = ref<InstanceType<typeof TagDialogs> | null>(null)
const askBox = ref<InstanceType<typeof AllowanceAsk> | null>(null)
const worklist = ref<InstanceType<typeof Worklist> | null>(null)
const activity = ref<InstanceType<typeof Activity> | null>(null)
const tools = ref<InstanceType<typeof ToolTable> | null>(null)
const lists = () => [askBox.value?.refresh(), worklist.value?.refresh(), activity.value?.refresh(), tools.value?.refresh()]
// why(invariant): an opened tool and the to-do list are reads of their own, so they come back with the amounts above them. All activity stays as it is: reading it again would fold the pages the person opened.
useRefreshOnVisible(() => Promise.all([refreshUsage(), askBox.value?.refresh(), worklist.value?.refresh(), tools.value?.refresh()]))
async function onSaved() {
  await Promise.all([refreshUsage(), ...lists()])
}
</script>

<template>
  <div v-if="session" class="max-w-[1100px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="my-consumption">
    <UiPageHead title="My usage" :crumbs="['My usage']" />

    <div v-if="data" class="space-y-5">
      <UiAttributionStallBanner :stall="data.attribution_stall" />

      <div class="flex items-start justify-between gap-3 flex-wrap">
        <div class="flex items-start gap-3 flex-wrap">
          <ReportingLaneToggle v-model="shownLane" :captions="captions" />
          <span class="mt-1.5"><MeLensDisclosure :disclosure="data.disclosure" /></span>
          <span v-if="laneSwitching" class="mt-1.5 text-[11px] font-semibold text-carbon-3" data-testid="lens-switching" role="status">
            Switching lens…
          </span>
        </div>
        <DateRangeControl />
      </div>

      <UsageHeadline :usage="data" :lens="resolvedLane" :switching="laneSwitching" />

      <OverReported @changed="onSaved" />

      <AllowanceAsk
        v-if="ask"
        id="allowance-ask"
        ref="askBox"
        :ask="ask"
        :summary="summary"
        :at-least="data.mix.unallocated?.at_least_usd !== undefined"
        :open-list="undecided"
        @tag="dialogs?.tag($event)"
        @provider-day="dialogs?.openProviderDay($event)"
        @changed="onSaved"
      />

      <UsageProjects
        :usage="data"
        :ai="ai.data.value ?? null"
        :ai-on="ai.on.value"
        :no-tagging="noTagging"
        @undecided="showUndecided"
        @activity="dialogs?.openActivity($event)"
      />

      <UsageCounts :disclosure="data.disclosure" @changed="onSaved" />

      <DailySpend
        v-model:window-days="windowDays"
        :series="data.series"
        :windows="[30, 90]"
        :end-day="settledThrough"
        :partial-day="today"
        :incomplete="data.series_incomplete"
        empty-label="No attributed spend in this window."
      >
        <template #title>
          <h2 class="text-[15px] font-bold text-carbon">
            By day
            <InfoDot label="About the daily spend window">
              Attributed spend, rolling with the days, independent of the month presets above.
              <NuxtLink to="/help#utc-days" class="underline" data-testid="help-link-utc">Days are UTC</NuxtLink>
            </InfoDot>
          </h2>
        </template>
        <template #foot>
          <template v-if="advisory > 0">
            {{ advisorySentence(fmtUsd(advisory), `the last ${windowDays} days`) }}
            <InfoDot label="About indicative usage">{{ ADVISORY_INFO }} <NuxtLink to="/help#estimated-figures" class="underline" data-testid="help-link-estimated">How estimated figures work</NuxtLink></InfoDot>
          </template>
        </template>
      </DailySpend>

      <UiFetchErrorBanner v-if="ai.failed.value" :error="ai.error.value" label="your AI usage" @retry="ai.read()" />
      <ToolTable
        ref="tools"
        :usage="data"
        :ai="ai.data.value ?? null"
        :ai-on="ai.on.value"
        :usage-lens="resolvedLane === 'usage'"
        :month="rs.month.value"
        :from="rs.from.value"
        :to="rs.to.value"
        @retag="dialogs?.tag($event)"
      />

      <AdviceLine :usage="data" :first-name="firstName" @changed="refreshUsage" />

      <div v-if="showWorklist" id="worklist" class="scroll-mt-6">
        <button
          type="button"
          class="text-sm text-brand-harmony font-semibold hover:underline"
          :aria-expanded="undecided"
          data-testid="undecided-toggle"
          @click="undecided = !undecided"
        >Still undecided<template v-if="Number(summary.untagged_cost_usd) > 0">: {{ floorAmount(summary.untagged_cost_usd, summary.at_least) }}</template></button>
        <Worklist
          v-if="undecided"
          ref="worklist"
          class="mt-3"
          :summary="summary"
          @tag="dialogs?.tag($event)"
          @provider-day="dialogs?.openProviderDay($event)"
          @changed="onSaved"
        />
      </div>

      <Activity
        ref="activity"
        @open-session="dialogs?.openSession($event)"
        @open-provider-day="dialogs?.openProviderDay($event)"
        @retag="dialogs?.tag($event)"
      />

      <div id="my-team" class="scroll-mt-6">
        <ReportingLineCard
          :usage-only="resolvedLane !== 'usage'"
          endpoint="/api/v1/me/reporting-lines"
          :params="{ month: rs.month.value, from: rs.from.value, to: rs.to.value }"
          wrapped
          title="My team"
          testid="me-reporting-line"
        />
      </div>
    </div>
    <UiEmptyState
      v-else-if="error"
      headline="Couldn't load your usage"
      sub="Something went wrong fetching this page. Refresh to try again."
      data-testid="my-consumption-error"
    />
    <ReportSkeleton v-else-if="pending" :kpis="4" :rows="6" />

    <TagDialogs ref="dialogs" @saved="onSaved" />
  </div>
</template>
