<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { LensDisclosureData } from '../components/me/LensDisclosure.vue'
import type { HomeUsage } from '../components/home/types'
import HomeStatement from '../components/home/Statement.vue'
import HomeNotices from '../components/home/Notices.vue'
import HomeOnboarding from '../components/home/Onboarding.vue'
import HomeRecentSpend from '../components/home/RecentSpend.vue'
import AllowanceAsk from '../components/usage/AllowanceAsk.vue'
import OverReported from '../components/usage/OverReported.vue'
import RecapNotice from '../components/usage/RecapNotice.vue'
import TagDialogs from '../components/usage/TagDialogs.vue'
import { RECENT_SPEND_DEFAULT_WINDOW, useRecentSpend } from '../composables/useRecentSpend'
import { useInboxUnread } from '../composables/useInboxUnread'
import { useStoppedTools } from '../composables/useStoppedTools'
import { useOverReported } from '../composables/useOverReported'
import { earlyFetchOption } from '../utils/early-fetch'
import { overAllowanceNothingToDo } from '#shared/usage/usage-sentence'
import { homeTotal } from '../components/home/home-total'
import { copilotMayBeMissing, needsYou, sourceState } from '#shared/usage/needs-you'

const { session, ensure } = useSession()
await ensure()

const homeFetch = useFetch<HomeUsage>('/api/v1/me/home', {
  default: () => ({
    month_to_date: '',
    total_cost_usd: '0.00',
    buckets: [],
    unallocated: { total_cost_usd: '0.00', untagged_cost_usd: '0.00', needs_tagging_count: 0, soft_cap_usd: '0.00' },
    headline: { month: '', run_rate: { days_elapsed: 0, days_in_month: 0 } },
    disclosure: {
      attributed_usage_usd: '0.00',
      provider_reported_usd: '0.00',
      chargeable_usd: '0.00',
      declared_personal: [],
      declared_personal_usage_usd: '0.00',
      tool_gaps: [],
      cost_centre: null,
      billing_states: [],
    } satisfies LensDisclosureData,
    freshness_minutes_ago: null,
  }),
})
const { data: usage, refresh: refreshUsage, error: usageError, status: usageStatus } = homeFetch

const askBox = ref<InstanceType<typeof AllowanceAsk> | null>(null)
const inbox = useInboxUnread()
const tools = useStoppedTools()
const flags = useOverReported()
// why(invariant): "Nothing needs you" rests on all four reads, so they are asked again together.
useRefreshOnVisible(() => Promise.all([refreshUsage(), inbox.refresh(), tools.refresh(), flags.refresh(), askBox.value?.refresh()]))
const { data: team } = useLazyFetch<{ hasReports: boolean } | null>('/api/v1/me/reporting-lines', {
  query: { axis: 'manager' },
  server: false,
  default: () => null,
  $fetch: earlyFetchOption,
})
void useRecentSpend(ref(RECENT_SPEND_DEFAULT_WINDOW))
await homeFetch
const { today: serverToday } = useServerClock()

const ask = computed(() => (usage.value?.allowance_ask?.asked ? usage.value.allowance_ask : null))
// why(invariant): a tool that stopped, or a check that failed, leaves usage that may not have arrived.
const toolsUnsure = computed(() => tools.stopped.value.length > 0 || tools.state.value === 'failed')
const total = computed(() => homeTotal(usage.value, toolsUnsure.value))
const needs = computed(() => {
  const home = sourceState(usageStatus.value, usageError.value != null)
  return needsYou({
    inbox: { state: inbox.state.value, unread: inbox.unread.value },
    ask: { state: home, asked: usage.value?.allowance_ask?.asked ?? null, overNothingToDo: overAllowanceNothingToDo(usage.value?.allowance_ask) },
    tools: { state: tools.state.value, stopped: tools.stopped.value.length },
    figures: { state: home, late: total.value.late, incomplete: total.value.unpriced || copilotMayBeMissing(usage.value) },
    flags: { state: flags.state.value, open: flags.flags.value.length },
  }).phrase
})

const isEmpty = computed(() => usage.value?.has_ever_emitted === false)
// why(invariant): someone whose provider reports usage is never told to connect a tool to see some, whether it is priced, unpriced or late.
const providerUsage = computed(() => (total.value.usd > 0 || total.value.unpriced || usage.value?.late_feeds?.length || usage.value?.own_copilot_usage ? { amount: total.value.usd > 0 ? total.value.text : null, unpriced: total.value.unpriced } : null))
const worklistSummary = computed(() => ({
  untagged_cost_usd: usage.value?.unallocated?.untagged_cost_usd ?? '0.00',
  needs_tagging_count: usage.value?.unallocated?.needs_tagging_count ?? 0,
  needs_tagging_sessions: usage.value?.unallocated?.needs_tagging_sessions ?? 0,
  needs_tagging_days: usage.value?.unallocated?.needs_tagging_days ?? 0,
  at_least: usage.value?.unallocated?.at_least_usd !== undefined,
}))
const firstName = computed(() => (session.value?.displayName ?? '').split(/\s+/)[0] || 'there')

// why(invariant): alerts and mail already sent link to /#worklist; the list now lives on My usage.
const route = useRoute()
onMounted(() => {
  if (route.hash === '#worklist') void navigateTo('/usage#worklist', { replace: true })
})

const dialogs = ref<InstanceType<typeof TagDialogs> | null>(null)
async function onSaved() {
  await Promise.all([refreshUsage(), askBox.value?.refresh() ?? Promise.resolve()])
}
</script>

<template>
  <div class="max-w-[1000px] mx-auto px-4 sm:px-10 py-8 pb-20 space-y-5">
    <UiPageHead :title="`Hello ${firstName}.`" />

    <UiFetchErrorBanner :error="usageError" label="your usage summary" @retry="refreshUsage" />
    <UiAttributionStallBanner :stall="usage?.attribution_stall" />

    <HomeStatement v-if="usage && !usageError" :usage="usage" :needs="needs" :tools-unsure="toolsUnsure" />
    <HomeOnboarding v-if="isEmpty" :usage="providerUsage" />

    <AllowanceAsk
      v-if="ask"
      ref="askBox"
      :ask="ask"
      :summary="worklistSummary"
      :at-least="usage?.unallocated?.at_least_usd !== undefined"
      @tag="dialogs?.tag($event)"
      @provider-day="dialogs?.openProviderDay($event)"
      @changed="refreshUsage"
    />

    <HomeNotices
      :tools-failed="tools.state.value === 'failed'"
      :tools-checking="tools.checkingAgain.value"
      :stopped="tools.stopped.value"
      :inbox-unread="inbox.unread.value"
      :month="serverToday?.slice(0, 7) ?? ''"
      @check-tools="tools.checkAgain()"
    />
    <OverReported @changed="onSaved" />
    <RecapNotice :first-name="firstName" />

    <HomeRecentSpend />

    <div class="flex flex-wrap gap-x-6 gap-y-2 text-sm">
      <NuxtLink v-if="team?.hasReports" to="/usage#my-team" class="text-brand-harmony font-semibold hover:underline" data-testid="my-team-line">
        My team's spend by reporting line
      </NuxtLink>
      <NuxtLink to="/account#connect-a-tool" class="text-brand-harmony font-semibold hover:underline" data-testid="connect-another">
        Connect another device
      </NuxtLink>
    </div>

    <TagDialogs ref="dialogs" @saved="onSaved" />
  </div>
</template>
