<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../../components/ui/Card.vue'
import UiButton from '../../components/ui/Button.vue'
import UiPageHead from '../../components/ui/PageHead.vue'
import PreviewBadge from '../../components/m365/PreviewBadge.vue'
import EstimatedBadge from '../../components/m365/EstimatedBadge.vue'
import { useM365 } from '../../composables/useM365'
import { formatUsd } from '../../utils/money'
import { formatCredits } from '../../components/m365/types'
import { BU_LABEL, BU_LABEL_LOWER } from '#shared/reports/vocabulary'
import type { MicrosoftPageBody } from '#shared/reports/microsoft-page'

const { data: caps } = await useFetch<{ features?: string[] } | null>('/api/v1/me/capabilities', {
  key: 'me-capabilities',
  default: () => null,
})
if (caps.value?.features?.includes('m365-copilot') !== true) {
  throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true })
}
useHead({ title: 'Microsoft' })

const { data, ready, loading, failed, absent } = useM365<MicrosoftPageBody>('/api/v1/m365/microsoft')

const widest = computed(() => Math.max(1, ...(data.value?.seats?.units ?? []).map((u) => u.seats)))
const creditRows = computed(() => {
  const d = data.value
  if (!d) return []
  return [
    { key: 'assigned', label: 'On a project, by assignment', credits: d.credits.credits.assigned, usd: d.credits.usd?.assigned ?? null },
    { key: 'tagged', label: 'On a project, tagged by the person or their default', credits: d.credits.credits.tagged, usd: d.credits.usd?.tagged ?? null },
    { key: 'none', label: 'On no project', credits: d.credits.credits.none, usd: d.credits.usd?.none ?? null },
  ]
})
const creditsWidest = computed(() => Math.max(1, ...creditRows.value.map((r) => r.credits)))

function download(url: string, filename: string) {
  if (!import.meta.client) return
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
</script>

<template>
  <div class="max-w-4xl mx-auto px-4 py-8" data-testid="microsoft-page">
    <UiPageHead eyebrow="Reporting" title="Microsoft" sub="Seats, limits and where Microsoft credits land" />

    <p v-if="loading" class="text-sm text-carbon-3" role="status" data-testid="microsoft-loading">Reading the Microsoft figures.</p>
    <p v-else-if="failed" class="text-sm text-rag-red" role="alert" data-testid="microsoft-error">The Microsoft figures could not be read. Reload to try again.</p>
    <UiCard v-else-if="absent" data-testid="microsoft-no-access">
      <p class="text-sm text-carbon-2">This page is for admins and for people with a finance report grant.</p>
    </UiCard>

    <template v-else-if="ready && data">
      <UiCard v-if="!data.connected" data-testid="microsoft-not-connected">
        <p class="text-sm text-carbon-2">{{ data.headline }}</p>
      </UiCard>

      <template v-else>
        <UiCard accent="vision" class="mb-6">
          <div class="flex flex-wrap items-center gap-2 mb-2">
            <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
            <span class="text-[11px] font-bold uppercase tracking-wide text-carbon-3">{{ data.scope.name }}, {{ data.month }}</span>
            <PreviewBadge />
          </div>
          <p class="text-lg font-semibold text-carbon" data-testid="microsoft-headline">{{ data.headline }}</p>
        </UiCard>

        <UiCard class="mb-6" data-testid="microsoft-seats">
          <h2 class="text-sm font-semibold text-carbon-1 mb-1">Copilot seats by {{ BU_LABEL_LOWER }}</h2>
          <p v-if="!data.seats" class="text-xs text-carbon-3">Seat counts appear after the next complete directory read, which includes each person's licences.</p>
          <template v-else>
            <p class="text-xs text-carbon-3 mb-3">
              Microsoft shows how many licensed people were active. We add the seat price and the {{ BU_LABEL_LOWER }}.
              <template v-if="data.seats.reportRefreshDate"> Use in the 28 days to {{ data.seats.reportRefreshDate }}.</template>
            </p>
            <p v-if="data.seats.namesHidden" class="text-xs text-carbon-3 mb-3" data-testid="microsoft-names-hidden">
              Your tenant hides names in usage reports, so idle seats are a company estimate (seats minus people the report shows active) and there is no split by {{ BU_LABEL_LOWER }} or list of names.
            </p>
            <ul v-if="data.seats.units.length" class="space-y-2" data-testid="microsoft-seat-units">
              <li v-for="u in data.seats.units" :key="u.orgUnitId ?? 'none'">
                <div class="flex flex-wrap justify-between gap-x-3 text-sm">
                  <span class="font-semibold">{{ u.unitName ?? 'Not in TokenScope yet' }}</span>
                  <span class="tabular-nums text-carbon-2">
                    {{ u.seats }} seats<template v-if="u.idle !== null">, {{ u.idle }} idle</template><template v-if="u.idleMonthlyUsd !== null"> · {{ formatUsd(u.idleMonthlyUsd) }} a month</template>
                  </span>
                </div>
                <div class="relative h-2 mt-1 rounded-full bg-calm-2 overflow-hidden" aria-hidden="true">
                  <div class="absolute inset-y-0 left-0 rounded-full" style="background: var(--lane-m365); opacity: 0.35" :style="{ width: (u.seats / widest) * 100 + '%' }" />
                  <div v-if="u.idle !== null" class="absolute inset-y-0 left-0 rounded-full bg-rag-amber" :style="{ width: (u.idle / widest) * 100 + '%' }" />
                </div>
              </li>
            </ul>
            <p v-else class="text-xs text-carbon-3">No seats in this scope.</p>
            <p class="text-[11px] text-carbon-3 mt-2" data-testid="microsoft-seat-cost">
              <template v-if="data.seats.seatPriced">Idle cost at your seat price: indicative, never charged. <EstimatedBadge /></template>
              <template v-else>No seat price for {{ data.month }}, so no idle cost. Set one under Admin, Rate cards.</template>
            </p>
            <div v-if="data.canDownload && !data.seats.namesHidden && data.seats.idle" class="mt-3">
              <UiButton size="sm" data-testid="microsoft-download-idle" @click="download('/api/v1/m365/microsoft/idle-seats/export', 'tokenscope-idle-copilot-seats.csv')">
                Download the {{ data.seats.idle }} idle seat{{ data.seats.idle === 1 ? '' : 's' }}
              </UiButton>
            </div>
          </template>
        </UiCard>

        <UiCard class="mb-6" data-testid="microsoft-credits">
          <h2 class="text-sm font-semibold text-carbon-1 mb-1">Microsoft 365 Copilot credits this month, by how they reached a project</h2>
          <p class="text-xs text-carbon-3 mb-3">Credits attributed to people, across every service Microsoft meters. {{ formatCredits(data.credits.credits.total) }} so far; credits not yet attributed to a person are not in this figure.</p>
          <ul class="space-y-2">
            <li v-for="r in creditRows" :key="r.key" :data-testid="`microsoft-credits-${r.key}`">
              <div class="flex flex-wrap justify-between gap-x-3 text-sm">
                <span>{{ r.label }}</span>
                <span class="tabular-nums text-carbon-2">
                  {{ formatCredits(r.credits) }}<template v-if="r.usd !== null"> · {{ formatUsd(r.usd) }} <EstimatedBadge /></template>
                </span>
              </div>
              <div class="relative h-2 mt-1 rounded-full bg-calm-2 overflow-hidden" aria-hidden="true">
                <div class="absolute inset-y-0 left-0 rounded-full" style="background: var(--lane-m365)" :style="{ width: (r.credits / creditsWidest) * 100 + '%' }" />
              </div>
            </li>
          </ul>
          <p v-if="!data.credits.creditPriced" class="text-[11px] text-carbon-3 mt-2">No credit price for {{ data.month }}, so credits are shown without dollars. Set one under Admin, Rate cards.</p>
        </UiCard>

        <UiCard class="mb-6" data-testid="microsoft-limits">
          <h2 class="text-sm font-semibold text-carbon-1 mb-1">At their Microsoft limit</h2>
          <p v-if="!data.limits" class="text-xs text-carbon-3" data-testid="microsoft-limits-unreadable">Microsoft's spending limits have not been read, or there is no settled day this month yet, so nobody is counted here.</p>
          <template v-else>
            <dl class="grid grid-cols-2 gap-4 text-sm">
              <div>
                <dt class="text-[11px] text-carbon-3">People at their limit</dt>
                <dd class="text-2xl font-bold tabular-nums" data-testid="microsoft-limit-count">{{ data.limits.atOrOver }}</dd>
              </div>
              <div>
                <dt class="text-[11px] text-carbon-3">Of them, on a project with budget left</dt>
                <dd class="text-2xl font-bold tabular-nums" data-testid="microsoft-limit-budget">{{ data.limits.onProjectWithBudgetLeft }}</dd>
              </div>
            </dl>
            <p class="text-[11px] text-carbon-3 mt-2">
              By TokenScope's count of credits to {{ data.limits.asOf }} against the policies Microsoft reports.
              <template v-if="data.limits.notCountedMixed"> {{ data.limits.notCountedMixed }} more are under more than one limit and are not counted.</template>
              <template v-if="data.limits.partial"> Some policy groups could not be read, so the count may be low.</template>
            </p>
            <div v-if="data.canDownload && data.limits.onProjectWithBudgetLeft" class="mt-3">
              <UiButton size="sm" data-testid="microsoft-download-limits" @click="download('/api/v1/m365/microsoft/limits/export', 'tokenscope-microsoft-limits.csv')">
                Download the {{ data.limits.onProjectWithBudgetLeft }}
              </UiButton>
            </div>
          </template>
        </UiCard>

        <UiCard data-testid="microsoft-across">
          <h2 class="text-sm font-semibold text-carbon-1 mb-1">The same people across tools</h2>
          <p v-if="!data.acrossTools" class="text-xs text-carbon-3">Not available yet.</p>
          <dl v-else class="grid grid-cols-2 gap-4 text-sm">
            <div>
              <dt class="text-[11px] text-carbon-3">Have a Copilot seat and used Claude Code this month</dt>
              <dd class="text-2xl font-bold tabular-nums" data-testid="microsoft-across-both">{{ data.acrossTools.seatHoldersUsingClaudeCode }}</dd>
            </div>
            <div>
              <dt class="text-[11px] text-carbon-3">Of them, did not use Copilot in 28 days</dt>
              <dd v-if="data.acrossTools.idleInCopilot !== null" class="text-2xl font-bold tabular-nums" data-testid="microsoft-across-idle">
                {{ data.acrossTools.idleInCopilot }}<span v-if="data.acrossTools.idleMonthlyUsd !== null" class="text-sm font-normal"> · {{ formatUsd(data.acrossTools.idleMonthlyUsd) }} a month <EstimatedBadge /></span>
              </dd>
              <dd v-else class="text-xs text-carbon-3" data-testid="microsoft-across-idle-unknown">Not known: Microsoft hides names, or seats have not been read.</dd>
            </div>
          </dl>
        </UiCard>
        <p class="text-[11px] text-carbon-3 mt-4">{{ BU_LABEL }} figures follow the person's placement. Lists of people are for admins.</p>
      </template>
    </template>
  </div>
</template>
