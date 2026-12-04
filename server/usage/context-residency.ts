import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { clipToDetailFloor } from '../../shared/reports/provider-detail-floor'
import { providerRetentionMonths } from './provider-retention'
import {
  CONTEXT_UNBANDED_REASON_LABELS,
  compareContextBands,
  type ContextUnbandedReason,
} from '../../shared/reports/context-window'

type AnyDb = PostgresJsDatabase<Record<string, unknown>>

export interface ContextResidencySegment {
  band: string
  costUsd: number
}

export interface ContextResidencyRemainder {
  costUsd: number
  reason: ContextUnbandedReason
  label: string
}

export interface ContextResidency {
  window: { from: string; to: string }
  segments: ContextResidencySegment[]
  remainder: ContextResidencyRemainder | null
  totalUsd: number | null
  detailFrom?: string | null
  detailNote?: string | null
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10)
}

// why(provider): Anthropic rows only; a GitHub row's context_window is NULL because Copilot has no such dimension
export async function contextWindowResidency(
  db: AnyDb,
  teammateId: string,
  window: { from: string; to: string },
): Promise<ContextResidency> {
  // why(invariant): the floor and the rows come from ONE statement (one snapshot), so a retirement that commits meanwhile cannot leave rows read under an old floor beside a note computed from a new one.
  const read = [
    ...(await db.execute<{ floor: string | null; context_window: string | null; cost_usd: string | null }>(sql`
    WITH f AS (
      SELECT COALESCE((SELECT archived_through FROM provider_usage_archive_state WHERE id = 'singleton'), '-infinity'::date) AS at
    )
    SELECT CASE WHEN f.at = '-infinity'::date THEN NULL ELSE f.at::text END AS floor, r.context_window, r.cost_usd
      FROM f
      LEFT JOIN LATERAL (
        SELECT context_window, COALESCE(SUM(cost_usd), 0)::text AS cost_usd
          FROM provider_usage_fact
         WHERE teammate_id = ${teammateId}::uuid
           AND date >= GREATEST(${window.from}::date, f.at)
           AND date <= ${window.to}::date
           AND provider = 'anthropic'
           AND cost_type IS NOT NULL
         GROUP BY context_window) r ON TRUE`)),
  ]
  const floor = read[0]?.floor ?? null
  // why(invariant): window.to is an inclusive day and clipToDetailFloor takes an exclusive end, so a window ending on the floor day still reads that day.
  const clipped = clipToDetailFloor(window.from, nextDay(window.to), floor, providerRetentionMonths())
  // why(invariant): a window reaching below the archive floor shows the note and no figures, never the kept part alone, so no total can be read as the whole window.
  const rows = clipped.detailNote !== null
    ? []
    : read.filter((r) => r.cost_usd !== null).map((r) => ({ context_window: r.context_window, cost_usd: r.cost_usd as string }))

  const segments: ContextResidencySegment[] = []
  let unbandedUsd = 0
  for (const r of rows) {
    const usd = Number(r.cost_usd)
    if (r.context_window === null) unbandedUsd += usd
    else segments.push({ band: r.context_window, costUsd: usd })
  }
  segments.sort((a, b) => compareContextBands(a.band, b.band))

  const remainder: ContextResidencyRemainder | null =
    unbandedUsd > 0
      ? {
          costUsd: unbandedUsd,
          reason: 'before-collection',
          label: CONTEXT_UNBANDED_REASON_LABELS['before-collection'],
        }
      : null

  return {
    window,
    segments,
    remainder,
    // why(invariant): a window reaching below the archive floor has no total at all, since a zero would read as a figure.
    totalUsd: clipped.detailNote !== null ? null : segments.reduce((a, s) => a + s.costUsd, 0) + unbandedUsd,
    detailFrom: clipped.detailFrom,
    detailNote: clipped.detailNote,
  }
}
