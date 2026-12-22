<script setup lang="ts">
import { computed } from 'vue'
import ScopeKpiTile from '../reporting/ScopeKpiTile.vue'
import { fmtUsd, fmtPct, fmtUtcDay } from '../../composables/useFormat'
import type { RunRate } from '#shared/schemas/usage'
import type { SpendLens } from '#shared/usage/lens'
import { BU_LABEL } from '#shared/reports/vocabulary'

export interface MeHeroTileWire {
  key: 'attributed' | 'chargeable' | 'budgeted' | 'quota' | 'active_days'
  value_usd?: string
  count?: number
  delta_pct?: number | null
  delta_abs?: number | null
  delta_empty_reason?: string | null
  spark?: number[]
  budgeted_share_pct?: number | null
  no_budget_usd?: string
  untagged_usd?: string
  assigned_usd?: string
  days_so_far?: number
  quota_basis?: 'window-month' | 'not-current-month' | 'custom-range'
}

export interface MeHeroWindowWire {
  from: string
  to: string
  is_month: boolean
  month: string | null
  days_elapsed: number | null
  days_in_month: number | null
  spark_partial?: boolean
}

export interface MeHeroQuota {
  total_usd: string
  base_allowance_usd: string
  allocation_usd: string
  quota_is_guide?: true
  projection:
    | { state: 'no-quota' }
    | { state: 'no-spend' }
    | { state: 'exhausted'; over_usd: string }
    | { state: 'projected'; date: string }
    | { state: 'not-at-this-pace' }
    | { state: 'shared' }
  counted?: { usd: string; assigned_usd: string; run_rate: RunRate }
  basis?: 'claude'
}

const props = defineProps<{
  tiles: MeHeroTileWire[]
  window: MeHeroWindowWire | null
  lane: SpendLens
  quota: MeHeroQuota | null
  runRate: RunRate | null
  mtdUsd: string | null
}>()

const DELTA_BASIS = 'vs last month'

function trendOf(v: number | null | undefined): 'up' | 'down' | 'flat' {
  if (v == null || v === 0) return 'flat'
  return v > 0 ? 'up' : 'down'
}

interface TileView {
  key: string
  label: string
  value: string
  sub?: string
  lead?: boolean
  noDelta?: boolean
  deltaLabel?: string
  deltaTrend?: 'up' | 'down' | 'flat'
  deltaEmpty?: string
  spark?: number[]
}

const chargebackSuffix = computed(() => (props.lane === 'chargeback' ? ': attributed usage in both lenses' : ''))

const sparkSpan = computed(() =>
  props.window?.is_month ? (props.window.days_in_month ?? undefined) : undefined,
)

const sparkPartial = computed(() => props.window?.spark_partial)

const quotaView = computed<TileView & { warn?: { kind: 'exhausted' | 'projected'; text: string } }>(() => {
  const base: TileView = { key: 'quota', label: 'Quota pace', value: '—' }
  const wire = props.tiles.find((t) => t.key === 'quota')
  if (props.lane === 'chargeback') {
    return {
      ...base,
      label: 'Quota',
      deltaEmpty:
        'your quota (allowance + your share of project budgets) measures attributed usage, so it is not shown in the chargeback lens. Switch to Usage to see it.',
    }
  }
  if (wire?.quota_basis === 'custom-range') {
    return {
      ...base,
      deltaEmpty: 'your quota is a calendar-month measure, shown under a month window, not a custom range',
    }
  }
  if (wire?.quota_basis === 'not-current-month') {
    return {
      ...base,
      deltaEmpty: 'your quota measures the current month: switch to This month to see it',
    }
  }
  const q = props.quota
  const claude = q?.basis === 'claude'
  const word = claude ? 'Claude quota' : 'quota'
  const rr = q?.counted?.run_rate ?? props.runRate
  if (!q || !rr) return { ...base, deltaEmpty: 'no quota to measure against' }
  const value = rr.is_projection
    ? `~${fmtUsd(rr.projected_month_end_usd)}`
    : `${fmtUsd(q.counted?.usd ?? props.mtdUsd ?? '0')}`
  const leftOut = q.counted && (!claude || Number(q.counted.assigned_usd) > 0) ? ` · leaves out ${fmtUsd(q.counted.assigned_usd)} on assigned projects` : ''
  const sub = (rr.is_projection
    ? `of your ${fmtUsd(q.total_usd)} ${word}: ${fmtUsd(q.base_allowance_usd)} allowance + ${fmtUsd(q.allocation_usd)} your share of project budgets · linear run-rate, day ${rr.days_elapsed} of ${rr.days_in_month}`
    : `so far, of your ${fmtUsd(q.total_usd)} ${word}: ${fmtUsd(q.base_allowance_usd)} allowance + ${fmtUsd(q.allocation_usd)} your share of project budgets · day ${rr.days_elapsed} of ${rr.days_in_month}`) + leftOut
  const p = q.projection
  const warn =
    p.state === 'exhausted'
      ? {
          kind: 'exhausted' as const,
          text: `⚠ your ${word} is exhausted: ${fmtUsd(p.over_usd)} over ${fmtUsd(q.total_usd)}.`,
        }
      : p.state === 'projected'
        ? { kind: 'projected' as const, text: `⚠ on pace to use up your ${word} around ${fmtUtcDay(p.date)}` }
        : undefined
  return { ...base, label: claude ? 'Claude quota pace' : base.label, value, sub, warn, noDelta: true }
})

const views = computed<Array<TileView & { warn?: { kind: string; text: string } }>>(() =>
  props.tiles.map((t) => {
    const moneyDelta = (): Pick<TileView, 'deltaLabel' | 'deltaTrend' | 'deltaEmpty'> =>
      t.delta_pct != null
        ? { deltaLabel: fmtPct(Math.abs(t.delta_pct)), deltaTrend: trendOf(t.delta_pct) }
        : { deltaEmpty: t.delta_empty_reason ?? undefined }
    switch (t.key) {
      case 'attributed':
        return {
          key: t.key,
          label: 'Attributed usage',
          value: fmtUsd(t.value_usd ?? '0'),
          sub: `every provider, tagged or not${chargebackSuffix.value}`,
          lead: props.lane === 'usage',
          spark: t.spark,
          ...moneyDelta(),
        }
      case 'chargeable':
        return {
          key: t.key,
          label: 'Chargeable',
          value: fmtUsd(t.value_usd ?? '0'),
          sub: `reaches a ${BU_LABEL} · not an invoice`,
          lead: true,
          spark: t.spark,
          ...moneyDelta(),
        }
      case 'budgeted': {
        const share = t.budgeted_share_pct != null ? `${fmtPct(t.budgeted_share_pct)} on budgeted projects` : 'no attributed spend yet'
        return {
          key: t.key,
          label: 'Budgeted share',
          value: fmtUsd(t.value_usd ?? '0'),
          sub:
            `${share} · ${fmtUsd(t.no_budget_usd ?? '0')} no budget` +
            (t.assigned_usd ? ` · ${fmtUsd(t.assigned_usd)} assigned` : '') +
            ` · ${fmtUsd(t.untagged_usd ?? '0')} untagged`,
          spark: t.spark,
          ...moneyDelta(),
        }
      }
      case 'active_days': {
        const delta =
          t.delta_abs != null
            ? {
                deltaLabel: t.delta_abs === 0 ? 'no change' : String(Math.abs(t.delta_abs)),
                deltaTrend: trendOf(t.delta_abs),
              }
            : { deltaEmpty: t.delta_empty_reason ?? undefined }
        return {
          key: t.key,
          label: 'Active days',
          value: String(t.count ?? 0),
          sub: `of ${t.days_so_far ?? 0} so far${chargebackSuffix.value}`,
          spark: t.spark,
          ...delta,
        }
      }
      case 'quota':
        return quotaView.value
      default:
        return { key: t.key, label: t.key, value: '—', noDelta: true }
    }
  }),
)
</script>

<template>
  <div class="kpi-row" data-testid="me-hero-tiles">
    <div v-for="v in views" :key="v.key" :data-testid="`me-tile-${v.key}`" class="min-w-0">
      <ScopeKpiTile
        :label="v.label"
        :value="v.value"
        :sub="v.sub"
        :spark="v.spark"
        :spark-span="sparkSpan"
        :spark-partial="sparkPartial"
        :delta-label="v.noDelta ? undefined : v.deltaLabel"
        :delta-basis="v.deltaLabel ? DELTA_BASIS : undefined"
        :delta-trend="v.deltaTrend"
        :delta-empty="v.noDelta ? undefined : v.deltaEmpty"
        :emphasis="v.lead"
        class="h-full"
      >
        <template v-if="v.warn" #footer>
          <p
            v-if="v.warn.kind === 'exhausted'"
            class="text-[11px] text-rag-red font-semibold"
            data-testid="quota-exhausted"
          >{{ v.warn.text }}</p>
          <p
            v-else
            class="text-[11px] text-rag-amber font-semibold"
            data-testid="quota-exhaustion"
          >{{ v.warn.text }}</p>
        </template>
      </ScopeKpiTile>
    </div>
  </div>
</template>
