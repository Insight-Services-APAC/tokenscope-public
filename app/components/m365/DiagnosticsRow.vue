<script setup lang="ts">
import { computed } from 'vue'
import PreviewBadge from './PreviewBadge.vue'
import { useM365 } from '../../composables/useM365'
import { fmtInstant } from '../../composables/useFormat'
import { useViewerZone } from '../../composables/useViewerZone'
import { formatCredits, type M365ReadState } from './types'

interface Diag {
  connected: boolean
  reads: M365ReadState[]
  month: string
  missingDays: string[]
  provisionalDays: number
  otherFundingClasses: string[]
  serviceMinusFunding: number | null
  sums: {
    months: Array<{ month: string; daysLoaded: number; serviceCredits: number; fundingCredits: number | null; difference: number | null; repeatedRowsDropped: number }>
    days: Array<{ day: string; state: string; serviceCredits: number | null; repeatedRowsDropped: number }>
  }
  seats: { readAt: string; reportRefreshDate: string | null; licencesReadAt: string | null; namesHidden: boolean; notInTokenScope: number | null } | null
  reconciliation: {
    companyLineUsd: number | null
    unitIndicativeUsd: number
    signedUsd: number | null
    incomplete: boolean
  } | null
  perPerson: {
    days: { complete: number; provisional: number; missing: number; unavailable: number }
    people: number
    credits: number
    notIngested: { people: number; credits: number }
    overrunDays: number
    sessionReadsQueued: number
    limits: { readable: boolean; partial: boolean; policies: 'never' | 'ok' | 'denied' | 'failed'; groups: 'none' | 'ok' | 'denied' | 'failed'; readAt: string | null }
  } | null
}

const { data, absent, ready, failed } = useM365<Diag>('/api/v1/admin/diagnostics/m365')
const { timeZone } = useViewerZone()
const d = computed(() => (ready.value ? data.value : null))

function readLine(r: M365ReadState): string {
  if (r.stale) return `Microsoft changed this report (${r.schemaDetail ?? 'shape check failed'}); figures are the last good ones`
  if (r.permission === 'missing') return `permission ${r.permissionName} missing`
  if (r.lastError) return `last attempt failed: ${r.lastError}`
  return r.lastGoodAt ? `last good read ${fmtInstant(r.lastGoodAt, timeZone.value)}` : 'not read yet'
}

const POLICY_WORDS = { never: 'not read yet', ok: 'read', denied: 'refused (permission)', failed: 'last attempt failed' } as const
const GROUP_WORDS = { none: 'no group limits', ok: 'group members read', denied: 'group members refused (permission)', failed: 'group members failed' } as const
function limitsLine(l: NonNullable<Diag['perPerson']>['limits']): string {
  const when = l.readAt ? `, ${fmtInstant(l.readAt, timeZone.value)}` : ''
  return `Spending policies ${POLICY_WORDS[l.policies]}${when}; ${GROUP_WORDS[l.groups]}.${l.readable ? (l.partial ? ' Limit counts are partial.' : '') : ' No limit counts are shown.'}`
}
</script>

<template>
  <div v-if="!absent && (ready || failed)" class="mb-4 text-sm text-carbon-2" data-testid="diag-m365">
    <div class="flex items-center gap-2 font-semibold text-carbon"><span>Microsoft 365 Copilot</span><PreviewBadge /></div>
    <p v-if="failed" class="text-rag-red" role="alert">The Microsoft 365 diagnostics could not be read.</p>
    <p v-else-if="d && !d.connected">Not connected.</p>
    <template v-else-if="d">
      <ul class="text-[12px]">
        <li v-for="r in d.reads" :key="r.read" :class="r.stale || r.permission === 'missing' ? 'text-rag-red' : ''">{{ r.gives }}: {{ readLine(r) }}</li>
      </ul>
      <p class="text-[12px] text-carbon-3">
        {{ d.month }}: {{ d.missingDays.length ? `${d.missingDays.length} day(s) not reported yet (${d.missingDays.slice(0, 5).join(', ')}${d.missingDays.length > 5 ? ', ...' : ''})` : 'every completed day reported' }},
        {{ d.provisionalDays }} still settling.
        <template v-if="d.serviceMinusFunding !== null">Service credits minus the funding report: {{ d.serviceMinusFunding >= 0 ? '+' : '' }}{{ formatCredits(d.serviceMinusFunding) }}.</template>
      </p>
      <div v-if="d.sums.months.length" class="text-[12px] text-carbon-3 mt-1" data-testid="diag-m365-sums">
        <table class="w-full text-[12px] tabular-nums">
          <caption class="text-left">The two reports added up: the service report is daily, the funding report is monthly.</caption>
          <thead>
            <tr class="text-left">
              <th scope="col" class="pr-3">Month</th>
              <th scope="col" class="pr-3 text-right">Days loaded</th>
              <th scope="col" class="pr-3 text-right">Service credits (sum of days)</th>
              <th scope="col" class="pr-3 text-right">Funding report</th>
              <th scope="col" class="pr-3 text-right">Difference</th>
              <th scope="col" class="text-right">Repeated rows dropped</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in d.sums.months" :key="s.month" :data-testid="`diag-m365-sums-${s.month}`">
              <th scope="row" class="pr-3 text-left font-medium">{{ s.month }}</th>
              <td class="pr-3 text-right">{{ s.daysLoaded }}</td>
              <td class="pr-3 text-right">{{ formatCredits(s.serviceCredits) }}</td>
              <td class="pr-3 text-right">{{ s.fundingCredits === null ? 'no report' : formatCredits(s.fundingCredits) }}</td>
              <td class="pr-3 text-right">{{ s.difference === null ? 'n/a' : `${s.difference >= 0 ? '+' : ''}${formatCredits(s.difference)}` }}</td>
              <td class="text-right">{{ s.repeatedRowsDropped }}</td>
            </tr>
          </tbody>
        </table>
        <details v-if="d.sums.days.length" class="mt-1">
          <summary class="cursor-pointer">Service credits by day, {{ d.month }}</summary>
          <ul data-testid="diag-m365-sums-days">
            <li v-for="x in d.sums.days" :key="x.day">
              {{ x.day }}: {{ x.serviceCredits === null ? x.state : formatCredits(x.serviceCredits) }}<template v-if="x.repeatedRowsDropped">, {{ x.repeatedRowsDropped }} repeated row(s) dropped</template>
            </li>
          </ul>
        </details>
      </div>
      <p v-if="d.reconciliation" class="text-[12px] text-carbon-3" data-testid="diag-m365-signed">
        <template v-if="d.reconciliation.signedUsd !== null">
          Company line minus the Business Units' indicative amounts (people in no unit stay in the remainder): {{ d.reconciliation.signedUsd < 0 ? '-' : '' }}${{ Math.abs(d.reconciliation.signedUsd).toFixed(2) }}<template v-if="d.reconciliation.signedUsd < 0"> (the funding report has not caught up; the screen shows $0.00)</template>.
        </template>
        <template v-else>Company line minus the Business Units' indicative amounts: not available, the company line is not priced or not reported yet.</template>
      </p>
      <p v-if="d.otherFundingClasses.length" class="text-[12px] text-rag-amber" data-testid="diag-m365-other-classes">
        Funding classes counted but never charged: {{ d.otherFundingClasses.join(', ') }}.
      </p>
      <div v-if="d.perPerson" class="text-[12px] text-carbon-3 mt-1" data-testid="diag-m365-per-person">
        <p>
          Per person, {{ d.month }}: {{ d.perPerson.days.complete }} day(s) settled, {{ d.perPerson.days.provisional }} settling, {{ d.perPerson.days.missing }} missing<template v-if="d.perPerson.days.unavailable">, {{ d.perPerson.days.unavailable }} unavailable from Microsoft</template>;
          up to {{ d.perPerson.people.toLocaleString('en-US') }} people a day, {{ formatCredits(d.perPerson.credits) }} in all.
        </p>
        <p :class="d.perPerson.notIngested.people ? 'text-rag-amber' : ''">
          <template v-if="d.perPerson.notIngested.people">Not added yet (the ramp step): up to {{ d.perPerson.notIngested.people.toLocaleString('en-US') }} people a day, {{ formatCredits(d.perPerson.notIngested.credits) }}. Their credits are in the company figure, not per person.</template>
          <template v-else>Everyone Microsoft named is in TokenScope.</template>
        </p>
        <p>
          {{ d.perPerson.overrunDays }} day(s) whose sessions add up to more than the day (kept whole, no sessions);
          {{ d.perPerson.sessionReadsQueued }} session read(s) queued.
        </p>
        <p :class="d.perPerson.limits.policies === 'denied' || d.perPerson.limits.groups === 'denied' ? 'text-rag-red' : ''">{{ limitsLine(d.perPerson.limits) }}</p>
      </div>
      <p v-if="d.seats" class="text-[12px] text-carbon-3">
        Seats read {{ fmtInstant(d.seats.readAt, timeZone) }}, report to {{ d.seats.reportRefreshDate ?? 'unknown' }}<template v-if="d.seats.namesHidden">; the tenant hides names, so no per-person match</template>;
        <template v-if="d.seats.licencesReadAt">seat holders from the directory read of {{ fmtInstant(d.seats.licencesReadAt, timeZone) }}; {{ d.seats.notInTokenScope }} seat holder(s) not in TokenScope yet.</template>
        <template v-else>no complete directory read with licences yet, so no seat counts.</template>
      </p>
    </template>
  </div>
</template>
