<script setup lang="ts">
import { computed } from 'vue'
import UiCard from '../ui/Card.vue'
import PreviewBadge from './PreviewBadge.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import { useM365 } from '../../composables/useM365'
import { formatUsd } from '../../utils/money'
import { formatCredits, type M365FinanceBody } from './types'
import { monthLabel } from '../reporting/window-labels'

const props = defineProps<{ month: string }>()

const { data, absent, ready, failed, loading } = useM365<M365FinanceBody>('/api/v1/m365/finance', () => ({ month: props.month }))

const m = computed(() => (ready.value ? data.value : null))
const maxDay = computed(() => Math.max(1, ...(m.value?.days ?? []).map((d) => d.credits ?? 0)))
const serviceTotal = computed(() => (m.value?.services ?? []).reduce((a, s) => a + s.credits, 0))

const SERVICE_NAMES: Record<string, string> = { cowork: 'Cowork', workiq: 'Work IQ', copilotchat: 'Copilot Chat', copilotstudio: 'Copilot Studio' }
const serviceName = (id: string) => SERVICE_NAMES[id.toLowerCase().replace(/[^a-z]/g, '')] ?? id

const SHADES = ['var(--lane-m365)', '#2fa89b', '#6cc4ba', '#a8ddd6']
const shade = (i: number) => SHADES[Math.min(i, SHADES.length - 1)]

const RUNOUT_REASON: Record<string, string> = {
  'too-few-days': 'Fewer than 3 settled days this month, so there is no projection yet.',
  'no-funding': 'No funding report for this month yet.',
  'no-prepaid-balance': 'No prepaid balance read yet.',
  'no-burn': 'No prepaid credits used in the last 7 settled days.',
}

const dayLabel = (d: { day: string; state: string; credits: number | null }) =>
  d.state === 'missing' || d.state === 'unavailable' || d.state === 'not-read'
    ? `${d.day}: missing, not reported by Microsoft yet`
    : `${d.day}: ${formatCredits(d.credits ?? 0)}${d.state === 'provisional' ? ', still settling' : ''}`
</script>

<template>
  <UiCard v-if="loading" class="mt-6" data-testid="m365-finance-loading" aria-busy="true">
    <div class="flex flex-wrap items-center gap-2 mb-1">
      <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
      <h3 class="text-base font-bold text-carbon">Microsoft 365 Copilot</h3>
      <PreviewBadge />
    </div>
    <p class="text-sm text-carbon-3" role="status">Loading the Microsoft 365 figures.</p>
  </UiCard>

  <UiCard v-else-if="!absent && (ready || failed)" class="mt-6" data-testid="m365-finance">
    <div class="flex flex-wrap items-center gap-2 mb-1">
      <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
      <h3 class="text-base font-bold text-carbon">Microsoft 365 Copilot</h3>
      <PreviewBadge />
      <span v-if="m" class="text-xs text-carbon-3">{{ monthLabel(m.month) }}</span>
    </div>

    <p v-if="failed" class="text-sm text-rag-red" role="alert">Microsoft 365 figures could not be read. Reload the page to try again.</p>

    <p v-else-if="m && !m.connected" class="text-sm text-carbon-3" data-testid="m365-finance-not-connected">
      Microsoft 365 is not connected. An admin connects it in Admin, Providers.
    </p>

    <template v-else-if="m">
      <p v-if="m.stale.length" class="text-sm text-rag-red mb-2" role="status" data-testid="m365-finance-stale">
        Microsoft changed a Copilot credits report. The figures below are the last good ones until TokenScope is updated.
      </p>

      <div class="grid gap-1 sm:grid-cols-[1fr_auto] items-baseline border-b border-calm-2 pb-3 mb-3" data-testid="m365-finance-line">
        <div>
          <div class="text-sm font-semibold text-carbon">Chargeback: whole company, not split</div>
          <div class="text-xs text-carbon-3">Prepaid and paid overage credits. Counted beside the bill above, never added to it: Microsoft gives no bill here.</div>
        </div>
        <div class="text-right">
          <div class="text-lg font-extrabold tabular-nums">{{ formatCredits(m.chargeback.credits) }}</div>
          <div v-if="m.chargeback.usd !== null" class="text-sm tabular-nums">
            {{ formatUsd(m.chargeback.usd) }} <EstimatedBadge />
          </div>
          <div v-else class="text-xs text-carbon-3" data-testid="m365-finance-no-price">No dollar figure: {{ m.chargeback.incomplete.join('; ') }}.</div>
          <div v-if="m.chargeback.repricedOn" class="text-[11px] text-carbon-3">price set {{ m.chargeback.repricedOn.slice(0, 10) }}</div>
        </div>
      </div>

      <p v-if="m.missingDays.length" class="text-xs text-rag-amber mb-3" data-testid="m365-finance-missing">
        {{ m.missingDays.length }} day{{ m.missingDays.length === 1 ? '' : 's' }} not reported by Microsoft yet: the credits per service are incomplete for the month.
      </p>

      <div class="grid gap-6 md:grid-cols-2">
        <section aria-labelledby="m365-funding-h">
          <h4 id="m365-funding-h" class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">How it was funded</h4>
          <p v-if="!m.funding.length" class="text-sm text-carbon-3 italic">No funding report for the month yet.</p>
          <table v-else class="w-full text-sm" data-testid="m365-funding">
            <thead class="sr-only"><tr><th scope="col">Funding class</th><th scope="col">Credits</th><th scope="col">Charged</th></tr></thead>
            <tbody>
              <tr v-for="f in m.funding" :key="f.fundingClass" class="border-t border-calm-2">
                <td class="py-1 pr-2">{{ f.fundingClass }}</td>
                <td class="py-1 pr-2 text-right tabular-nums">{{ formatCredits(f.credits) }}</td>
                <td class="py-1 text-xs" :class="f.charged ? 'text-carbon' : 'text-carbon-3'">{{ f.charged ? 'charged' : 'counted, never charged' }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section aria-labelledby="m365-services-h">
          <h4 id="m365-services-h" class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">Credits by service</h4>
          <p v-if="!m.services.length" class="text-sm text-carbon-3 italic">No service credits for the month yet.</p>
          <template v-else>
            <div class="flex h-3 rounded overflow-hidden mb-2" aria-hidden="true">
              <span v-for="(s, i) in m.services" :key="s.serviceId" :style="{ width: `${(100 * s.credits) / serviceTotal}%`, background: shade(i) }" />
            </div>
            <ul class="text-sm" data-testid="m365-services">
              <li v-for="(s, i) in m.services" :key="s.serviceId" class="flex items-center gap-2">
                <span class="inline-block w-2.5 h-2.5 rounded-sm" :style="{ background: shade(i) }" aria-hidden="true" />
                <span class="flex-1">{{ serviceName(s.serviceId) }}</span>
                <span class="tabular-nums">{{ formatCredits(s.credits) }}</span>
              </li>
            </ul>
          </template>
        </section>
      </div>

      <section aria-labelledby="m365-days-h" class="mt-6">
        <h4 id="m365-days-h" class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">Credits per day</h4>
        <div class="flex items-end gap-px h-24" role="img" :aria-label="`Credits per day in ${monthLabel(m.month)}`" data-testid="m365-days">
          <span
            v-for="d in m.days"
            :key="d.day"
            class="flex-1 min-w-[3px] rounded-t-sm"
            :title="dayLabel(d)"
            :class="d.credits === null ? 'border border-dashed border-carbon-3 h-full bg-transparent' : ''"
            :style="d.credits === null ? {} : {
              height: `${Math.max(2, (100 * d.credits) / maxDay)}%`,
              background: d.state === 'provisional' ? 'repeating-linear-gradient(45deg, var(--lane-m365) 0 3px, transparent 3px 6px)' : 'var(--lane-m365)',
            }"
          />
        </div>
        <ul class="sr-only">
          <li v-for="d in m.days" :key="d.day">{{ dayLabel(d) }}</li>
        </ul>
        <p class="text-[11px] text-carbon-3 mt-1">Hatched: still settling. Dashed outline: not reported by Microsoft yet. Days are UTC.</p>
      </section>

      <section v-if="m.runout" aria-labelledby="m365-runout-h" class="mt-6" data-testid="m365-runout">
        <h4 id="m365-runout-h" class="text-xs font-bold uppercase tracking-wide text-carbon-3 mb-1">Prepaid credits</h4>
        <p v-if="m.balance.prepaidRemaining !== null" class="text-sm">
          {{ formatCredits(m.balance.prepaidRemaining) }} left on {{ m.balance.day }} (the daily balance snapshot, not tied to the billing month).
        </p>
        <p v-if="m.runout.kind === 'projection'" class="text-sm">
          At {{ formatCredits(m.runout.dailyBurn) }} a day, they run out in about {{ m.runout.days }} day{{ m.runout.days === 1 ? '' : 's' }}.
          <span class="text-xs text-carbon-3">TokenScope's projection from the last {{ m.runout.basisDays.length }} settled days, not a Microsoft figure.</span>
        </p>
        <p v-else class="text-sm text-carbon-3">{{ RUNOUT_REASON[m.runout.reason] }}</p>
      </section>
    </template>
  </UiCard>
</template>
