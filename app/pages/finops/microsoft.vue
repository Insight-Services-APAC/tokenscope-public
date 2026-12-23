<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../components/ui/Card.vue'
import UiButton from '../../components/ui/Button.vue'
import UiPageHead from '../../components/ui/PageHead.vue'
import DownloadLink from '../../components/m365/DownloadLink.vue'
import EstimatedBadge from '../../components/m365/EstimatedBadge.vue'
import MicrosoftCredits from '../../components/m365/MicrosoftCredits.vue'
import MicrosoftJobFunctions from '../../components/m365/MicrosoftJobFunctions.vue'
import MicrosoftSeats from '../../components/m365/MicrosoftSeats.vue'
import MicrosoftSeatsOverTime from '../../components/m365/MicrosoftSeatsOverTime.vue'
import PreviewBadge from '../../components/m365/PreviewBadge.vue'
import { useM365 } from '../../composables/useM365'
import { formatDay, formatDayShort, usdWhole } from '../../utils/finops-format'
import { compactCredits, peopleDaysMissing, unitPrice } from '../../utils/m365-page'
import { SHARED_READ } from '../../utils/render-reuse'
import { monthLabel } from '../../components/reporting/window-labels'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { LICENCE_IDLE_DAYS } from '#shared/finops/levers'
import type { MicrosoftCreditsBody, MicrosoftPageBody } from '#shared/reports/microsoft-page'

definePageMeta({ middleware: 'finops-layout' })

const { data: caps } = await useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  default: () => null,
  ...SHARED_READ,
})
if (caps.value?.features?.includes('m365-copilot') !== true) {
  throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true })
}
useHead({ title: 'Microsoft 365 Copilot and Cowork' })

const { session } = useSession()
const inFinops = computed(() => session.value?.finops === true)

const page = useM365<MicrosoftPageBody>('/api/v1/m365/microsoft')
// why(perf): the credit days are the slow part, so they are a request of their own and the headline never waits for them.
const creditsRead = useM365<MicrosoftCreditsBody>('/api/v1/m365/microsoft/credits')
const { data, ready, loading, failed, absent } = page
const { data: credits, ready: creditsReady, failed: creditsFailed } = creditsRead

const IDLE_DAYS = LICENCE_IDLE_DAYS['m365-copilot-seats']

const headline = computed(() => {
  const text = data.value?.headline ?? ''
  const strong = data.value?.headlineStrong ?? ''
  const at = strong ? text.indexOf(strong) : -1
  return at === -1 ? { before: text, strong: '', after: '' } : { before: text.slice(0, at), strong, after: text.slice(at + strong.length) }
})

const creditRows = computed(() => {
  const split = data.value?.credits.credits
  if (!split) return []
  const usd = data.value?.credits.usd
  return [
    { key: 'assigned', label: 'On a project, by assignment', credits: split.assigned, usd: usd?.assigned ?? null },
    { key: 'tagged', label: 'On a project, tagged by the person or their default', credits: split.tagged, usd: usd?.tagged ?? null },
    { key: 'none', label: 'On no project', credits: split.none, usd: usd?.none ?? null },
  ]
})
const creditsWidest = computed(() => Math.max(1, ...creditRows.value.map((r) => r.credits)))
</script>

<template>
  <div class="max-w-[1400px] mx-auto px-4 sm:px-10 py-8 pb-20" data-testid="microsoft-page">
    <NuxtLink v-if="!inFinops" to="/reporting" class="inline-block mb-4 text-sm font-semibold text-brand-harmony underline" data-testid="microsoft-back">Back to Reporting</NuxtLink>
    <UiPageHead :eyebrow="inFinops ? 'FinOps' : 'Reporting'" title="Microsoft 365 Copilot and Cowork" class="!mb-5">
      <template v-if="ready && data?.connected && data.seats" #actions>
        <DownloadLink href="/api/v1/m365/microsoft/export" title="Seats by unit, no names" data-testid="microsoft-export">Export CSV</DownloadLink>
      </template>
    </UiPageHead>

    <p v-if="loading" class="text-sm text-carbon-2" role="status" data-testid="microsoft-loading">Reading the Microsoft figures.</p>
    <UiCard v-else-if="failed" role="alert" data-testid="microsoft-error">
      <p class="text-sm text-rag-red m-0 mb-3">The Microsoft figures could not be read.</p>
      <UiButton size="sm" @click="page.refresh()">Try again</UiButton>
    </UiCard>
    <UiCard v-else-if="absent" data-testid="microsoft-no-access">
      <p class="text-sm text-carbon-2 m-0">This page is for Admins, region admins and people with finance or FinOps report access. An Admin gives that access in Admin, Report access.</p>
    </UiCard>

    <template v-else-if="ready && data">
      <UiCard v-if="!data.connected" data-testid="microsoft-not-connected">
        <p class="text-sm text-carbon-2 m-0">{{ data.headline }}</p>
      </UiCard>

      <template v-else>
        <div class="flex flex-wrap items-center gap-2 mb-2">
          <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
          <span class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">Whole company, {{ monthLabel(data.month) }}</span>
          <PreviewBadge />
        </div>
        <p class="text-xl leading-7 font-medium text-carbon m-0 mb-6" data-testid="microsoft-headline">{{ headline.before }}<strong v-if="headline.strong" class="font-bold text-brand-harmony">{{ headline.strong }}</strong>{{ headline.after }}</p>

        <section aria-labelledby="microsoft-seats-h" class="mb-6">
          <h2 id="microsoft-seats-h" class="text-lg font-bold text-carbon m-0 mb-2">Seats: what are we paying for that nobody uses?</h2>
          <div class="grid grid-cols-1 min-[1440px]:grid-cols-[minmax(0,2.3fr)_minmax(0,1fr)] gap-3 items-start">
            <MicrosoftSeats :seats="data.seats" :month="data.month" />
            <MicrosoftSeatsOverTime :history="data.seatHistory" />
          </div>
        </section>

        <section aria-labelledby="microsoft-credits-h" class="mb-6">
          <h2 id="microsoft-credits-h" class="text-lg font-bold text-carbon m-0 mb-2">Credits: is use growing, and on what? <span class="text-sm font-medium text-carbon-2">Whole company</span></h2>
          <UiCard v-if="creditsFailed" role="alert" data-testid="microsoft-credits-error">
            <p class="text-sm text-rag-red m-0 mb-3">The credit figures could not be read. The rest of this page is not affected.</p>
            <UiButton size="sm" @click="creditsRead.refresh()">Try again</UiButton>
          </UiCard>
          <div v-else-if="creditsReady && credits" class="grid grid-cols-1 min-[1440px]:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)] gap-3 items-start">
            <MicrosoftCredits :credits="credits" />
            <MicrosoftJobFunctions :job-functions="credits.jobFunctions" :month="credits.month" />
          </div>
          <UiCard v-else class="min-h-[320px]" aria-busy="true" data-testid="microsoft-credits-loading">
            <p class="text-sm text-carbon-2 m-0" role="status">Reading the credit figures.</p>
          </UiCard>
        </section>

        <section aria-labelledby="microsoft-people-h">
          <h2 id="microsoft-people-h" class="text-lg font-bold text-carbon m-0 mb-2">Projects and people: where do the credits land, and who is held up?</h2>
          <div class="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <UiCard class="!px-6 !py-5" data-testid="microsoft-projects">
              <h3 class="text-base font-bold text-carbon m-0">Credits by project</h3>
              <p v-if="!data.credits.credits" class="text-sm text-carbon-2 mt-1 mb-0" data-testid="microsoft-projects-unknown">Not known: TokenScope has no credits per person from Microsoft for {{ monthLabel(data.month) }} yet, so it cannot tell which projects they belong to.</p>
              <template v-else>
                <p class="text-sm text-carbon-2 mt-1 mb-3" data-testid="microsoft-projects-total">
                  All Microsoft services, for the people TokenScope can name: {{ compactCredits(data.credits.credits.total) }} credits in {{ monthLabel(data.month) }}, to {{ formatDayShort(data.credits.asOf) }}. Credits not yet matched to a person are not in this figure.
                </p>
                <p v-if="data.credits.missingDays" class="text-xs text-rag-amber mt-0 mb-3" data-testid="microsoft-projects-missing">{{ peopleDaysMissing(data.credits.missingDays) }}</p>
                <ul class="list-none m-0 p-0 space-y-3">
                  <li v-for="r in creditRows" :key="r.key" :data-testid="`microsoft-credits-${r.key}`">
                    <div class="flex flex-wrap justify-between gap-x-3 text-sm">
                      <span>{{ r.label }}</span>
                      <span class="tabular-nums text-carbon-2"><strong class="text-carbon">{{ compactCredits(r.credits) }}</strong><template v-if="r.usd !== null"> · {{ usdWhole(r.usd) }}</template></span>
                    </div>
                    <div class="h-2.5 mt-1 rounded-full bg-calm-2 overflow-hidden" aria-hidden="true">
                      <div class="h-full rounded-full" :style="{ background: 'var(--lane-m365)', width: `${(r.credits / creditsWidest) * 100}%` }" />
                    </div>
                  </li>
                </ul>
                <p class="text-xs text-carbon-2 mt-3 mb-0" data-testid="microsoft-credit-price">
                  <template v-if="data.credits.usdPerCredit !== null"><EstimatedBadge /> at your credit price, {{ unitPrice(data.credits.usdPerCredit) }}.</template>
                  <template v-else>No credit price for {{ monthLabel(data.month) }}, so credits are shown without dollars. An Admin sets one in Admin, Rate cards.</template>
                </p>
              </template>
            </UiCard>

            <UiCard class="!px-6 !py-5" data-testid="microsoft-limits">
              <h3 class="text-base font-bold text-carbon m-0 mb-2">Held up at a Microsoft limit</h3>
              <p v-if="!data.limits" class="text-sm text-carbon-2 m-0" data-testid="microsoft-limits-unreadable">Microsoft's spending limits have not been read, or there is no settled day this month yet, so nobody is counted here.</p>
              <template v-else>
                <div class="grid grid-cols-2 gap-4 text-sm text-carbon-2">
                  <p class="m-0"><strong class="block text-[26px] leading-8 text-carbon tabular-nums" data-testid="microsoft-limit-count">{{ data.limits.atOrOver.toLocaleString('en-US') }}</strong> {{ data.limits.atOrOver === 1 ? 'person at their limit' : 'people at their limit' }}</p>
                  <p v-if="data.limits.atOrOver" class="m-0"><strong class="block text-[26px] leading-8 text-carbon tabular-nums" data-testid="microsoft-limit-budget">{{ data.limits.onProjectWithBudgetLeft.toLocaleString('en-US') }}</strong> of them on a project with budget left</p>
                </div>
                <p class="text-sm text-carbon-2 mt-3 mb-0">
                  TokenScope's count of credits to {{ formatDay(data.limits.asOf) }}, against the policies Microsoft reports. The limit is changed in Microsoft's admin centre.
                  <template v-if="data.limits.notCountedMixed"> {{ data.limits.notCountedMixed }} more {{ data.limits.notCountedMixed === 1 ? 'person is' : 'people are' }} under more than one limit and not counted.</template>
                  <template v-if="data.limits.partial"> Some policy groups could not be read, so the count may be low.</template>
                </p>
                <DownloadLink v-if="data.limits.onProjectWithBudgetLeft" href="/api/v1/m365/microsoft/limits/export" class="mt-3" data-testid="microsoft-download-limits">
                  Download the {{ data.limits.onProjectWithBudgetLeft === 1 ? '1 person' : `${data.limits.onProjectWithBudgetLeft.toLocaleString('en-US')} people` }}
                </DownloadLink>
              </template>
            </UiCard>

            <UiCard class="!px-6 !py-5" data-testid="microsoft-across">
              <h3 class="text-base font-bold text-carbon m-0 mb-2">Seats of people who use Claude Code</h3>
              <p v-if="!data.acrossTools || !data.seats" class="text-sm text-carbon-2 m-0" data-testid="microsoft-across-none">Not known until Copilot seats have been read.</p>
              <template v-else>
                <div class="grid grid-cols-2 gap-4 text-sm text-carbon-2">
                  <p class="m-0">
                    <strong class="block text-[26px] leading-8 text-carbon tabular-nums" data-testid="microsoft-across-both">{{ data.acrossTools.seatHoldersUsingClaudeCode.toLocaleString('en-US') }}</strong>
                    {{ data.acrossTools.seatHoldersUsingClaudeCode === 1 ? 'person has' : 'people have' }} a Copilot seat and used Claude Code this month
                  </p>
                  <template v-if="data.acrossTools.seatHoldersUsingClaudeCode">
                    <p v-if="data.acrossTools.idleInCopilot !== null" class="m-0">
                      <strong class="block text-[26px] leading-8 text-carbon tabular-nums" data-testid="microsoft-across-idle">{{ data.acrossTools.idleInCopilot.toLocaleString('en-US') }}</strong>
                      of them did not use Copilot in {{ IDLE_DAYS }} days<template v-if="data.acrossTools.idleInCopilot && data.acrossTools.idleMonthlyUsd !== null">: {{ usdWhole(data.acrossTools.idleMonthlyUsd) }} a month <EstimatedBadge /></template>
                    </p>
                    <p v-else class="m-0" data-testid="microsoft-across-idle-unknown">How many of them did not use Copilot is not known: {{ data.seats.namesHidden ? 'Microsoft hides names here.' : 'Microsoft\'s last usage report was empty.' }}</p>
                  </template>
                </div>
                <p v-if="data.acrossTools.idleInCopilot" class="text-sm text-carbon-2 mt-3 mb-0">People who already work in another tool: look at their seats first.</p>
              </template>
            </UiCard>
          </div>
        </section>

        <p class="text-sm text-carbon-2 mt-4 mb-0">{{ BU_LABEL }} figures follow each person's placement. This page covers seats and credits only: TokenScope does not estimate hours saved.</p>
      </template>
    </template>
  </div>
</template>
