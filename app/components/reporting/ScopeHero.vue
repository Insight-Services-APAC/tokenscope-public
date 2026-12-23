<script setup lang="ts">
import { computed } from 'vue'
import ScopeKpiTile from './ScopeKpiTile.vue'
import BudgetCoverageNote from './BudgetCoverageNote.vue'
import UiBadge from '../ui/Badge.vue'
import { monthLabel } from './window-labels'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { chargeText } from './charge-text'
import type { ReportLane } from '../../composables/useReportState'
import type { ScopeHeroReport } from './scope-hero-types'
import { BU_LABEL } from '#shared/reports/vocabulary'

const props = defineProps<{
  report: ScopeHeroReport
  lane: ReportLane
}>()

const k = computed(() => props.report.kpis)
const forecast = computed(() => props.report.forecast)
const copilot = computed(() => props.report.copilot)
const range = computed(() => props.report.meta.range ?? null)
const perPerson = computed(() => props.report.perPerson ?? null)
const isChargeback = computed(() => props.lane === 'chargeback')

const sparkSpan = computed(() =>
  range.value ? undefined : (forecast.value?.daysInMonth ?? undefined),
)

const daily = computed(() => props.report.dailyMetrics ?? [])
const genuineSpark = computed(() => daily.value.map((d) => d.genuineUsd))
const activeSpark = computed(() => daily.value.map((d) => d.activeUsers))
const chargeDaily = computed(() => props.report.chargeDaily ?? [])
const chargeDailySpark = computed(() => chargeDaily.value.map((d) => d.chargeUsd))

const settledThrough = computed(() => props.report.meta.settledThrough ?? null)
function partialOf(series: readonly { day: string }[]): boolean | undefined {
  const settled = settledThrough.value
  const last = series[series.length - 1]?.day
  if (!settled || !last) return undefined
  return last > settled
}
const genuinePartial = computed(() => partialOf(daily.value))
const chargePartial = computed(() => partialOf(chargeDaily.value))

const periodTitle = computed(() =>
  range.value ? `${range.value.from} → ${range.value.to}` : monthLabel(props.report.meta.month),
)

const chargeableText = computed(() => chargeText(k.value.chargeableUsd, k.value.chargeIncomplete))
const heroText = computed(() => (isChargeback.value ? chargeableText.value : fmtUsd(k.value.genuineUsd)))
const heroMeasure = computed(() => (isChargeback.value ? 'chargeable' : 'attributed usage'))

const scopeLabel = computed(() => props.report.budgetCoverage?.scopeLabel ?? null)

const paceLabel = computed(() => {
  if (range.value) return null
  const f = forecast.value
  return f ? `month to date · day ${f.dayOfMonth} of ${f.daysInMonth}` : 'full month'
})

const heroContext = computed(() =>
  [heroMeasure.value, scopeLabel.value, paceLabel.value].filter(Boolean).join(' · '),
)

function trendOf(delta: number | null | undefined): 'up' | 'down' | 'flat' {
  if (delta == null || delta === 0) return 'flat'
  return delta > 0 ? 'up' : 'down'
}

const deltaEmpty = computed(() =>
  range.value ? 'no month-on-month for a custom range' : 'too early to compare',
)

const DELTA_BASIS = 'vs last month'

function pctDelta(pct: number | null | undefined): string | undefined {
  return pct == null ? undefined : fmtPct(Math.abs(pct))
}

const usageDelta = computed(() => pctDelta(k.value.momDeltaPct))
const chargeDelta = computed(() => pctDelta(k.value.chargeMomDeltaPct))
const medianDelta = computed(() => pctDelta(perPerson.value?.medianMomDeltaPct))

const peopleDelta = computed(() => {
  const d = perPerson.value?.peopleMomDelta
  if (d == null) return undefined
  return d === 0 ? 'no change' : String(Math.abs(d))
})

const emittingNote = computed(() =>
  perPerson.value ? `${perPerson.value.emittingPeople} of ${k.value.activeUsers} emitting through TokenScope` : undefined,
)

const MIN_COHORT = 5
const showMedian = computed(() => perPerson.value != null && k.value.activeUsers >= MIN_COHORT)
const medianSub = computed(() => `half of ${k.value.activeUsers} are below this`)
const percentileNote = computed(() => {
  const p = perPerson.value
  if (!p) return undefined
  return `${fmtPct(p.top1)} top 1% · ${fmtPct(p.top5)} top 5% · ${fmtPct(p.top10)} top 10%`
})

const copilotUnavailable = computed(() => copilot.value.partialMonthUnavailable === true)

// why(provider): the note is the capability's own words for a source no chargeable organisation is connected for; it is the more basic fact, so it comes before "pending validation". It describes the connection today, so a period that holds a chargeable Copilot bill does not carry it: that period's chargeable is not Anthropic only.
const copilotBilledInPeriod = computed(() => (copilot.value.chargeableUsd ?? 0) > 0)
const noChargeableOrg = computed(() => (copilotBilledInPeriod.value ? null : (copilot.value.noChargeableOrg ?? null)))

// why(invariant): the providers the chargeable total holds while Copilot is not in it.
const billedOnly = computed(() => (k.value.openaiChargeableUsd === undefined ? 'Anthropic only' : 'Anthropic and OpenAI only'))

const chargeableSub = computed(() =>
  noChargeableOrg.value
    ? `reaches a ${BU_LABEL} · ${billedOnly.value}, no chargeable organisation connected`
    : copilot.value.pending
    ? `reaches a ${BU_LABEL} · ${billedOnly.value}, Copilot pending`
    : copilotUnavailable.value
      ? `reaches a ${BU_LABEL} · ${billedOnly.value} for a partial-month range`
      : `reaches a ${BU_LABEL}`,
)
</script>

<template>
  <section data-testid="scope-hero" class="space-y-5">
    <div>
      <div class="flex items-baseline gap-3 flex-wrap" data-testid="scope-hero-line">
        <span
          class="text-[15px] font-bold text-carbon-2"
          data-testid="scope-hero-period"
        >{{ periodTitle }}</span>
        <span
          class="text-4xl sm:text-[44px] leading-none font-extrabold tracking-[-1.5px] text-carbon tabular-nums"
          data-testid="scope-hero-total"
        >{{ heroText }}</span>
        <span class="text-sm text-carbon-3" data-testid="scope-hero-context">{{ heroContext }}</span>
      </div>

      <p
        v-if="isChargeback && noChargeableOrg"
        class="mt-1.5 text-[11px] text-carbon-3 italic"
        data-testid="scope-chargeback-no-chargeable-org-note"
      >
        {{ noChargeableOrg }} Chargeable is {{ billedOnly }}.
      </p>
      <p
        v-else-if="isChargeback && copilot.pending"
        class="mt-1.5 text-[11px] text-carbon-3 italic"
        data-testid="scope-chargeback-pending-note"
      >
        Copilot pooled chargeback is pending validation — chargeable is {{ billedOnly }} until then.
      </p>
      <p
        v-else-if="isChargeback && copilotUnavailable"
        class="mt-1.5 text-[11px] text-carbon-3 italic"
        data-testid="scope-chargeback-partial-month-note"
      >
        Copilot pooled chargeback is monthly — not shown for a partial-month range ({{ k.openaiChargeableUsd === undefined ? 'Anthropic is' : 'Anthropic and OpenAI are' }} day-accurate).
      </p>
    </div>

    <div
      class="kpi-row"
      data-testid="scope-kpi-row"
    >
      <ScopeKpiTile
        label="Attributed usage"
        :value="fmtUsd(k.genuineUsd)"
        sub="every provider, tagged or not"
        :delta-label="usageDelta"
        :delta-basis="DELTA_BASIS"
        :delta-trend="trendOf(k.momDeltaPct)"
        :delta-empty="deltaEmpty"
        :spark="genuineSpark"
        :spark-span="sparkSpan"
        :spark-partial="genuinePartial"
        :emphasis="!isChargeback"
        data-testid="scope-kpi-genuine"
      />

      <ScopeKpiTile
        label="Chargeable"
        :value="chargeableText"
        :sub="chargeableSub"
        :delta-label="chargeDelta"
        :delta-basis="DELTA_BASIS"
        :delta-trend="trendOf(k.chargeMomDeltaPct)"
        :delta-empty="deltaEmpty"
        :spark="chargeDailySpark"
        :spark-span="sparkSpan"
        :spark-partial="chargePartial"
        :emphasis="isChargeback"
        data-testid="scope-kpi-chargeable"
      >
        <template v-if="copilot.pending && !noChargeableOrg" #footer>
          <UiBadge
            kind="rag-amber"
            dot="amber"
            data-testid="scope-copilot-pending"
            :title="`Copilot pooled chargeback is not yet validated against the bill, so the chargeable total is ${billedOnly} until then.`"
          >Copilot pending</UiBadge>
        </template>
      </ScopeKpiTile>

      <ScopeKpiTile
        label="Active people"
        :value="String(k.activeUsers)"
        sub="spent on any provider"
        :delta-label="peopleDelta"
        :delta-basis="DELTA_BASIS"
        :delta-trend="trendOf(perPerson?.peopleMomDelta)"
        :delta-empty="deltaEmpty"
        :note="emittingNote"
        :spark="activeSpark"
        :spark-span="sparkSpan"
        :spark-partial="genuinePartial"
        data-testid="scope-kpi-active"
      />

      <ScopeKpiTile
        v-if="showMedian && perPerson"
        label="Median per person"
        :value="fmtUsd(perPerson.medianUsd)"
        :sub="medianSub"
        :delta-label="medianDelta"
        :delta-basis="DELTA_BASIS"
        :delta-trend="trendOf(perPerson.medianMomDeltaPct)"
        :delta-empty="deltaEmpty"
        :note="percentileNote"
        note-separated
        data-testid="scope-kpi-median"
      />
    </div>

    <BudgetCoverageNote v-if="!isChargeback" :coverage="report.budgetCoverage" />

    <p
      v-if="isChargeback"
      class="text-[11px] leading-snug text-carbon-3"
      data-testid="scope-chargeback-caveat"
    >
      Active people and Median per person are attributed usage in both lenses.
    </p>
  </section>
</template>
