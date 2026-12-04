import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type {
  ConcentrationCohortKey,
  ConcentrationSegmentKey,
  ConcentrationStats,
} from '../../../shared/reports/concentration'

type Tx = Pick<PostgresJsDatabase, 'execute'>

const SEGMENT_LABELS: Record<ConcentrationSegmentKey, string> = {
  power: 'Power users',
  heavy: 'Heavy users',
  typical: 'Typical users',
  light: 'Light users',
}
const COHORT_LABELS: Record<ConcentrationCohortKey, string> = {
  top1: 'Top 1%',
  next9: 'Next 9%',
  next40: 'Next 40%',
  bottom50: 'Bottom 50%',
}
const SEGMENT_ORDER: ConcentrationSegmentKey[] = ['power', 'heavy', 'typical', 'light']
const COHORT_ORDER: ConcentrationCohortKey[] = ['top1', 'next9', 'next40', 'bottom50']

export function concentrationBandsJson(costs: SQL): SQL {
  return sql`(
    WITH c AS (SELECT cost FROM ${costs} WHERE cost > 0),
    r AS (SELECT cost, ROW_NUMBER() OVER (ORDER BY cost DESC) AS rd FROM c),
    n AS (SELECT COUNT(*)::bigint AS n FROM c),
    k AS (
      SELECT n,
        GREATEST(1, FLOOR(n * 0.01 + 0.5))::bigint AS k1,
        GREATEST(1, FLOOR(n * 0.05 + 0.5))::bigint AS k5,
        GREATEST(1, FLOOR(n * 0.10 + 0.5))::bigint AS k10,
        GREATEST(1, FLOOR(n * 0.50 + 0.5))::bigint AS k50,
        GREATEST(1, FLOOR(n * 0.05 + 0.5))::bigint AS np,
        GREATEST(1, FLOOR(n * 0.15 + 0.5))::bigint AS nh,
        GREATEST(1, FLOOR(n * 0.25 + 0.5))::bigint AS nl
      FROM n
    ),
    m AS (
      SELECT r.cost, b.kind, b.band
      FROM r CROSS JOIN k
      CROSS JOIN LATERAL (VALUES
        ('all', 'all', TRUE),
        ('top', 'top1', r.rd <= k.k1),
        ('top', 'top5', r.rd <= k.k5),
        ('top', 'top10', r.rd <= k.k10),
        ('cohort', 'top1', r.rd <= k.k1),
        ('cohort', 'next9', r.rd > k.k1 AND r.rd <= k.k10),
        ('cohort', 'next40', r.rd > k.k10 AND r.rd <= k.k50),
        ('cohort', 'bottom50', r.rd > k.k50),
        ('segment', 'power', r.rd <= k.np),
        ('segment', 'heavy', r.rd > k.np AND r.rd <= k.np + k.nh),
        ('segment', 'typical', r.rd > k.np + k.nh AND r.rd <= k.n - k.nl),
        ('segment', 'light', r.rd > k.n - k.nl)
      ) AS b(kind, band, member)
      WHERE b.member
    ),
    ma AS (
      SELECT kind, band, cost,
             ROW_NUMBER() OVER (PARTITION BY kind, band ORDER BY cost ASC) AS ra,
             COUNT(*) OVER (PARTITION BY kind, band) AS cnt
      FROM m
    ),
    g AS (
      SELECT kind, band, MAX(cnt)::text AS count, SUM(cost)::text AS total,
             MAX(CASE WHEN ra = cnt / 2 + 1 THEN cost END)::text AS median
      FROM ma GROUP BY kind, band
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object('kind', kind, 'band', band, 'count', count, 'total', total, 'median', median)), '[]'::jsonb)
    FROM g
  )`
}

export interface ConcentrationBand {
  kind: string
  band: string
  count: string
  total: string
  median: string | null
}

export async function fetchConcentrationSql(tx: Tx, costs: SQL): Promise<ConcentrationStats> {
  const [row] = await tx.execute<{ bands: ConcentrationBand[] | string }>(
    sql`SELECT ${concentrationBandsJson(sql`(${costs}) src`)} AS bands`,
  )
  return concentrationFromBands(row?.bands ?? [])
}

export function concentrationFromBands(raw: ConcentrationBand[] | string): ConcentrationStats {
  const rows: ConcentrationBand[] = typeof raw === 'string' ? JSON.parse(raw) : raw
  const by = new Map<string, { count: number; total: number; median: number }>()
  for (const r of rows) {
    by.set(`${r.kind}:${r.band}`, {
      count: Number(r.count),
      total: Number(r.total),
      median: r.median === null ? 0 : Number(r.median),
    })
  }
  const all = by.get('all:all')
  const n = all?.count ?? 0
  const total = all?.total ?? 0
  if (n === 0 || total <= 0) {
    return { activeUsers: n, totalUsd: total, top1: 0, top5: 0, top10: 0, medianUsd: 0, segments: [], cohorts: [] }
  }
  const share = (band: string) => (by.get(`top:${band}`)?.total ?? 0) / total
  return {
    activeUsers: n,
    totalUsd: total,
    top1: share('top1'),
    top5: share('top5'),
    top10: share('top10'),
    medianUsd: all?.median ?? 0,
    segments: SEGMENT_ORDER.map((key) => {
      const s = by.get(`segment:${key}`) ?? { count: 0, total: 0, median: 0 }
      return {
        key,
        label: SEGMENT_LABELS[key],
        count: s.count,
        totalUsd: s.total,
        sharePct: s.total / total,
        avgUsd: s.count > 0 ? s.total / s.count : 0,
        medianUsd: s.median,
      }
    }),
    cohorts: COHORT_ORDER.flatMap((key) => {
      const c = by.get(`cohort:${key}`)
      if (!c || c.count === 0) return []
      return [{ key, label: COHORT_LABELS[key], count: c.count, totalUsd: c.total, sharePct: c.total / total }]
    }),
  }
}
