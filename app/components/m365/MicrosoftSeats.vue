<script setup lang="ts">
import { computed, ref } from 'vue'
import UiCard from '../ui/Card.vue'
import DownloadLink from './DownloadLink.vue'
import EstimatedBadge from './EstimatedBadge.vue'
import { LICENCE_IDLE_DAYS } from '#shared/finops/levers'
import { BU_LABEL } from '#shared/reports/vocabulary'
import type { MicrosoftPageBody } from '#shared/reports/microsoft-page'
import { formatDay, usdWhole } from '../../utils/finops-format'
import { sharePct, shownSeatRows, unitPrice } from '../../utils/m365-page'
import { monthLabel } from '../reporting/window-labels'

const props = defineProps<{ seats: MicrosoftPageBody['seats']; month: string }>()

const IDLE_DAYS = LICENCE_IDLE_DAYS['m365-copilot-seats']

const open = ref<Set<string>>(new Set())
function toggle(key: string) {
  const next = new Set(open.value)
  if (!next.delete(key)) next.add(key)
  open.value = next
}

const shown = computed(() => shownSeatRows(props.seats?.rows ?? [], open.value))
const widest = computed(() => Math.max(1, ...(props.seats?.rows ?? []).map((r) => r.seats)))
const width = (n: number) => `${(n / widest.value) * 100}%`
const anyUnknown = computed(() => (props.seats?.rows ?? []).some((r) => r.idle === null))

const activeText = (active: number | null, seats: number) => {
  if (active === null) return 'Not known'
  const pct = sharePct(active, seats)
  return pct === null ? active.toLocaleString('en-US') : `${active.toLocaleString('en-US')} (${pct})`
}
const idleText = (idle: number | null) => (idle === null ? 'Not known' : idle.toLocaleString('en-US'))
const costText = (idle: number | null, usd: number | null) => (idle === null ? 'Not known' : usd === null ? 'No price' : usdWhole(usd))

// why(invariant): the directory read and Microsoft's usage report fail apart, so a seat count older or newer than the report says its own day (UTC).
const countedOn = computed(() => {
  const s = props.seats
  const day = s?.licencesReadAt.slice(0, 10) ?? null
  return day === null || day === s?.reportRefreshDate ? null : `Seats counted on ${formatDay(day)}.`
})

const whyUnknown = computed(() => {
  const s = props.seats
  if (!s) return null
  if (s.namesHidden) {
    return s.idle === null
      ? `Your tenant hides names in usage reports, so idle seats cannot be counted, for the company or by ${BU_LABEL}.`
      : `Your tenant hides names in usage reports, so idle seats are a company estimate (seats minus people the report shows active), with no split by ${BU_LABEL} and no list of names.`
  }
  if (s.reportRefreshDate === null) return "Who used a seat is not known: Microsoft's last usage report was empty."
  return s.idle === null ? 'Idle seats are not known yet.' : null
})
</script>

<template>
  <UiCard flush data-testid="microsoft-seats">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 px-6 pt-5 pb-2">
      <h3 class="text-base font-bold text-carbon m-0">By {{ BU_LABEL }}</h3>
      <span v-if="seats && seats.usdPerSeat !== null" class="text-sm text-carbon-2" data-testid="microsoft-seat-price">{{ unitPrice(seats.usdPerSeat) }} a seat a month</span>
      <p v-if="shown.length" class="hidden sm:flex flex-wrap items-center gap-3 text-sm text-carbon-2 m-0" aria-hidden="true">
        <span class="inline-flex items-center gap-1.5"><span class="w-3 h-2.5 rounded-sm" style="background: var(--lane-m365)" />Active</span>
        <span class="inline-flex items-center gap-1.5"><span class="w-3 h-2.5 rounded-sm bg-rag-amber" />Idle</span>
        <span v-if="anyUnknown" class="inline-flex items-center gap-1.5"><span class="w-3 h-2.5 rounded-sm bg-carbon-3" />Use not known</span>
      </p>
      <DownloadLink v-if="seats && !seats.namesHidden && seats.idle" href="/api/v1/m365/microsoft/idle-seats/export" class="ml-auto" data-testid="microsoft-download-idle">
        Download the idle seats
      </DownloadLink>
    </div>

    <p v-if="seats?.stale" class="px-6 pb-2 text-sm text-rag-red m-0" role="status" data-testid="microsoft-seats-stale">Microsoft changed its usage report: these are the last good figures.</p>
    <p v-if="!seats" class="px-6 pb-5 text-sm text-carbon-2 m-0" data-testid="microsoft-seats-unread">
      Seat counts appear after the next complete directory read, which includes each person's licences.
    </p>
    <p v-else-if="!seats.rows.length" class="px-6 pb-5 text-sm text-carbon-2 m-0" data-testid="microsoft-seats-none">Nobody holds a Copilot seat.{{ countedOn ? ` ${countedOn}` : '' }}</p>
    <template v-else>
      <p v-if="whyUnknown" class="px-6 pb-2 text-sm text-carbon-2 m-0" :data-testid="seats.namesHidden ? 'microsoft-names-hidden' : 'microsoft-idle-unknown'">{{ whyUnknown }}</p>
      <div class="relative overflow-x-auto">
        <table class="w-full text-sm" data-testid="microsoft-seat-table">
          <caption class="sr-only">Copilot seats by {{ BU_LABEL }}. A row with sub-units opens to show them; its figures already include them.</caption>
          <thead>
            <tr class="text-left text-[11px] uppercase tracking-[1px] text-carbon-3">
              <th scope="col" class="pl-9 pr-3 py-2 font-bold">{{ BU_LABEL }}</th>
              <th scope="col" class="hidden sm:table-cell px-3 py-2 font-bold w-1/5"><span class="sr-only">Seats bar</span></th>
              <th scope="col" class="px-3 py-2 font-bold text-right">Licensed</th>
              <th scope="col" class="px-3 py-2 font-bold text-right sm:whitespace-nowrap">Active in {{ IDLE_DAYS }} days</th>
              <th scope="col" class="px-3 py-2 font-bold text-right">Idle</th>
              <th scope="col" class="px-6 py-2 font-bold text-right whitespace-nowrap">Idle $ a month</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="{ row, depth, under, opens } in shown"
              :key="row.key"
              class="border-t border-calm-2"
              :class="depth ? 'bg-brand-harmony-sheer/40' : ''"
              :data-testid="`microsoft-seat-row-${row.key}`"
              :data-depth="depth"
            >
              <th scope="row" class="pr-3 py-1.5 text-left text-carbon" :class="depth || row.kind !== 'unit' ? 'font-medium' : 'font-semibold'" :style="{ paddingLeft: `${16 + depth * 20}px` }">
                <button
                  v-if="opens"
                  type="button"
                  class="inline-flex items-center gap-1.5 text-left hover:text-brand-harmony focus-visible:outline-2 focus-visible:outline-brand-harmony"
                  :aria-expanded="open.has(row.key)"
                  @click="toggle(row.key)"
                >
                  <svg class="w-3.5 h-3.5 shrink-0 text-brand-harmony" :class="open.has(row.key) ? 'rotate-90' : ''" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 6 15 12 9 18" /></svg>
                  <span>{{ row.name }}<span v-if="under" class="sr-only">, under {{ under }}</span></span>
                </button>
                <span v-else class="block pl-5">{{ row.name }}<span v-if="under" class="sr-only">, under {{ under }}</span></span>
              </th>
              <td class="hidden sm:table-cell px-3 py-1.5">
                <span class="flex gap-px h-2.5 min-w-24" aria-hidden="true">
                  <span v-if="row.active === null || row.idle === null" class="h-full rounded-sm bg-carbon-3" :style="{ width: width(row.seats) }" />
                  <template v-else>
                    <span v-if="row.active" class="h-full rounded-sm" :style="{ background: 'var(--lane-m365)', width: width(row.active) }" />
                    <span v-if="row.idle" class="h-full rounded-sm bg-rag-amber" :style="{ width: width(row.idle) }" />
                  </template>
                </span>
              </td>
              <td class="px-3 py-1.5 text-right tabular-nums">{{ row.seats.toLocaleString('en-US') }}</td>
              <td class="px-3 py-1.5 text-right tabular-nums whitespace-nowrap">{{ activeText(row.active, row.seats) }}</td>
              <td class="px-3 py-1.5 text-right tabular-nums whitespace-nowrap" :class="row.idle === null ? '' : 'font-bold'">{{ idleText(row.idle) }}</td>
              <td class="px-6 py-1.5 text-right tabular-nums whitespace-nowrap" :class="row.idleMonthlyUsd === null ? '' : 'font-bold'">{{ costText(row.idle, row.idleMonthlyUsd) }}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="border-t-2 border-calm-2 font-bold" data-testid="microsoft-seat-total">
              <th scope="row" class="py-2 pr-3 pl-9 text-left">Whole company<span v-if="seats.idleIsEstimate" class="font-medium"> (estimate)</span></th>
              <td class="hidden sm:table-cell" />
              <td class="px-3 py-2 text-right tabular-nums">{{ seats.total.toLocaleString('en-US') }}</td>
              <td class="px-3 py-2 text-right tabular-nums whitespace-nowrap">{{ activeText(seats.active, seats.total) }}</td>
              <td class="px-3 py-2 text-right tabular-nums whitespace-nowrap">{{ idleText(seats.idle) }}</td>
              <td class="px-6 py-2 text-right tabular-nums whitespace-nowrap">{{ costText(seats.idle, seats.idleMonthlyUsd) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p class="px-6 pt-2 pb-5 text-xs text-carbon-2 m-0 border-t border-calm-2" data-testid="microsoft-seat-cost">
        <span v-if="countedOn" data-testid="microsoft-seats-counted">{{ `${countedOn} ` }}</span>
        <template v-if="seats.reportRefreshDate">Use in the {{ IDLE_DAYS }} days to {{ formatDay(seats.reportRefreshDate) }}. </template>
        <template v-if="seats.usdPerSeat === null">No seat price for {{ monthLabel(month) }}, so no idle cost. An Admin sets one in Admin, Rate cards.</template>
        <template v-else-if="seats.idle !== null">Idle cost at your seat price: indicative, never charged. <EstimatedBadge /></template>
      </p>
    </template>
  </UiCard>
</template>
