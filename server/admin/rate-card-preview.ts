import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import {
  buildPreview,
  monthBounds,
  type PreviewCard,
  type PreviewDraft,
  type PreviewUsageRow,
  type RateCardPreviewResult,
} from '../../shared/admin/rate-card-preview'
import { scopeIsRateCardPriced } from './rate-card-scope'

type Tx = PostgresJsDatabase<Record<string, unknown>>

interface UsageSqlRow extends Record<string, unknown> {
  day: string
  region_id: string | null
  model: string
  token_type: string
  tokens: string
}
interface CardSqlRow extends Record<string, unknown> {
  id: string
  region_id: string | null
  version: number
  from_ts: string | null
  to_ts: string | null
  unit: string
  unit_qty: string
  unit_cost_usd: string
  model: string | null
}

export function toolOfScopeKey(scopeKey: string): string {
  return scopeKey.slice(scopeKey.indexOf(':') + 1)
}

export async function readRateCardPreview(
  tx: Tx,
  input: { scopeKey: string; regionId: string | null; month: string; draft: PreviewDraft },
): Promise<RateCardPreviewResult> {
  const { start, nextStart } = monthBounds(input.month)
  if (!scopeIsRateCardPriced(input.scopeKey)) {
    return buildPreview({ month: input.month, usage: [], cards: [], draft: input.draft, notPriced: true })
  }
  const tool = toolOfScopeKey(input.scopeKey)

  const usageRows = await tx.execute<UsageSqlRow>(sql`
    SELECT (period_start AT TIME ZONE 'UTC')::date::text AS day,
           region_id::text AS region_id,
           model,
           token_type,
           SUM(total_tokens)::text AS tokens
      FROM spend_rollup_daily
     WHERE tool = ${tool}
       AND period_start >= (${start}::date::timestamp AT TIME ZONE 'UTC')
       AND period_start < (${nextStart}::date::timestamp AT TIME ZONE 'UTC')
       AND (${input.regionId}::uuid IS NULL OR region_id = ${input.regionId}::uuid)
     GROUP BY 1, 2, 3, 4
  `)
  const usage: PreviewUsageRow[] = [...usageRows].map((r) => ({
    day: r.day,
    regionId: r.region_id,
    model: r.model,
    tokenType: r.token_type,
    tokens: Number(r.tokens),
  }))

  const cardRows = await tx.execute<CardSqlRow>(sql`
    SELECT rc.id::text AS id,
           rc.region_id::text AS region_id,
           rc.version,
           to_char(lower(rc.effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS from_ts,
           to_char(upper(rc.effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS to_ts,
           rl.unit,
           rl.unit_qty::text AS unit_qty,
           rl.unit_cost_usd::text AS unit_cost_usd,
           rl.model
      FROM rate_card rc
      JOIN rate_line rl ON rl.rate_card_id = rc.id
     WHERE rc.scope_key = ${input.scopeKey}
       AND rc.retired_at IS NULL
       AND rc.cou_id IS NULL
       AND rc.effective && tstzrange(
             (${start}::date::timestamp AT TIME ZONE 'UTC'),
             (${nextStart}::date::timestamp AT TIME ZONE 'UTC'))
       AND (rc.region_id IS NULL OR ${input.regionId}::uuid IS NULL OR rc.region_id = ${input.regionId}::uuid)
  `)
  const byCard = new Map<string, { card: PreviewCard; lines: PreviewCard['lines'][number][] }>()
  for (const r of cardRows) {
    const entry = byCard.get(r.id) ?? {
      card: { regionId: r.region_id, version: Number(r.version), fromTs: r.from_ts, toTs: r.to_ts, lines: [] },
      lines: [],
    }
    entry.lines.push({ unit: r.unit, unitQty: Number(r.unit_qty), unitCostUsd: Number(r.unit_cost_usd), model: r.model })
    byCard.set(r.id, entry)
  }
  const cards: PreviewCard[] = [...byCard.values()].map((e) => ({ ...e.card, lines: e.lines }))

  return buildPreview({ month: input.month, usage, cards, draft: input.draft })
}
