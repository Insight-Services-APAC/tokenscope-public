<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import UiBadge from '../ui/Badge.vue'
import LaneLegend from './LaneLegend.vue'
import BudgetStateCell from './BudgetStateCell.vue'
import { showMoreLabel } from '../../utils/people-paging'
import { fmtUsd, fmtPct } from '../../composables/useFormat'
import { vendorLaneColor, modelTierColor } from '../../composables/useChartScale'
import { VENDOR_LANES, type Vendor } from '#shared/usage/vendor'
import {
  MODEL_TIER_BANDS,
  type BilledLaneMeta,
  type ChargebackCoverage,
  type DriverRow,
  type DriverSurfaceAmount,
  type DriverTierAmount,
  type ModelTierBand,
  type PeoplePageMeta,
  type SpendClass,
} from '#shared/reports/types'
import { consumptionNote } from '#shared/reports/provider-measure'
import type { DrillTarget } from './drill-contract'
import { BU_LABEL } from '#shared/reports/vocabulary'
import { assignedPartNote } from '#shared/reports/unit-people'
import { PROJECT_TYPE_LABELS, projectCountNote } from '#shared/reports/split-axes'

export interface AxisOption {
  value: string
  label: string
}

const props = withDefaults(
  defineProps<{
    rows: DriverRow[]
    headlineUsd: number
    // why(invariant): the words for a headline that is unknown or a lower bound; the sum is then stated the same way and no share is worked from it.
    headlineText?: string
    sumbackLabel?: string
    axis?: string
    axisOptions?: AxisOption[]
    denominatorLabel: string
    valueColumnLabel?: string
    labelColumnLabel?: string
    pooledFooter?: string
    billedLane?: BilledLaneMeta
    chargebackCoverage?: ChargebackCoverage
    drillable?: (row: DriverRow) => DrillTarget | null
    people?: PeoplePageMeta | null
    peopleSearch?: string
    loadingMore?: boolean
    peopleError?: boolean
    peopleStale?: boolean
    peopleReloaded?: boolean
    nounOne?: string
    nounMany?: string
    shareInHead?: boolean
    axisNote?: string
    projectColumns?: boolean
  }>(),
  {
    pooledFooter: undefined,
    headlineText: undefined,
    sumbackLabel: 'headline',
    axis: '',
    axisOptions: () => [],
    valueColumnLabel: 'Spend',
    labelColumnLabel: 'Driver',
    billedLane: undefined,
    chargebackCoverage: undefined,
    drillable: undefined,
    people: null,
    peopleSearch: '',
    loadingMore: false,
    peopleError: false,
    peopleStale: false,
    peopleReloaded: false,
    nounOne: 'person',
    nounMany: 'people',
    shareInHead: false,
    axisNote: '',
    projectColumns: false,
  },
)

const emit = defineEmits<{
  (e: 'update:axis' | 'update:peopleSearch', value: string): void
  (e: 'drill', row: DriverRow): void
  (e: 'more' | 'retry'): void
}>()

function targetFor(r: DriverRow): DrillTarget | null {
  return props.drillable ? props.drillable(r) : null
}

const POOLED_FOOTER = 'per-seat share is informational — billing is pooled'

const paged = computed(() => !!props.people)
const searched = computed(() => !!props.people && props.people.restUsd === null)
const moreCount = computed(() =>
  props.people && !searched.value ? Math.max(0, props.people.total - props.rows.length) : 0,
)
const showMoreRow = computed(() => moreCount.value > 0)
const countFmt = new Intl.NumberFormat('en-US')
const peopleNoun = (n: number) => `${countFmt.format(n)} ${n === 1 ? props.nounOne : props.nounMany}`
const moreLabel = computed(() => `${countFmt.format(moreCount.value)} more ${moreCount.value === 1 ? props.nounOne : props.nounMany}`)
const FIRST_PAGE = 25
const showMoreText = computed(() => {
  const p = props.people
  return showMoreLabel(p ? (searched.value ? p.matched : p.total) - props.rows.length : 0)
})
const peopleHeading = computed(() => {
  const p = props.people
  if (!p) return ''
  if (props.peopleStale && !props.peopleError) return 'Finding people…'
  if (searched.value) {
    if (p.matched === 0) return 'No people match'
    const match = `${countFmt.format(p.matched)} of ${peopleNoun(p.total)} match`
    return p.matched > props.rows.length ? `${match}, showing ${countFmt.format(props.rows.length)}` : match
  }
  if (p.total <= FIRST_PAGE) return peopleNoun(p.total)
  if (props.rows.length <= FIRST_PAGE) return `Top ${countFmt.format(props.rows.length)} of ${peopleNoun(p.total)}`
  return `Showing ${countFmt.format(props.rows.length)} of ${peopleNoun(p.total)}`
})
const showSearch = computed(
  () => !!props.people && (props.people.total > FIRST_PAGE || searched.value || props.peopleSearch.trim() !== ''),
)
const searchId = useId()

const tbodyEl = ref<HTMLElement | null>(null)
let focusFrom: { at: number; firstKey: string | undefined } | null = null
function onMore() {
  if (props.loadingMore) return
  focusFrom = { at: props.rows.length, firstKey: props.rows[0]?.key }
  emit('more')
}
watch(
  () => [props.peopleError, props.peopleSearch] as const,
  () => {
    focusFrom = null
  },
)
watch(
  () => props.rows.length,
  async (n) => {
    if (focusFrom === null) return
    if (props.rows[0]?.key !== focusFrom.firstKey || n <= focusFrom.at) {
      if (props.rows[0]?.key !== focusFrom.firstKey) focusFrom = null
      return
    }
    const at = focusFrom.at
    focusFrom = null
    await nextTick()
    tbodyEl.value?.querySelector<HTMLElement>(`[data-row-index="${at}"] [data-row-focus]`)?.focus()
  },
)

const sum = computed(
  () => props.rows.reduce((a, r) => a + r.usd, 0) + (paged.value && !searched.value ? (props.people!.restUsd ?? 0) : 0),
)
const shareText = (r: DriverRow): string => (props.headlineText || r.usdText ? 'Unknown share' : fmtPct(r.sharePct))
const mismatch = computed(() => Math.abs(sum.value - props.headlineUsd) > 0.005)

const hasPooled = computed(() => props.rows.some((r) => r.spendClass === 'pooled-usage'))
const footer = computed(() => (hasPooled.value ? POOLED_FOOTER : (props.pooledFooter ?? '')))

const emptyCopy = computed(() => {
  if (props.billedLane?.detailNote && props.billedLane.availability !== 'present') return props.billedLane.detailNote
  switch (props.billedLane?.availability) {
    case 'no-data-yet':
      return 'No billed data for this period yet — the provider figures have not been derived, which is not the same as no spend.'
    case 'none-in-scope':
      return 'No billed spend in this scope for this period.'
    default:
      return 'No drivers in this lane.'
  }
})

const consumptionArms = computed(() =>
  (props.billedLane?.arms ?? []).filter(
    (a) =>
      a.measure === 'consumption' &&
      (a.rows.length > 0 || (!!props.people && a.totalUsd !== 0)),
  ),
)

const chargebackGaps = computed(() => props.chargebackCoverage?.gaps ?? [])

function isInformational(sc: SpendClass): boolean {
  return sc === 'pooled-usage' || sc === 'estimated'
}
function badgeFor(sc: SpendClass): { kind: 'neutral' | 'vision'; label: string } | null {
  if (sc === 'pooled-usage') return { kind: 'neutral', label: 'pooled' }
  if (sc === 'estimated') return { kind: 'neutral', label: 'estimated' }
  return null
}

const indicativeNote = computed(() => {
  const n = props.rows.filter((r) => r.spendClass === 'indicative').length
  if (n === 0) return ''
  return n === props.rows.length
    ? 'Every figure here is usage valued at our rate card. It is not a charge.'
    : 'Rows with no badge are usage valued at our rate card. They are not a charge.'
})

const PROVENANCE_LABELS: Record<string, string> = {
  'otel-emitted': 'OTel-emitted',
  'api-reconciled': 'API-reconciled',
  'provider-usage': 'provider usage — TokenScope does not carry a model for this surface',
}
function provenanceTitle(r: DriverRow): string | undefined {
  const pb = r.provenanceBreakdown
  if (!pb?.length) return undefined
  if (pb.length === 1) return `Usage provenance: ${PROVENANCE_LABELS[pb[0]!.provenance] ?? pb[0]!.provenance}`
  const parts = pb.map((p) => `${PROVENANCE_LABELS[p.provenance] ?? p.provenance} ${fmtUsd(p.usd)}`)
  return `Usage provenance (blended) — ${parts.join(' · ')}`
}

function onAxis(value: string) {
  if (value !== props.axis) emit('update:axis', value)
}

const labelHeading = computed(
  () => props.axisOptions.find((o) => o.value === props.axis)?.label ?? props.labelColumnLabel,
)

const barMax = computed(() => Math.max(0, ...props.rows.map((r) => r.usd)))
function barWidth(r: DriverRow): string {
  if (barMax.value <= 0) return '0%'
  return `${Math.max(0, Math.min(100, (r.usd / barMax.value) * 100)).toFixed(1)}%`
}

function assignedOf(r: DriverRow): { usd: number; share: number; people: string; otherUnits: string | null } | null {
  const usd = r.assignedUsd ?? 0
  const note = assignedPartNote({
    assignedPeople: r.assignedPeople ?? 0,
    assignedOtherUnitPeople: r.assignedOtherUnitPeople ?? 0,
  })
  if (usd <= 0 || !note) return null
  return { usd, share: r.usd > 0 ? Math.min(usd / r.usd, 1) : 0, ...note }
}
const assignedByKey = computed(() => {
  const byKey = new Map<string, NonNullable<ReturnType<typeof assignedOf>>>()
  for (const r of props.rows) {
    const a = assignedOf(r)
    if (a) byKey.set(r.key, a)
  }
  return byKey
})

const hasSurfaceMix = computed(() => props.rows.some((r) => (r.surfaceBreakdown?.length ?? 0) > 0))

interface Seg extends DriverSurfaceAmount {
  color: string
  share: number
}
function rowSegments(r: DriverRow): Seg[] {
  const segs = r.surfaceBreakdown ?? []
  const total = segs.reduce((a, s) => a + s.usd, 0)
  return segs
    .filter((s) => s.usd !== 0)
    .map((s) => ({ ...s, color: vendorLaneColor(s.lane as Vendor), share: total > 0 ? s.usd / total : 0 }))
}

const legendLanes = computed(() => {
  const seen = new Map<string, string>()
  for (const r of props.rows) {
    for (const s of r.surfaceBreakdown ?? []) if (!seen.has(s.lane)) seen.set(s.lane, s.label)
  }
  return (VENDOR_LANES as readonly string[])
    .filter((lane) => seen.has(lane))
    .map((lane) => ({ lane, label: seen.get(lane)! }))
})

const hasTierMix = computed(() => props.rows.some((r) => (r.tierBreakdown?.length ?? 0) > 0))

interface TierSeg extends DriverTierAmount {
  color: string
  share: number
}
function rowTiers(r: DriverRow): TierSeg[] {
  const segs = r.tierBreakdown ?? []
  const total = segs.reduce((a, s) => a + s.usd, 0)
  return segs
    .filter((s) => s.usd !== 0)
    .map((s) => ({ ...s, color: modelTierColor(s.band), share: total > 0 ? s.usd / total : 0 }))
}

const tierLegend = computed(() => {
  const seen = new Map<ModelTierBand, string>()
  for (const r of props.rows) {
    for (const s of r.tierBreakdown ?? []) if (!seen.has(s.band)) seen.set(s.band, s.label)
  }
  return MODEL_TIER_BANDS.filter((b) => seen.has(b)).map((band) => ({
    band,
    label: seen.get(band)!,
    color: modelTierColor(band),
  }))
})

const hasBudget = computed(() => props.rows.some((r) => r.budgetUsd !== undefined))

const extraCols = computed(() => (props.projectColumns ? 2 : 0))
const colCount = computed(() => 4 + extraCols.value + (hasSurfaceMix.value ? 1 : 0) + (hasTierMix.value ? 1 : 0))
const sumbackSpan = computed(
  () => 2 + extraCols.value + (hasSurfaceMix.value ? 1 : 0) + (hasTierMix.value ? 1 : 0),
)

function projectCount(r: DriverRow): string | null {
  const n = Number(r.dims?.project_count ?? 0)
  return n > 0 ? projectCountNote(n) : null
}
function typeLabel(r: DriverRow): string {
  const t = r.dims?.project_type
  return t ? (PROJECT_TYPE_LABELS[t] ?? t) : ''
}
</script>

<template>
  <div data-testid="drivers-table">
    <p
      v-if="billedLane?.detailNote"
      class="text-[11px] text-carbon-3 italic mb-2"
      data-testid="drivers-detail-note"
    >
      {{ billedLane.detailNote }}
    </p>
    <p v-if="billedLane?.detailFrom" class="text-[11px] text-carbon-3 italic mb-2" data-testid="drivers-detail-from">
      <template v-if="billedLane.detailRetired">Everything in this period is older than the detail kept (before {{ billedLane.detailFrom }}), so no breakdown is shown.</template>
      <template v-else>Showing {{ billedLane.detailFrom }} onward.</template>
    </p>
    <div v-if="!shareInHead || axisOptions.length" class="flex items-center justify-between gap-4 mb-3 flex-wrap">
      <div class="text-[11px] text-carbon-3">
        share of {{ denominatorLabel }}<span
          v-if="axisOptions.length && labelHeading"
          class="hidden print:inline"
          data-testid="drivers-axis-print"
        > · by {{ labelHeading }}</span>
      </div>
      <div
        v-if="axisOptions.length"
        class="flex flex-wrap gap-1.5 print:hidden"
        role="group"
        aria-label="Break down drivers by"
        data-testid="drivers-axis"
      >
        <button
          v-for="o in axisOptions"
          :key="o.value"
          type="button"
          class="text-[12px] rounded-full px-3 py-1 border transition-colors"
          :class="
            o.value === axis
              ? 'border-brand-harmony bg-brand-harmony text-white font-semibold'
              : 'border-calm-2 bg-white text-carbon-2 hover:border-brand-harmony hover:text-carbon-1'
          "
          :aria-pressed="o.value === axis"
          :data-testid="`drivers-axis-${o.value}`"
          @click="onAxis(o.value)"
        >{{ o.label }}</button>
      </div>
    </div>

    <div
      v-if="people"
      class="flex items-end justify-between gap-3 flex-wrap mb-3"
      data-testid="people-list-head"
    >
      <p class="text-[12px] text-carbon-2" aria-live="polite" data-testid="people-count">
        {{ peopleHeading }}<template v-if="shareInHead"> · share of {{ denominatorLabel }}</template>
        <button
          v-if="searched && people.matched === 0"
          type="button"
          class="ml-2 text-brand-harmony hover:underline"
          data-testid="people-search-clear"
          @click="emit('update:peopleSearch', '')"
        >Clear search</button>
      </p>
      <div v-if="showSearch" class="flex flex-col gap-1 print:hidden">
        <label :for="searchId" class="text-[11px] font-semibold text-carbon-2">Find a {{ nounOne }}</label>
        <input
          :id="searchId"
          type="search"
          autocomplete="off"
          class="text-[12px] rounded-md border border-carbon-3 px-2 py-1 w-56 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand-harmony"
          :value="peopleSearch"
          data-testid="people-search"
          @input="emit('update:peopleSearch', ($event.target as HTMLInputElement).value)"
        >
      </div>
    </div>

    <p
      v-if="axisNote"
      class="text-[11px] text-carbon-2 mb-3"
      role="note"
      data-testid="drivers-axis-note"
    >{{ axisNote }}</p>

    <p
      v-if="indicativeNote"
      class="text-[11px] text-carbon-3 italic mb-3"
      data-testid="drivers-indicative-note"
    >{{ indicativeNote }}</p>

    <div
      v-if="chargebackGaps.length"
      class="mb-3 rounded-md border border-calm-2 bg-calm-1/50 px-3 py-2"
      data-testid="drivers-chargeback-gaps"
      role="note"
    >
      <p
        v-for="(g, i) in chargebackGaps"
        :key="i"
        class="text-[11px] leading-snug text-carbon-2"
        :data-testid="`drivers-chargeback-gap-${g.provider ?? 'all'}`"
      >
        {{ g.reason }}
      </p>
    </div>

    <LaneLegend v-if="hasSurfaceMix" :lanes="legendLanes" class="mb-2" />

    <div
      v-if="hasTierMix"
      class="flex flex-wrap gap-x-4 gap-y-1.5 mb-2"
      data-testid="drivers-tier-legend"
      role="list"
      aria-label="Model tier colour legend"
    >
      <span
        v-for="t in tierLegend"
        :key="t.band"
        role="listitem"
        class="inline-flex items-center gap-1.5 text-[11px] text-carbon-2"
        :data-testid="`drivers-tier-legend-${t.band}`"
      >
        <span class="inline-block w-2 h-2 rounded-sm shrink-0" :style="{ background: t.color }" aria-hidden="true" />
        {{ t.label }}
      </span>
    </div>

    <div class="relative overflow-x-auto">
    <table class="w-full text-sm" :aria-busy="paged && (peopleStale || loadingMore) ? 'true' : undefined">
      <thead>
        <tr class="text-[11px] uppercase tracking-wide text-carbon-3 border-b border-calm-2">
          <th scope="col" class="text-left font-semibold py-2" data-testid="drivers-col-label">{{ labelHeading }}</th>
          <th v-if="projectColumns" scope="col" class="text-left font-semibold py-2 pl-4" data-testid="drivers-col-wbs">WBS code</th>
          <th v-if="projectColumns" scope="col" class="text-left font-semibold py-2 pl-4" data-testid="drivers-col-type">Project type</th>
          <th v-if="hasSurfaceMix" scope="col" class="text-left font-semibold py-2 pl-4 min-w-[140px]">Surface mix</th>
          <th v-if="hasTierMix" scope="col" class="text-left font-semibold py-2 pl-4 min-w-[140px]">Model tier</th>
          <th scope="col" class="text-left font-semibold py-2 pl-4 min-w-[120px]" data-testid="drivers-col-bar">Share of spend</th>
          <th scope="col" class="text-right font-semibold py-2" data-testid="drivers-col-value">{{ valueColumnLabel }}</th>
          <th v-if="hasBudget" scope="col" class="text-right font-semibold py-2 w-[150px]">Against budget</th>
          <th v-else scope="col" class="text-right font-semibold py-2 w-[80px]">%</th>
        </tr>
      </thead>
      <tbody ref="tbodyEl">
        <tr
          v-for="(r, i) in rows"
          :key="r.key"
          class="border-b border-calm-1 last:border-0 hover:bg-calm-1/40"
          :data-row-index="i"
        >
          <td class="py-2.5" :tabindex="paged ? -1 : undefined" :data-row-focus="paged ? '' : undefined">
            <NuxtLink
              v-if="targetFor(r)?.kind === 'link'"
              :to="(targetFor(r) as { kind: 'link'; to: never }).to"
              class="font-medium text-left text-carbon-1 hover:text-brand-harmony hover:underline"
              data-testid="drivers-drill-link"
              :title="provenanceTitle(r)"
            >{{ r.label }}</NuxtLink>
            <button
              v-else-if="targetFor(r)?.kind === 'action'"
              type="button"
              class="font-medium text-left text-carbon-1 hover:text-brand-harmony hover:underline"
              data-testid="drivers-drill"
              :title="provenanceTitle(r)"
              @click="emit('drill', r)"
            >{{ r.label }}</button>
            <span
              v-else
              class="font-medium text-carbon-1"
              data-testid="drivers-plain"
              :title="provenanceTitle(r)"
            >{{ r.label }}</span>
            <UiBadge
              v-if="badgeFor(r.spendClass)"
              :kind="badgeFor(r.spendClass)!.kind"
              class="ml-2 align-middle"
            >{{ badgeFor(r.spendClass)!.label }}</UiBadge>
            <div v-if="r.note" class="text-[11px] text-carbon-3 mt-0.5" data-testid="drivers-note">{{ r.note }}</div>
            <div
              v-if="projectCount(r)"
              class="text-[11px] text-carbon-3 mt-0.5"
              :data-testid="`drivers-project-count-${r.key}`"
            >{{ projectCount(r) }}</div>
          </td>
          <td v-if="projectColumns" class="py-2.5 pl-4 text-[12px] text-carbon-2" :data-testid="`drivers-wbs-${r.key}`">{{ r.dims?.wbs_code ?? '' }}</td>
          <td v-if="projectColumns" class="py-2.5 pl-4 text-[12px] text-carbon-2" :data-testid="`drivers-type-${r.key}`">{{ typeLabel(r) }}</td>
          <td v-if="hasSurfaceMix" class="py-2.5 pl-4">
            <div
              v-if="rowSegments(r).length"
              class="flex gap-[2px] h-3 items-stretch"
              role="img"
              :aria-label="`${r.label} spend by surface: ${rowSegments(r).map((s) => `${s.label} ${fmtUsd(s.usd)}`).join(', ')}`"
              :data-testid="`drivers-surface-mix-${r.key}`"
            >
              <div
                v-for="seg in rowSegments(r)"
                :key="seg.lane"
                class="h-full min-w-[3px] first:rounded-l-full last:rounded-r-full"
                :style="{ width: `${seg.share * 100}%`, background: seg.color }"
                :title="`${seg.label} — ${fmtUsd(seg.usd)} · ${fmtPct(seg.share)} of ${r.label}`"
              />
            </div>
            <span v-else class="text-[11px] text-carbon-3 italic">—</span>
          </td>
          <td v-if="hasTierMix" class="py-2.5 pl-4">
            <div
              v-if="rowTiers(r).length"
              class="flex gap-[2px] h-3 items-stretch"
              role="img"
              :aria-label="`${r.label} spend by model tier: ${rowTiers(r).map((s) => `${s.label} ${fmtUsd(s.usd)}`).join(', ')}`"
              :data-testid="`drivers-tier-mix-${r.key}`"
            >
              <div
                v-for="seg in rowTiers(r)"
                :key="seg.band"
                class="h-full min-w-[3px] first:rounded-l-full last:rounded-r-full"
                :style="{ width: `${seg.share * 100}%`, background: seg.color }"
                :title="`${seg.label} — ${fmtUsd(seg.usd)} · ${fmtPct(seg.share)} of ${r.label}`"
              />
            </div>
            <span v-else class="text-[11px] text-carbon-3 italic">—</span>
          </td>
          <td class="py-2.5 pl-4">
            <span
              class="block h-2 rounded-full bg-calm-1 overflow-hidden"
              role="img"
              :aria-label="`${r.label}: ${shareText(r)} of ${denominatorLabel}`"
              :data-testid="`drivers-bar-${r.key}`"
            >
              <span
                class="relative block h-full overflow-hidden rounded-full bg-brand-harmony"
                :style="{ width: barWidth(r) }"
              >
                <span
                  v-if="assignedByKey.has(r.key)"
                  class="absolute right-0 top-0 block h-full"
                  :style="{
                    width: `${((assignedByKey.get(r.key)?.share ?? 0) * 100).toFixed(1)}%`,
                    background: 'var(--brand-vision)',
                  }"
                  :data-testid="`drivers-bar-assigned-${r.key}`"
                />
              </span>
            </span>
          </td>
          <td
            class="py-2.5 text-right tabular-nums"
            :class="isInformational(r.spendClass) ? 'text-carbon-3 italic' : 'text-carbon-1'"
            :title="isInformational(r.spendClass) ? 'informational — not a charge' : undefined"
          >
            {{ r.usdText ?? fmtUsd(r.usd) }}
            <span
              v-if="r.scopeShareUsd !== undefined"
              class="block text-[11px] font-normal text-carbon-3"
              :data-testid="`drivers-scope-share-${r.key}`"
            >{{ fmtUsd(r.scopeShareUsd) }} from {{ r.scopeShareLabel || 'this scope' }}</span>
            <span
              v-if="assignedByKey.has(r.key)"
              class="block text-[11px] font-normal text-carbon-3"
              :data-testid="`drivers-assigned-${r.key}`"
            >
              <span
                class="mr-1 inline-block h-[8px] w-[8px] rounded-[2px]"
                style="background: var(--brand-vision)"
                aria-hidden="true"
              />{{ fmtUsd(assignedByKey.get(r.key)?.usd) }} assigned by a manager, {{ assignedByKey.get(r.key)?.people
              }}<template v-if="assignedByKey.get(r.key)?.otherUnits">; {{ assignedByKey.get(r.key)?.otherUnits }}</template>
            </span>
            <span
              v-if="r.scopeShareUsd === 0"
              class="block text-[11px] font-normal text-carbon-3 italic"
              :data-testid="`drivers-scope-share-none-${r.key}`"
            >none of it counts toward this {{ BU_LABEL }} — usage tagged to a project counts toward that project's {{ BU_LABEL }}</span>
          </td>
          <td
            v-if="hasBudget"
            class="py-2.5 text-right"
            :data-testid="`drivers-budget-${r.key}`"
          >
            <BudgetStateCell :usd="r.usd" :budget-usd="r.budgetUsd" />
          </td>
          <td v-else class="py-2.5 text-right tabular-nums text-carbon-2">{{ shareText(r) }}</td>
        </tr>
        <tr v-if="showMoreRow" class="text-carbon-3" data-testid="people-more-row">
          <th scope="row" class="py-2.5 text-left font-normal italic">{{ moreLabel }}</th>
          <td v-for="n in extraCols" :key="n" />
          <td v-if="hasSurfaceMix" />
          <td v-if="hasTierMix" />
          <td />
          <td class="py-2.5 text-right tabular-nums italic" data-testid="people-more-usd">{{ fmtUsd(people?.restUsd ?? 0) }}</td>
          <td />
        </tr>
        <tr v-if="!rows.length && !searched">
          <td
            :colspan="colCount"
            class="py-8 text-center text-carbon-3 text-sm"
            data-testid="drivers-empty"
          >{{ emptyCopy }}</td>
        </tr>
      </tbody>
      <tfoot v-if="!searched">
        <tr
          class="border-t-2"
          :class="mismatch ? 'border-rag-red text-rag-red' : 'border-calm-2 text-carbon-2'"
          data-testid="drivers-sumback"
          :data-mismatch="mismatch"
        >
          <td :colspan="sumbackSpan" class="py-2.5 font-semibold">
            Sum of drivers
            <span v-if="mismatch" class="ml-1 text-[11px] font-bold">
              ≠ {{ sumbackLabel }} — does not reconcile
            </span>
            <span v-else class="ml-1 text-[11px] text-carbon-3">
              reconciles to {{ sumbackLabel }}
            </span>
          </td>
          <td class="py-2.5 text-right tabular-nums font-semibold">{{ headlineText ?? fmtUsd(sum) }}</td>
          <td class="py-2.5 text-right tabular-nums text-[11px]">/ {{ headlineText ?? fmtUsd(headlineUsd) }}</td>
        </tr>
      </tfoot>
    </table>
    </div>

    <p
      v-if="people && peopleReloaded"
      class="mt-3 text-[12px] text-carbon-2"
      role="status"
      data-testid="people-reloaded"
    >The figures changed while you were reading, so the list was loaded again from the top.</p>
    <p
      v-if="people && peopleError"
      role="alert"
      class="mt-3 text-[12px] text-rag-red"
      data-testid="people-error"
    >
      Could not load people just now. {{ peopleStale ? 'Showing the results from before your search.' : 'The list above is still correct.' }}
      <button
        type="button"
        class="ml-1 underline hover:no-underline"
        data-testid="people-retry"
        @click="emit('retry')"
      >Try again</button>
    </p>
    <div v-if="people?.nextCursor && !peopleStale" class="mt-3 print:hidden">
      <button
        type="button"
        class="text-[12px] rounded-md border border-calm-2 px-3 py-1.5 text-carbon-1 hover:border-brand-harmony aria-disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-harmony"
        :aria-disabled="loadingMore ? 'true' : undefined"
        data-testid="people-more"
        @click="onMore"
      >{{ loadingMore ? 'Loading…' : showMoreText }}</button>
    </div>

    <p v-if="footer" class="mt-2 text-[11px] text-carbon-3 italic" data-testid="drivers-pooled-footer">
      {{ footer }}
    </p>

    <section
      v-for="arm in consumptionArms"
      :key="arm.provider"
      class="mt-5 pt-3 border-t border-calm-2"
      :data-testid="`drivers-consumption-${arm.provider}`"
    >
      <div class="flex items-baseline justify-between gap-3 flex-wrap">
        <span class="text-[12px] font-semibold text-carbon-1">
          {{ arm.provider }} consumption — not part of the billed total above
        </span>
        <span
          class="text-[12px] tabular-nums text-carbon-3 italic"
          :data-testid="`drivers-consumption-total-${arm.provider}`"
        >{{ fmtUsd(arm.totalUsd) }}</span>
      </div>
      <p class="mt-1 text-[11px] text-carbon-3 italic">{{ consumptionNote(arm.provider) }}</p>
      <p
        v-if="people"
        class="mt-1 text-[11px] text-carbon-3"
        :data-testid="`drivers-consumption-paged-${arm.provider}`"
      >The total is everyone in this list; the lines below are only the people listed above.</p>
      <ul class="mt-2">
        <li
          v-for="r in arm.rows"
          :key="r.key"
          class="flex items-baseline justify-between gap-3 py-1 text-[12px] text-carbon-3"
        >
          <span class="italic">{{ r.label }}</span>
          <span class="tabular-nums italic">{{ fmtUsd(r.usd) }}</span>
        </li>
      </ul>
    </section>
  </div>
</template>
