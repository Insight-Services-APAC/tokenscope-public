<script setup lang="ts">
import { ref } from 'vue'
import UiCard from '../ui/Card.vue'
import UiButton from '../ui/Button.vue'
import PreviewBadge from './PreviewBadge.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import { useM365 } from '../../composables/useM365'
import { apiErrorDetail } from '../../composables/useApiError'
import { formatUsd } from '../../utils/money'
import { showMoreLabel } from '../../utils/people-paging'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { formatCredits, type M365SummaryBody, type M365SeatUnit } from './types'

const IDLE_URL: string = '/api/v1/m365/seats/idle'

const props = withDefaults(defineProps<{ units?: boolean; canSeeFinance?: boolean }>(), { units: false, canSeeFinance: false })

const { data, absent, ready } = useM365<M365SummaryBody>('/api/v1/m365/summary')
const seatsRead = props.units ? useM365<{ reportRefreshDate: string | null; namesHidden: boolean; month: string; priced: boolean; units: M365SeatUnit[] }>('/api/v1/m365/seats') : null

type Idle = { name: string; email: string | null; unitName: string | null; lastActivity: string | null; inTokenScope: boolean }
type IdlePage = { people: Idle[]; total: number; matched: number; nextCursor: string | null; checksum: string }
const idle = ref<Idle[] | null>(null)
const idleTotal = ref(0)
const idleMatched = ref(0)
const idleNext = ref<string | null>(null)
const idleSearch = ref('')
const idleChecksum = ref<string | null>(null)
const idleReloaded = ref(false)
const idleError = ref<string | null>(null)
const idleBusy = ref(false)

async function loadIdle(opts: { more?: boolean } = {}) {
  idleBusy.value = true
  idleError.value = null
  try {
    const q = idleSearch.value.trim()
    const query: Record<string, string> = {}
    if (q) query.q = q
    if (opts.more && idleNext.value) {
      query.after = idleNext.value
      query.limit = '50'
    }
    let page = await $fetch<IdlePage>(IDLE_URL, { query })
    idleReloaded.value = false
    if (opts.more && page.checksum !== idleChecksum.value) {
      delete query.after
      delete query.limit
      page = await $fetch<IdlePage>(IDLE_URL, { query })
      opts = {}
      idleReloaded.value = true
    }
    idleChecksum.value = page.checksum
    idle.value = opts.more && idle.value ? [...idle.value, ...page.people] : page.people
    idleTotal.value = page.total
    idleMatched.value = page.matched
    idleNext.value = page.nextCursor
  } catch (e) {
    idleError.value = apiErrorDetail(e, 'The idle seats could not be read.')
  } finally {
    idleBusy.value = false
  }
}
const showIdle = () => loadIdle()
</script>

<template>
  <UiCard v-if="!absent && ready && data && data.connected" data-testid="m365-company-card">
    <div class="flex flex-wrap items-center gap-2 mb-1">
      <span class="inline-block w-2.5 h-2.5 rounded-full" style="background: var(--lane-m365)" aria-hidden="true" />
      <h3 class="text-sm font-semibold text-carbon-1">Microsoft 365 Copilot</h3>
      <PreviewBadge />
    </div>
    <p class="text-[11px] text-carbon-3 italic mb-3">Whole company, not split by person yet, so it is not in the {{ BU_LABEL }} or region totals here.</p>

    <p v-if="data.stale" class="text-xs text-rag-red mb-2" role="status">Microsoft changed a Copilot report: these are the last good figures.</p>

    <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
      <div>
        <dt class="text-[11px] text-carbon-3">Credits this month</dt>
        <dd class="font-bold tabular-nums" data-testid="m365-company-credits">{{ formatCredits(data.serviceCredits) }}</dd>
        <dd v-if="data.missingDays" class="text-[11px] text-rag-amber">{{ data.missingDays }} day{{ data.missingDays === 1 ? '' : 's' }} not reported yet</dd>
      </div>
      <div>
        <dt class="text-[11px] text-carbon-3">Chargeback, whole company</dt>
        <dd v-if="data.chargeback.usd !== null" class="font-bold tabular-nums">{{ formatUsd(data.chargeback.usd) }} <EstimatedBadge /></dd>
        <dd v-else class="text-[11px] text-carbon-3">{{ formatCredits(data.chargeback.credits) }}; no dollar figure ({{ data.chargeback.incomplete.join('; ') }})</dd>
      </div>
      <div v-if="data.seats" class="col-span-2" data-testid="m365-company-seats">
        <dt class="text-[11px] text-carbon-3">Copilot seats</dt>
        <dd v-if="data.seats.seats === null" class="text-[11px] text-carbon-3" data-testid="m365-seats-waiting">
          Seat counts appear after the next complete directory read, which now includes each person's licences.
        </dd>
        <dd v-else class="tabular-nums">
          {{ data.seats.seats }} seats,
          <template v-if="data.seats.idle !== null">{{ data.seats.idle }} idle{{ data.seats.idleIsEstimate ? ' (estimate)' : '' }}</template>
          <template v-else>idle count not available</template>
          <span v-if="data.seats.reportRefreshDate" class="text-[11px] text-carbon-3"> · no use in the 28 days to {{ data.seats.reportRefreshDate }}</span>
        </dd>
        <dd v-if="data.seats.idleMonthlyUsd !== null" class="text-[11px]">Idle seats cost {{ formatUsd(data.seats.idleMonthlyUsd) }} a month <EstimatedBadge /> (indicative, never charged)</dd>
        <dd v-if="data.seats.namesHidden" class="text-[11px] text-carbon-3">Your tenant hides names in usage reports, so the idle count is a company estimate: seats minus the people the report shows active in its last 28 days. Someone whose licence was removed in that time still counts as active, so it can read low. There is no split by {{ BU_LABEL }}.</dd>
      </div>
    </dl>

    <template v-if="seatsRead && !seatsRead.absent.value && seatsRead.ready.value && seatsRead.data.value && seatsRead.data.value.units.length">
      <table class="w-full text-sm mt-4" data-testid="m365-seat-units">
        <caption class="text-left text-[11px] font-bold uppercase tracking-wide text-carbon-3 mb-1">Copilot seats by {{ BU_LABEL }}</caption>
        <thead>
          <tr class="text-left text-[11px] text-carbon-3">
            <th scope="col" class="py-1 pr-2 font-normal">{{ BU_LABEL }}</th>
            <th scope="col" class="py-1 pr-2 font-normal text-right">Seats</th>
            <th scope="col" class="py-1 pr-2 font-normal text-right">Idle</th>
            <th scope="col" class="py-1 font-normal text-right">Idle cost a month</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="u in seatsRead.data.value.units" :key="u.orgUnitId ?? 'none'" class="border-t border-calm-2">
            <td class="py-1 pr-2">{{ u.unitName ?? 'Not in TokenScope yet' }}</td>
            <td class="py-1 pr-2 text-right tabular-nums">{{ u.seats }}</td>
            <td class="py-1 pr-2 text-right tabular-nums">{{ u.idle ?? '·' }}</td>
            <td class="py-1 text-right tabular-nums">{{ u.idleMonthlyUsd !== null ? formatUsd(u.idleMonthlyUsd) : '·' }}</td>
          </tr>
        </tbody>
      </table>
      <p class="text-[11px] text-carbon-3 mt-1" data-testid="m365-seat-units-cost">
        <template v-if="seatsRead.data.value.priced">Idle cost at your seat price for {{ seatsRead.data.value.month }}: estimated, indicative, never charged. <EstimatedBadge /></template>
        <template v-else>No seat price for {{ seatsRead.data.value.month }}, so no idle cost. Set one under Admin, Rate cards.</template>
      </p>
      <p v-if="!seatsRead.data.value.namesHidden && seatsRead.data.value.reportRefreshDate === null" class="text-xs text-carbon-3 mt-3" data-testid="m365-idle-unknown">Who holds an idle seat is not known: Microsoft’s last usage report was empty.</p>
      <div v-else-if="!seatsRead.data.value.namesHidden" class="mt-3">
        <UiButton v-if="idle === null" size="sm" kind="ghost" :disabled="idleBusy" data-testid="m365-show-idle" @click="showIdle">Show idle seat holders</UiButton>
        <p v-if="idleError" class="text-xs text-rag-red" role="alert">{{ idleError }}</p>
        <form v-if="idle !== null && (idleTotal > idle.length || idleSearch)" class="flex gap-2 items-center mb-2" role="search" @submit.prevent="loadIdle()">
          <label class="text-xs text-carbon-3" for="m365-idle-search">Find a person</label>
          <input id="m365-idle-search" v-model="idleSearch" type="search" maxlength="200" class="text-sm border border-calm-2 rounded px-2 py-1" data-testid="m365-idle-search">
          <UiButton size="sm" kind="ghost" type="submit" :disabled="idleBusy">Find</UiButton>
        </form>
        <p v-if="idle !== null && idle.length" class="text-xs text-carbon-3" data-testid="m365-idle-count" aria-live="polite">
          {{ idleSearch.trim() ? `${idle.length} shown of ${idleMatched} matching (${idleTotal} idle seat holders)` : `${idle.length} shown of ${idleTotal} idle seat holders, longest idle first` }}
        </p>
        <p v-if="idleReloaded" class="text-xs text-carbon-3" role="status">The list changed since it was opened, so it is shown again from the top.</p>
        <p v-if="idle && !idle.length" class="text-xs text-carbon-3">{{ idleSearch.trim() ? 'Nobody matches.' : 'No idle seats.' }}</p>
        <ul v-else-if="idle" class="text-sm divide-y divide-calm-2" data-testid="m365-idle-list">
          <li v-for="p in idle" :key="(p.email ?? '') + p.name" class="py-1 flex flex-wrap gap-x-3">
            <span class="font-semibold">{{ p.name }}</span>
            <span class="text-xs text-carbon-3">{{ p.email }}</span>
            <span class="text-xs">{{ p.unitName ?? 'not in TokenScope' }}</span>
            <span class="text-xs text-carbon-3">{{ p.lastActivity ? `last used ${p.lastActivity}` : 'no use in the report' }}</span>
          </li>
        </ul>
        <UiButton v-if="idleNext" size="sm" kind="ghost" class="mt-2" :disabled="idleBusy" data-testid="m365-idle-more" @click="loadIdle({ more: true })">{{ showMoreLabel((idleSearch.trim() ? idleMatched : idleTotal) - (idle?.length ?? 0)) }}</UiButton>
      </div>
    </template>

    <NuxtLink v-if="data.canOpenFullPage" to="/finops/microsoft" class="inline-block mt-3 mr-4 text-xs font-semibold text-brand-harmony" data-testid="m365-open-full">See Microsoft 365 Copilot in full</NuxtLink>
    <NuxtLink v-if="canSeeFinance" to="/reporting?scope=finance" class="inline-block mt-3 text-xs font-semibold text-brand-harmony">Microsoft 365 on Finance</NuxtLink>
  </UiCard>
</template>
