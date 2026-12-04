import { defineEventHandler } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { requestClock } from '../../../../utils/request-clock'
import { withRequestRls } from '../../../../db/request-rls'
import { readUnavailable, type ReadAvailability } from '../../../../utils/redact-probe-error'

export default defineEventHandler(async (event) => {
  const session = await requireRole(event, 'admin')
  const windowEnd = requestClock(event).now

  let driftRead: ReadAvailability = { available: true }
  const driftVisible = session.role === 'platform-admin'
  let rungsRead: ReadAvailability = { available: true }

  let costDrift: {
    spansCompared: number
    meanAbsDriftPct: number | null
    providerPricedSpans: number
    rateCardPricedSpans: number
    worstSpan: {
      spanKey: string
      model: string
      rateCardCostUsd: string
      lawCostUsd: string
      driftUsd: string
      pricedBy: string
    } | null
  } = {
    spansCompared: 0,
    meanAbsDriftPct: null,
    providerPricedSpans: 0,
    rateCardPricedSpans: 0,
    worstSpan: null,
  }

  const regionAnd =
    session.role === 'admin'
      ? sql`AND teammate_id IN (SELECT id FROM teammate WHERE region_id = ${session.regionId}::uuid)`
      : sql``
  const COSTING_WINDOW_DAYS = 7
  let costingRungs: {
    windowDays: number
    spans: number
    provider: number
    rateCard: number
    other: number
    ladderSpans: number
    rateCardPct: number | null
    fallbackModels: { model: string; spans: number }[]
  } = {
    windowDays: COSTING_WINDOW_DAYS,
    spans: 0,
    provider: 0,
    rateCard: 0,
    other: 0,
    ladderSpans: 0,
    rateCardPct: null,
    fallbackModels: [],
  }
  if (driftVisible) {
    try {
      const driftRows = await withRequestRls(event, (tx) =>
        tx.execute<{
          spans: string
          provider_spans: string
          rate_card_spans: string
          mean_abs_pct: string | null
          span_key: string | null
          model: string | null
          rate_card_cost_usd: string | null
          law_cost_usd: string | null
          drift_usd: string | null
          priced_by: string | null
        }>(sql`
          WITH windowed AS (
            SELECT * FROM v_cost_drift
            WHERE ts_event >= ${windowEnd}::timestamptz - interval '7 days' AND law_cost_usd > 0
          ),
          worst AS (
            SELECT * FROM windowed ORDER BY ABS(drift_usd) DESC LIMIT 1
          )
          SELECT
            (SELECT COUNT(*) FROM windowed)::text AS spans,
            (SELECT COUNT(*) FROM windowed WHERE priced_by <> 'rate-card')::text AS provider_spans,
            (SELECT COUNT(*) FROM windowed WHERE priced_by = 'rate-card')::text AS rate_card_spans,
            (SELECT AVG(ABS(drift_usd) / law_cost_usd) * 100 FROM windowed)::text AS mean_abs_pct,
            w.span_key, w.model,
            w.rate_card_cost_usd::text AS rate_card_cost_usd,
            w.law_cost_usd::text AS law_cost_usd,
            w.drift_usd::text AS drift_usd,
            w.priced_by
          FROM (SELECT 1) one
          LEFT JOIN worst w ON TRUE
        `),
      )
      const r = [...driftRows][0]
      const spans = Number(r?.spans ?? 0)
      costDrift = {
        spansCompared: spans,
        meanAbsDriftPct:
          r?.mean_abs_pct != null ? Number(Number(r.mean_abs_pct).toFixed(2)) : null,
        providerPricedSpans: Number(r?.provider_spans ?? 0),
        rateCardPricedSpans: Number(r?.rate_card_spans ?? 0),
        worstSpan:
          spans > 0 && r?.span_key != null
            ? {
                spanKey: r.span_key,
                model: r.model ?? 'unknown',
                rateCardCostUsd: r.rate_card_cost_usd ?? '0',
                lawCostUsd: r.law_cost_usd ?? '0',
                driftUsd: r.drift_usd ?? '0',
                pricedBy: r.priced_by ?? 'unknown',
              }
            : null,
      }
    } catch (err) {
      driftRead = readUnavailable(err, 'diagnostics:cost-drift')
    }
  }

  try {
    const rungRows = await withRequestRls(event, (tx) =>
      tx.execute<{
        spans: string
        provider_spans: string
        rate_card_spans: string
        other_spans: string
        fallback_models: { model: string; spans: number }[] | null
      }>(sql`
        WITH span AS (
          SELECT
            MAX(model) AS model,
            bool_or(cost_basis = 'provider-reported') AS any_provider,
            bool_or(cost_basis = 'estimated') AS any_estimated
          FROM attribution_record
          WHERE tool = 'claude-code'
            AND ts_event >= ${windowEnd}::timestamptz - make_interval(days => ${COSTING_WINDOW_DAYS}::int)
            ${regionAnd}
          GROUP BY instance_id, COALESCE(claude_session_id, ''), ts_event, COALESCE(source_run_id, '')
        ),
        totals AS (
          SELECT
            COUNT(*)::text AS spans,
            COUNT(*) FILTER (WHERE any_provider)::text AS provider_spans,
            COUNT(*) FILTER (WHERE NOT any_provider AND any_estimated)::text AS rate_card_spans,
            COUNT(*) FILTER (WHERE NOT any_provider AND NOT any_estimated)::text AS other_spans
          FROM span
        ),
        fallback AS (
          SELECT model, COUNT(*)::int AS spans
          FROM span
          WHERE NOT any_provider AND any_estimated
          GROUP BY model
          ORDER BY COUNT(*) DESC, model
          LIMIT 5
        )
        SELECT
          t.spans, t.provider_spans, t.rate_card_spans, t.other_spans,
          COALESCE(
            (SELECT json_agg(json_build_object('model', f.model, 'spans', f.spans)) FROM fallback f),
            '[]'::json
          ) AS fallback_models
        FROM totals t
      `),
    )
    const r = [...rungRows][0]
    const spans = Number(r?.spans ?? 0)
    const rateCard = Number(r?.rate_card_spans ?? 0)
    const provider = Number(r?.provider_spans ?? 0)
    const ladderSpans = provider + rateCard
    costingRungs = {
      windowDays: COSTING_WINDOW_DAYS,
      spans,
      provider,
      rateCard,
      other: Number(r?.other_spans ?? 0),
      ladderSpans,
      rateCardPct: ladderSpans > 0 ? Number(((rateCard / ladderSpans) * 100).toFixed(2)) : null,
      fallbackModels: (r?.fallback_models ?? []).map((m) => ({
        model: m.model,
        spans: Number(m.spans),
      })),
    }
  } catch (err) {
    rungsRead = readUnavailable(err, 'diagnostics:costing-rungs')
  }

  if (!driftVisible) {
    return {
      costDrift: null,
      costDriftScopedOut: {
        reason: 'platform-admin-only' as const,
        detail: 'Cost drift is estate-wide (it has no region), so only an Admin can read it.',
      },
      costingRungs,
      reads: { costingRungs: rungsRead },
    }
  }
  return { costDrift, costingRungs, reads: { costDrift: driftRead, costingRungs: rungsRead } }
})
