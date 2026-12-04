import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  TIER_BANDS,
  bandForModel,
  type ContextWindowExposure,
  type ExposureKind,
  type ExposureUnit,
  type TierBand,
  type TierExposure,
  type TierExposureArm,
  type TierExposureBand,
  type TierExposureCell,
} from '../../../shared/reports/tier-exposure'
import { compareContextBands } from '../../../shared/reports/context-window'
import { fetchCatalog, resolveTier, type CatalogEntry } from '../../usage/insights'
import type { UsageWindow } from '../params'
import { clipToDetailFloor } from '../../../shared/reports/provider-detail-floor'
import { providerRetentionMonths } from '../../usage/provider-retention'
import { scopeSql, type FinanceScope } from './scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const KNOWN_PROVIDERS = ['anthropic', 'github'] as const

// why(provider): github ai_credits_used sits at the record root at day grain, so Copilot money cannot be banded by model.
function kindFor(provider: string): ExposureKind {
  return provider === 'github' ? 'mix-only' : 'cost-and-tokens'
}

function unitFor(provider: string): ExposureUnit {
  return provider === 'github' ? 'interactions' : 'tokens'
}

const UNBANDED_NOTE: Record<string, string> = {
  github: 'No model split exists for Copilot credits.',
}

export interface TierExposureFactRow extends Record<string, unknown> {
  provider: string
  model: string | null
  context_window: string | null
  day: string
  spend: string
  tokens: string
  token_rows: number
  interactions: string
  interaction_rows: number
}

interface Acc {
  spendUsd: number
  consumption: number | null
}

function addConsumption(acc: Acc, value: number, counted: boolean): void {
  if (!counted) return
  acc.consumption = (acc.consumption ?? 0) + value
}

export async function fetchTierExposure(
  tx: Tx,
  scope: FinanceScope,
  window: UsageWindow,
): Promise<TierExposure> {
  const windowStart = window.startIso.slice(0, 10)
  const windowEnd = window.endIso.slice(0, 10)

  // why(invariant): the floor, the rows and the presence flags come back from ONE statement, one snapshot, and the rows are clamped to that same floor (in the aggregate, so the date bounds stay constants for the planner), so a retirement cannot land between them and a late row below the floor is never read.
  // why(perf): MIN(date) IS NOT NULL, not EXISTS; an EXISTS on a common value plans as a sequential scan of the whole lane.
  const [facts] = [
    ...(await tx.execute<{ floor: string | null; anthropic: boolean; github: boolean; facts: TierExposureFactRow[] }>(sql`
    WITH f AS (SELECT archived_through AS floor FROM provider_usage_archive_state WHERE id = 'singleton')
    SELECT (SELECT floor::text FROM f) AS floor,
           (SELECT MIN(date) FROM provider_usage_fact WHERE provider = 'anthropic') IS NOT NULL AS anthropic,
           (SELECT MIN(date) FROM provider_usage_fact WHERE provider = 'github')    IS NOT NULL AS github,
           COALESCE((
             SELECT json_agg(q ORDER BY q.day) FILTER (WHERE q.day >= COALESCE((SELECT floor::text FROM f), '0000-00-00'))
             FROM (
               SELECT provider,
                      model,
                      context_window::text AS context_window,
                      to_char(date, 'YYYY-MM-DD') AS day,
                      COALESCE(SUM(cost_usd), 0)::text                                       AS spend,
                      COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)::text AS tokens,
                      COUNT(*) FILTER (WHERE input_tokens IS NOT NULL
                                          OR output_tokens IS NOT NULL)::int                 AS token_rows,
                      COALESCE(SUM(COALESCE(requests, 0)), 0)::text                          AS interactions,
                      COUNT(*) FILTER (WHERE requests IS NOT NULL)::int                      AS interaction_rows
               FROM v_provider_usage_fact_current
               WHERE ${scopeSql(scope)}
                 AND date >= ${windowStart}::date
                 AND date <  ${windowEnd}::date
               GROUP BY provider, model, context_window, date
             ) q
           ), '[]'::json) AS facts`)),
  ]
  const catalog = await fetchCatalog(tx)
  const rows = facts?.facts ?? []
  // why(invariant): tier bands need the model and token detail the lane keeps for the retention window; below the archive floor the window is clipped, never partly answered, and the card's window says the clipped period.
  const detail = clipToDetailFloor(windowStart, windowEnd, facts?.floor ?? null, providerRetentionMonths())
  const { startDate, endDate } = detail
  const everWritten = new Set<string>()
  if (facts?.anthropic) everWritten.add('anthropic')
  if (facts?.github) everWritten.add('github')

  const lastDay = new Date(Date.parse(`${endDate}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10)
  const built = buildTierExposure([...rows], catalog, everWritten, {
    from: startDate,
    to: lastDay < startDate ? startDate : lastDay,
  })
  return detail.detailFrom
    ? { ...built, detailFrom: detail.detailFrom, detailNote: detail.detailNote, detailRetired: detail.retired }
    : built
}

export function buildTierExposure(
  rows: readonly TierExposureFactRow[],
  catalog: readonly CatalogEntry[],
  everWritten: ReadonlySet<string>,
  window: { from: string; to: string },
): TierExposure {
  const providers = new Set<string>([...KNOWN_PROVIDERS, ...rows.map((r) => r.provider)])

  const bandCache = new Map<string, TierBand>()
  const bandOf = (model: string | null): TierBand => {
    if (!model) return 'no-model'
    const hit = bandCache.get(model)
    if (hit) return hit
    const band = bandForModel(model, resolveTier(model, [...catalog]))
    bandCache.set(model, band)
    return band
  }

  const arms: TierExposureArm[] = []
  for (const provider of providers) {
    const kind = kindFor(provider)
    const unit = unitFor(provider)
    const mine = rows.filter((r) => r.provider === provider)

    const periodTotals = new Map<TierBand, Acc>()
    const dayTotals = new Map<string, Map<TierBand, Acc>>()
    let unbandedSpendUsd = 0

    const ctxBands = new Map<string, { spendUsd: number; tokens: number | null }>()
    let ctxUnbandedSpendUsd = 0

    for (const r of mine) {
      const band = bandOf(r.model)
      const spend = Number(r.spend)
      const banded = kind === 'cost-and-tokens' ? spend : 0
      if (kind === 'mix-only') unbandedSpendUsd += spend

      const consumption = unit === 'interactions' ? Number(r.interactions) : Number(r.tokens)
      const counted = unit === 'interactions' ? r.interaction_rows > 0 : r.token_rows > 0

      if (kind === 'cost-and-tokens') {
        if (r.context_window !== null) {
          const ctx = ctxBands.get(r.context_window) ?? { spendUsd: 0, tokens: null }
          ctx.spendUsd += spend
          if (r.token_rows > 0) ctx.tokens = (ctx.tokens ?? 0) + Number(r.tokens)
          ctxBands.set(r.context_window, ctx)
        } else {
          ctxUnbandedSpendUsd += spend
        }
      }

      const period = periodTotals.get(band) ?? { spendUsd: 0, consumption: null }
      period.spendUsd += banded
      addConsumption(period, consumption, counted)
      periodTotals.set(band, period)

      let byBand = dayTotals.get(r.day)
      if (!byBand) {
        byBand = new Map<TierBand, Acc>()
        dayTotals.set(r.day, byBand)
      }
      const day = byBand.get(band) ?? { spendUsd: 0, consumption: null }
      day.spendUsd += banded
      addConsumption(day, consumption, counted)
      byBand.set(band, day)
    }

    const bandedSpendUsd = [...periodTotals.values()].reduce((a, b) => a + b.spendUsd, 0)
    let totalConsumption: number | null = null
    let consumptionCoveredSpendUsd = 0
    for (const acc of periodTotals.values()) {
      if (acc.consumption === null) continue
      totalConsumption = (totalConsumption ?? 0) + acc.consumption
      consumptionCoveredSpendUsd += acc.spendUsd
    }

    const bands: TierExposureBand[] = TIER_BANDS.map((band) => {
      const acc = periodTotals.get(band) ?? { spendUsd: 0, consumption: null }
      return {
        band,
        spendUsd: acc.spendUsd,
        consumption: acc.consumption,
        spendSharePct: bandedSpendUsd > 0 ? acc.spendUsd / bandedSpendUsd : null,
        consumptionSharePct:
          acc.consumption !== null && totalConsumption !== null && totalConsumption > 0
            ? acc.consumption / totalConsumption
            : null,
      }
    })

    const series: TierExposureCell[] = []
    for (const [day, byBand] of [...dayTotals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      for (const band of TIER_BANDS) {
        const acc = byBand.get(band)
        if (!acc || (acc.spendUsd === 0 && acc.consumption === null)) continue
        series.push({ day, band, spendUsd: acc.spendUsd, consumption: acc.consumption })
      }
    }

    let contextWindow: ContextWindowExposure | null = null
    if (kind === 'cost-and-tokens') {
      const ctxBandedSpendUsd = [...ctxBands.values()].reduce((a, b) => a + b.spendUsd, 0)
      const ctxCountedTokens = [...ctxBands.values()].reduce<number | null>(
        (a, b) => (b.tokens === null ? a : (a ?? 0) + b.tokens),
        null,
      )
      contextWindow = {
        bands: [...ctxBands.entries()]
          .sort(([a], [b]) => compareContextBands(a, b))
          .map(([band, acc]) => ({
            band,
            spendUsd: acc.spendUsd,
            spendSharePct: ctxBandedSpendUsd > 0 ? acc.spendUsd / ctxBandedSpendUsd : null,
            tokens: acc.tokens,
            tokensSharePct:
              acc.tokens !== null && ctxCountedTokens !== null && ctxCountedTokens > 0
                ? acc.tokens / ctxCountedTokens
                : null,
          })),
        bandedSpendUsd: ctxBandedSpendUsd,
        unbandedSpendUsd: ctxUnbandedSpendUsd,
        unbandedReason: ctxUnbandedSpendUsd > 0 ? 'before-collection' : null,
      }
    }

    arms.push({
      provider,
      kind,
      availability: everWritten.has(provider) ? 'ok' : 'no-data-yet',
      unit,
      bandedSpendUsd,
      unbandedSpendUsd,
      unbandedNote: unbandedSpendUsd > 0 ? (UNBANDED_NOTE[provider] ?? null) : null,
      totalConsumption,
      consumptionCoveredSpendUsd,
      bands,
      series,
      contextWindow,
    })
  }

  const rank = (p: string) => {
    const i = (KNOWN_PROVIDERS as readonly string[]).indexOf(p)
    return i === -1 ? KNOWN_PROVIDERS.length : i
  }
  arms.sort((a, b) => rank(a.provider) - rank(b.provider) || a.provider.localeCompare(b.provider))

  return { window, bandOrder: [...TIER_BANDS], providers: arms }
}
