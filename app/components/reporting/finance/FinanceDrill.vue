<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import UiCard from '../../ui/Card.vue'
import UiBadge from '../../ui/Badge.vue'
import type { DriverRow } from '#shared/reports/types'
import DriversTable, { type AxisOption } from '../DriversTable.vue'
import PagedPeopleControls from '../PagedPeopleControls.vue'
import {
  projectDrillTarget,
  dimFact, teammateDrillTarget,
  NO_DRILL_GRANTS,
  type DrillFrame,
  type DrillGrants,
  type DrillTarget,
} from '../drill-contract'
import FinanceKpiTile from './FinanceKpiTile.vue'
import { fmtUsd, fmtPct } from '../../../composables/useFormat'
import { chargeText, OPENAI_CAN_CHANGE } from '../charge-text'
import { vendorLaneColor, VENDOR_LANE_COLORS } from '../../../composables/useChartScale'
import { dominantLaneOf, type DominantLane } from './drill-lanes'
import { BUDGET_LABEL } from '#shared/reports/vocabulary'
import type { Vendor } from '#shared/usage/vendor'
import type { FinanceDrill, FinancePagedPeople } from '../finance-report-types'

const props = withDefaults(
  defineProps<{
    drill: FinanceDrill
    drillGrants?: DrillGrants
    drillWindow?: Omit<DrillFrame, 'src'>
    pagedPeople?: FinancePagedPeople
  }>(),
  { drillGrants: () => NO_DRILL_GRANTS, drillWindow: () => ({}), pagedPeople: undefined },
)

const emit = defineEmits<{ clearDrill: [] }>()

const drillGrants = computed(() => props.drillGrants)
const drillFrame = computed<DrillFrame>(() => ({ ...props.drillWindow, src: 'finance' }))
function projectDrillable(row: DriverRow): DrillTarget | null {
  return projectDrillTarget(drillGrants.value, row.dims?.project_code ?? null, drillFrame.value)
}
function teammateDrillable(row: DriverRow): DrillTarget | null {
  if (row.key.startsWith('__null')) return null
  return teammateDrillTarget(
    drillGrants.value,
    {
      id: row.key,
      isActive: dimFact(row.dims, 'teammate_active'),
      // why(rbac): an unconfirmed shadow identity 403s at the destination, so its row is a name, not a link
      isProvisional: dimFact(row.dims, 'teammate_provisional'),
    },
    drillFrame.value,
  )
}

const PROJECT_AXIS: AxisOption[] = [{ value: 'project', label: BUDGET_LABEL }]
const OVERAGE_AXIS: AxisOption[] = [{ value: 'teammate', label: 'Teammate' }]

const charges = computed(() => props.pagedPeople?.anthropic.rows.value ?? props.drill.anthropicCharges)
const chargesMeta = computed(() => props.pagedPeople?.anthropic.meta.value ?? props.drill.anthropicPeople ?? null)
const chargesSearched = computed(() => !!chargesMeta.value && chargesMeta.value.restUsd === null)
const chargesTotal = computed(() => chargesMeta.value?.totalUsd ?? props.drill.anthropicChargeableUsd)
const chargesMore = computed(() => {
  const m = chargesMeta.value
  if (!m || chargesSearched.value) return null
  const count = m.total - charges.value.length
  return count > 0 && m.restUsd != null ? { count, usd: m.restUsd } : null
})
const chargesBody = ref<HTMLElement | null>(null)
async function moreCharges(): Promise<void> {
  const list = props.pagedPeople?.anthropic
  if (!list) return
  const before = charges.value.length
  await list.loadMore()
  await nextTick()
  if (charges.value.length > before) {
    chargesBody.value?.querySelector<HTMLElement>(`[data-row-index="${before}"]`)?.focus()
  }
}
const overageRows = computed(() => props.pagedPeople?.overage.rows.value ?? props.drill.overageDrivers?.rows ?? [])
const overageMeta = computed(() => {
  const m = props.pagedPeople?.overage.meta.value ?? props.drill.overageDrivers?.people ?? null
  return m && (m.total > 0 || m.restUsd === null) ? m : null
})

const laneBadges = computed<ReadonlyMap<string, DominantLane | null>>(
  () =>
    new Map(
      charges.value.map((c) => [c.teammateId, dominantLaneOf(c.lanes ?? [], c.chargeUsd)]),
    ),
)

function laneSwatch(lane: string): string {
  return lane in VENDOR_LANE_COLORS ? vendorLaneColor(lane as Vendor) : 'var(--carbon-3)'
}

function othersTitle(b: DominantLane): string {
  return b.others.map((l) => `${l.label} ${fmtUsd(l.usd)}`).join(' · ')
}
</script>

<template>
  <div data-testid="finance-drill-data" class="space-y-6">
    <nav class="text-[12px] text-carbon-3" aria-label="Breadcrumb" data-testid="finance-drill-crumb">
      <button
        type="button"
        class="hover:text-brand-harmony hover:underline"
        @click="emit('clearDrill')"
      >Finance</button>
      <span class="mx-1.5">›</span>
      <span class="text-carbon-1 font-semibold">{{ drill.cou.displayName }}</span>
      <span v-if="drill.cou.regionCode" class="text-carbon-3"> · {{ drill.cou.regionCode.toUpperCase() }}</span>
    </nav>

    <span class="block text-[11px] text-carbon-3 italic" data-testid="finance-drill-homing">
      {{ drill.homingNote }}
    </span>

    <div class="grid grid-cols-1 gap-3" :class="drill.openai ? 'sm:grid-cols-2 xl:grid-cols-4' : 'sm:grid-cols-3'">
      <div
        class="bg-white rounded-xl border border-calm-2/80 shadow-[0_1px_2px_rgba(62,51,45,0.03)] px-5 py-4 flex flex-col gap-1.5 min-w-0"
        data-testid="finance-drill-chargeable"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10.5px] font-bold uppercase tracking-[1.1px] text-carbon-3">Chargeable</span>
          <UiBadge
            v-if="drill.copilot.pending"
            kind="rag-amber"
            dot="amber"
            data-testid="finance-copilot-pending-chip"
            title="Copilot pooled chargeback is not yet validated against the bill, so this is Anthropic chargeable only until then."
          >Copilot chargeback pending</UiBadge>
          <UiBadge
            v-else-if="drill.copilot.unsettled"
            kind="rag-amber"
            dot="amber"
            data-testid="finance-copilot-unsettled-chip"
            title="A pooled line has usage but no read license SKU — the Chargeable figure excludes the unread license until the month settles."
          >Copilot unsettled — excludes license</UiBadge>
          <UiBadge v-else kind="vision" dot="vision" data-testid="finance-copilot-chargeback-chip">Copilot pooled net included</UiBadge>
        </div>
        <div class="text-[30px] leading-none font-extrabold tracking-[-1px] text-carbon tabular-nums">
          {{ chargeText(drill.chargeableUsd, drill.chargeIncomplete) }}
        </div>
        <div class="text-[12px] text-carbon-2">Anthropic per-teammate + Copilot pooled net<template v-if="drill.openai"> + OpenAI</template></div>
        <div
          v-if="drill.copilot.unsettled"
          class="mt-0.5 text-[11px] text-rag-amber font-semibold leading-snug"
          data-testid="finance-drill-chargeable-caveat"
        >
          Excludes unread license — unsettled (a pooled line has usage but no read license SKU).
        </div>
      </div>

      <FinanceKpiTile
        label="Anthropic chargeable"
        :value="fmtUsd(drill.anthropicChargeableUsd)"
        sub="per-teammate (exempt-excluded)"
      />
      <FinanceKpiTile
        label="Copilot pooled"
        :value="drill.copilot.chargeableUsd != null ? fmtUsd(drill.copilot.chargeableUsd) : 'pending'"
        :sub="drill.copilot.unclassifiedNetUsd > 0
          ? `pooled net (org → Business Unit) · + ${fmtUsd(drill.copilot.unclassifiedNetUsd)} unclassified (needs mapping, never charged)`
          : 'pooled net (org → Business Unit)'"
      />
      <FinanceKpiTile
        v-if="drill.openai"
        label="OpenAI"
        :value="chargeText(drill.openai.chargeUsd, !drill.openai.complete)"
        :sub="`priced usage, not an invoice. ${OPENAI_CAN_CHANGE}`"
        data-testid="finance-drill-openai"
      />
    </div>

    <UiCard data-testid="finance-anthropic-charges">
      <div class="text-sm font-semibold text-carbon-1 mb-1">Anthropic — per-teammate charges</div>
      <div class="text-[11px] text-carbon-3 mb-3">Homed to the current Business Unit structure.</div>
      <PagedPeopleControls
        :people="chargesMeta"
        :loaded="charges.length"
        :search="pagedPeople?.anthropic.search.value ?? ''"
        :stale="pagedPeople?.anthropic.searchPending.value ?? false"
        :loading-more="pagedPeople?.anthropic.loadingMore.value ?? false"
        :failed="!!pagedPeople?.anthropic.error.value"
        :reloaded="pagedPeople?.anthropic.reloaded.value ?? false"
        testid="finance-charges"
        :interactive="!!pagedPeople"
        @update:search="pagedPeople?.anthropic.setSearch($event)"
        @more="moreCharges"
        @retry="pagedPeople?.anthropic.retry()"
      >
      <div class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead>
            <tr class="text-[11px] uppercase tracking-wide text-carbon-3 border-b border-calm-2">
              <th scope="col" class="text-left font-semibold py-2">Teammate</th>
              <th scope="col" class="text-left font-semibold py-2">Surface</th>
              <th scope="col" class="text-right font-semibold py-2">Charge</th>
            </tr>
          </thead>
          <tbody ref="chargesBody" :aria-busy="pagedPeople?.anthropic.loadingMore.value ? 'true' : 'false'">
            <tr
              v-for="(c, i) in charges"
              :key="c.teammateId"
              :data-row-index="i"
              tabindex="-1"
              class="border-b border-calm-1 last:border-0 focus-visible:outline focus-visible:outline-2"
            >
              <td class="py-2.5 text-carbon-1">{{ c.label }}</td>
              <td class="py-2.5">
                <template v-if="laneBadges.get(c.teammateId)">
                  <span
                    class="inline-flex items-center gap-1.5 text-[12px] text-carbon-2"
                    data-testid="finance-drill-lane-badge"
                    :data-lane="laneBadges.get(c.teammateId)!.lane"
                  >
                    <span
                      class="inline-block w-2 h-2 rounded-sm shrink-0"
                      :style="{ background: laneSwatch(laneBadges.get(c.teammateId)!.lane) }"
                      aria-hidden="true"
                    />
                    {{ laneBadges.get(c.teammateId)!.label }}
                    <span class="text-carbon-3 tabular-nums">{{
                      laneBadges.get(c.teammateId)!.sharePct != null
                        ? fmtPct(laneBadges.get(c.teammateId)!.sharePct!)
                        : fmtUsd(laneBadges.get(c.teammateId)!.usd)
                    }}</span>
                    <span
                      v-if="laneBadges.get(c.teammateId)!.othersCount > 0"
                      class="text-[11px] text-carbon-3 underline decoration-dotted cursor-help"
                      data-testid="finance-drill-lane-others"
                      :title="othersTitle(laneBadges.get(c.teammateId)!)"
                    >+{{ laneBadges.get(c.teammateId)!.othersCount }} {{ laneBadges.get(c.teammateId)!.othersCount === 1 ? 'surface' : 'surfaces' }}</span>
                  </span>
                </template>
                <span v-else class="text-carbon-3">—</span>
              </td>
              <td class="py-2.5 text-right tabular-nums text-carbon-1">{{ fmtUsd(c.chargeUsd) }}</td>
            </tr>
            <tr v-if="chargesMore" class="border-b border-calm-1 text-carbon-3" data-testid="finance-charges-more-row">
              <th scope="row" colspan="2" class="py-2.5 text-left font-normal">
                {{ chargesMore.count.toLocaleString('en-US') }} more {{ chargesMore.count === 1 ? 'person' : 'people' }}
              </th>
              <td class="py-2.5 text-right tabular-nums">{{ fmtUsd(chargesMore.usd) }}</td>
            </tr>
            <tr v-if="!charges.length && !chargesSearched">
              <td colspan="3" class="py-6 text-center text-carbon-3 text-sm">No Anthropic charges for this month.</td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="border-t-2 border-calm-2 text-carbon-2">
              <td colspan="2" class="py-2.5 font-semibold" data-testid="finance-charges-total-label">
                {{ chargesSearched ? 'Total Anthropic chargeable, everyone (not only the matches)' : 'Total Anthropic chargeable' }}
              </td>
              <td class="py-2.5 text-right tabular-nums font-semibold" data-testid="finance-charges-total">{{ fmtUsd(chargesTotal) }}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      </PagedPeopleControls>
    </UiCard>

    <UiCard v-if="drill.copilot.pooledLines" data-testid="finance-copilot-pooled-lines">
      <div class="text-sm font-semibold text-carbon-1 mb-1">Copilot — per-org pooled lines</div>
      <div class="text-[11px] text-carbon-3 mb-3">Pooled — never a per-user charge. Unclassified lines are shown but never chargeable.</div>
      <div class="overflow-x-auto">
        <table class="w-full text-sm min-w-[560px]">
          <thead>
            <tr class="text-[11px] uppercase tracking-wide text-carbon-3 border-b border-calm-2">
              <th scope="col" class="text-left font-semibold py-2">Org</th>
              <th scope="col" class="text-right font-semibold py-2">License net</th>
              <th scope="col" class="text-right font-semibold py-2">Overage net</th>
              <th scope="col" class="text-right font-semibold py-2">Unclassified</th>
              <th scope="col" class="text-right font-semibold py-2">Net</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="l in drill.copilot.pooledLines" :key="l.orgId ?? 'residual'" class="border-b border-calm-1 last:border-0">
              <td class="py-2.5 text-carbon-1">
                {{ l.label }}
                <UiBadge v-if="l.unsettled" kind="rag-red" dot="red" class="ml-1.5">unsettled</UiBadge>
              </td>
              <td class="py-2.5 text-right tabular-nums text-carbon-1">{{ fmtUsd(l.licenseUsd) }}</td>
              <td class="py-2.5 text-right tabular-nums text-carbon-1">{{ fmtUsd(l.overageUsd) }}</td>
              <td class="py-2.5 text-right tabular-nums text-carbon-1">
                <template v-if="l.unclassifiedUsd !== 0">
                  {{ fmtUsd(l.unclassifiedUsd) }}
                  <UiBadge
                    kind="rag-amber"
                    dot="amber"
                    class="ml-1.5"
                    data-testid="finance-copilot-unclassified-badge"
                    title="Copilot bill lines matching no SKU classifier — excluded from every chargeable figure until classified (extend the SKU maps + re-run the month)."
                  >needs mapping</UiBadge>
                </template>
                <span v-else class="text-carbon-3">—</span>
              </td>
              <td class="py-2.5 text-right tabular-nums font-semibold text-carbon-1">{{ fmtUsd(l.netUsd) }}</td>
            </tr>
            <tr v-if="!drill.copilot.pooledLines.length">
              <td colspan="5" class="py-6 text-center text-carbon-3 text-sm">No Copilot pooled bill homed to this unit this month.</td>
            </tr>
          </tbody>
        </table>
      </div>
    </UiCard>

    <UiCard v-else-if="drill.copilot.poolUtilisation" data-testid="finance-copilot-pool-card">
      <div class="text-sm font-semibold text-carbon-1 mb-1">Copilot — pool utilisation</div>
      <div class="text-[11px] text-carbon-3 mb-3" data-testid="finance-copilot-pending-note">
        Chargeback is held back until validated; usage against the pool allowance is an estimate.
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <FinanceKpiTile label="Gross usage" :value="fmtUsd(drill.copilot.poolUtilisation.usageGrossUsd)" sub="ai-credit gross (estimate)" />
        <FinanceKpiTile label="Pool allowance" :value="fmtUsd(drill.copilot.poolUtilisation.poolUsd)" sub="included discount line" />
        <FinanceKpiTile
          label="Utilisation"
          :value="drill.copilot.poolUtilisation.utilisation != null ? fmtPct(drill.copilot.poolUtilisation.utilisation) : 'n/a'"
          sub="gross ÷ pool"
        />
      </div>
      <div
        v-if="drill.copilot.poolUtilisation.unclassifiedNetUsd > 0"
        class="mt-3 flex items-center gap-2 text-[12px] text-carbon-2"
        data-testid="finance-copilot-pool-unclassified"
      >
        <UiBadge
          kind="rag-amber"
          dot="amber"
          title="Copilot bill lines matching no SKU classifier — excluded from every chargeable figure until classified (extend the SKU maps + re-run the month)."
        >needs mapping</UiBadge>
        <span class="tabular-nums font-semibold">{{ fmtUsd(drill.copilot.poolUtilisation.unclassifiedNetUsd) }}</span>
        <span>unclassified Copilot bill lines this period — never charged.</span>
      </div>
    </UiCard>

    <UiCard data-testid="finance-project-overlay">
      <div class="text-sm font-semibold text-carbon-1 mb-3">Project overlay (Anthropic chargeable split)</div>
      <DriversTable
        :rows="drill.projectOverlay"
        :headline-usd="drill.projectHeadlineUsd"
        axis="project"
        :axis-options="PROJECT_AXIS"
        denominator-label="Anthropic chargeable"
        project-columns
        :drillable="projectDrillable"
      />
    </UiCard>

    <UiCard v-if="drill.overageDrivers" data-testid="finance-overage-drivers">
      <div class="text-sm font-semibold text-carbon-1 mb-1">Overage drivers</div>
      <div class="text-[11px] text-carbon-3 mb-3" data-testid="finance-overage-note">
        Indicative share of the {{ fmtUsd(drill.overageDrivers.overageNetUsd) }} pooled overage —
        never a charge.
      </div>
      <DriversTable
        :rows="overageRows"
        :headline-usd="drill.overageDrivers.overageNetUsd"
        axis="teammate"
        :axis-options="OVERAGE_AXIS"
        denominator-label="paid overage (informational)"
        :drillable="teammateDrillable"
        :people="overageMeta"
        :people-search="pagedPeople?.overage.search.value ?? ''"
        :loading-more="pagedPeople?.overage.loadingMore.value ?? false"
        :people-error="!!pagedPeople?.overage.error.value"
        :people-stale="pagedPeople?.overage.searchPending.value ?? false"
        :people-reloaded="pagedPeople?.overage.reloaded.value ?? false"
        @update:people-search="pagedPeople?.overage.setSearch($event)"
        @more="pagedPeople?.overage.loadMore()"
        @retry="pagedPeople?.overage.retry()"
      />
    </UiCard>
  </div>
</template>
