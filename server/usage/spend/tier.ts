import { sql, type SQL } from 'drizzle-orm'
import { bandForModel } from '../../../shared/reports/tier-exposure'
import { clipToDetailFloor } from '../../../shared/reports/provider-detail-floor'
import { CODEX_MIXED_MODELS, OPENAI_LANE } from '../../../shared/usage/openai-surface'
import { canonicalModel } from '../../../shared/usage/model-key'
import { exposureSourcesOf, exposureToolsSql, modelGapReasonOf } from '../../../shared/usage/provider-capabilities'
import { rollupFrom, scopeSql, type FinanceScope, type UsageScope } from '../../reporting/engine/scope'
import { rollupUnpricedTokens } from '../codex-pricing'
import { fetchCatalog, resolveTier } from '../insights'
import { providerRetentionMonths } from '../provider-retention'
import type { SpendTx } from './core'
import type { FloorDisclosure, SpendWindow, TierExposureRow } from './types'

// why(provider): OpenAI Codex has no provider lane rows, so its arm reads the attributed usage rollup, aliased `u`, under the caller's usage scope.
export interface CodexSource {
  from: SQL
  where: SQL
}

export const codexSourceOf = (scope: UsageScope): CodexSource => ({ from: rollupFrom(scope, 'u'), where: scopeSql(scope) })

export interface TierExposureQuery {
  finance: FinanceScope
  window: SpendWindow
  codex?: CodexSource
}

export type DetailClip = ReturnType<typeof clipToDetailFloor>

export interface TierExposureResult {
  rows: TierExposureRow[]
  floor: FloorDisclosure
  detail: DetailClip
  everWritten: string[]
  window: { from: string; to: string }
}

interface FactRow extends Record<string, unknown> {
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

// why(provider): the Codex client names a model it cannot read `unknown` (codex-thread-source.mjs), so that is no model.
const CODEX_UNKNOWN_MODEL = 'unknown'

// why(invariant): each rollup row splits into its priced part and its unpriced tokens, so unpriced tokens never count as priced usage, even on a day that also had priced usage of the same model.
async function codexRows(tx: SpendTx, src: CodexSource, from: string, to: string, band: (model: string | null) => string): Promise<TierExposureRow[]> {
  const rows = await tx.execute<{ model: string | null; day: string; spend: string; tokens: string; unpriced: boolean }>(sql`
    WITH r AS (
      SELECT u.model, u.day, u.cost_usd, u.tokens, ${rollupUnpricedTokens('u')} AS unp
        FROM ${src.from}
       WHERE ${src.where} AND u.tool IN (${exposureToolsSql(OPENAI_LANE)})
         AND u.day >= ${from}::date AND u.day < ${to}::date
    )
    SELECT r.model, to_char(r.day, 'YYYY-MM-DD') AS day, p.unpriced,
           SUM(p.spend)::text AS spend, SUM(p.tokens)::text AS tokens
      FROM r
     CROSS JOIN LATERAL (VALUES (FALSE, r.cost_usd, r.tokens - r.unp), (TRUE, 0::numeric, r.unp)) AS p(unpriced, spend, tokens)
     WHERE CASE WHEN p.unpriced THEN p.tokens <> 0 ELSE NOT (r.unp > 0 AND p.spend = 0 AND p.tokens = 0) END
     GROUP BY r.model, r.day, p.unpriced`)
  return [...rows].map((r) => {
    const unplaced = r.unpriced || !r.model || r.model === CODEX_MIXED_MODELS || r.model === CODEX_UNKNOWN_MODEL
    const tokens = Number(r.tokens)
    return {
      key: `${OPENAI_LANE}\u0000${r.model ?? ''}\u0000${r.day}\u0000${r.unpriced}`,
      label: r.model ?? 'No model',
      dims: { day: r.day, model: r.model },
      usd: Number(r.spend),
      tokens: r.unpriced ? 0 : tokens,
      interactions: 0,
      measured: !unplaced,
      unpricedTokens: r.unpriced ? tokens : 0,
      unpricedRecords: 0,
      gaps: [],
      sources: exposureSourcesOf(OPENAI_LANE),
      provider: OPENAI_LANE,
      tier: band(r.model),
      contextWindow: null,
      tokensMeasured: true,
      interactionsMeasured: false,
    }
  })
}

function foldFacts(facts: readonly FactRow[], band: (model: string | null) => string): TierExposureRow[] {
  const out = new Map<string, TierExposureRow>()
  for (const f of facts) {
    const model = f.model ? canonicalModel(f.model).key : null
    const key = `${f.provider}\u0000${model ?? ''}\u0000${f.context_window ?? ''}\u0000${f.day}`
    const usd = Number(f.spend)
    let row = out.get(key)
    if (!row) {
      row = {
        key, label: model ?? 'No model', dims: { day: f.day, model }, usd: 0, tokens: 0, interactions: 0,
        measured: model !== null, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: exposureSourcesOf(f.provider),
        provider: f.provider, tier: band(model), contextWindow: f.context_window,
        tokensMeasured: false, interactionsMeasured: false,
      }
      out.set(key, row)
    }
    row.usd += usd
    row.tokens += Number(f.tokens)
    row.interactions += Number(f.interactions)
    row.tokensMeasured ||= f.token_rows > 0
    row.interactionsMeasured ||= f.interaction_rows > 0
    if (model === null && usd !== 0) {
      const reason = modelGapReasonOf(f.provider)
      const gap = row.gaps.find((g) => g.reason === reason)
      if (gap) gap.usd += usd
      else row.gaps.push({ reason, usd })
    }
  }
  return [...out.values()]
}

// why(invariant): the floor, the rows and the presence flags come back from ONE statement, one snapshot, and the rows are clamped to that same floor (in the aggregate, so the date bounds stay constants for the planner), so a retirement cannot land between them and a late row below the floor is never read.
// why(perf): MIN(date) IS NOT NULL, not EXISTS; an EXISTS on a common value plans as a sequential scan of the whole lane.
export async function tierExposure(tx: SpendTx, q: TierExposureQuery): Promise<TierExposureResult> {
  const windowStart = q.window.startIso.slice(0, 10)
  const windowEnd = q.window.endIso.slice(0, 10)
  const [facts] = [
    ...(await tx.execute<{ floor: string | null; anthropic: boolean; github: boolean; facts: FactRow[] }>(sql`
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
               WHERE ${scopeSql(q.finance)}
                 AND date >= ${windowStart}::date
                 AND date <  ${windowEnd}::date
               GROUP BY provider, model, context_window, date
             ) q
           ), '[]'::json) AS facts`)),
  ]
  const catalog = await fetchCatalog(tx)
  const bandCache = new Map<string, string>()
  const band = (model: string | null): string => {
    if (!model) return 'no-model'
    const hit = bandCache.get(model)
    if (hit) return hit
    const b = bandForModel(model, resolveTier(model, [...catalog]))
    bandCache.set(model, b)
    return b
  }
  // why(invariant): tier bands need the model and token detail the lane keeps for the retention window; below the archive floor the window is clipped, never partly answered, and the card's window says the clipped period.
  const floor = facts?.floor ?? null
  const detail = clipToDetailFloor(windowStart, windowEnd, floor, providerRetentionMonths())
  const everWritten: string[] = []
  if (facts?.anthropic) everWritten.push('anthropic')
  if (facts?.github) everWritten.push('github')

  const lastDay = new Date(Date.parse(`${detail.endDate}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10)
  const codex = q.codex ? await codexRows(tx, q.codex, detail.startDate, detail.endDate, band) : []
  if (codex.length > 0) everWritten.push(OPENAI_LANE)
  const rows = [...foldFacts(facts?.facts ?? [], band), ...codex]
  return {
    rows,
    floor: { archivedThrough: floor, windowReachesBelow: floor !== null && windowStart < floor },
    detail,
    everWritten,
    window: { from: detail.startDate, to: lastDay < detail.startDate ? detail.startDate : lastDay },
  }
}
