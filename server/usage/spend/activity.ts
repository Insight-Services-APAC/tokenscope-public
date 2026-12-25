import { sql, type SQL } from 'drizzle-orm'
import { activityKey, activityLabel } from '../activity-key'
import { ladderSharesSql } from '../ladder'
import { num } from '../complete-spend'
import { rowLeavesOutPriceSql } from '../m365-lane'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import { byUsdDesc, foldGroups, readFloor, readGroups, type SpendTx } from './core'
import type { SpendQuery, SpendResult, SpendRow } from './types'

const REVIEW = PROVIDER_CAPABILITIES['copilot-code-review']
const NO_ACTIVITY_KEY = '__no_activity'
export const NO_ACTIVITY_LABEL = 'Kind of work not given'

// why(invariant): the one definition of the review money the default activity covers, a row per person-day and project (the project a tag or a share of the ladder put it on), so the total, the person's cube and a project's cube move the same money.
export function reviewRowsSql(q: SpendQuery): SQL {
  const w = q.window
  const p = q.scope.projectIds?.[0] ?? null
  const day = sql`(uu.day::timestamp AT TIME ZONE 'UTC') >= ${w.startIso}::timestamptz AND (uu.day::timestamp AT TIME ZONE 'UTC') < ${w.endIso}::timestamptz`
  const who = p ? sql`TRUE` : sql`uu.teammate_id = ${q.scope.teammateId!}::uuid`
  return sql`
    SELECT uu.day, uu.teammate_id, COALESCE(uu.project_id, sh.project_id) AS project_id,
           COALESCE(sh.assigned, FALSE) AS assigned,
           CASE WHEN uu.project_id IS NOT NULL THEN uu.cost_usd ELSE uu.cost_usd * COALESCE(sh.pct, 0) / 100 END AS usd
      FROM unaccounted_usage uu
      LEFT JOIN LATERAL (
        SELECT s.project_id, SUM(s.pct) AS pct, bool_or(s.basis = 'assigned') AS assigned
          FROM ${ladderSharesSql(sql`uu.teammate_id`, sql`uu.tool`, sql`uu.day`)} s
         WHERE s.live AND s.activity IS NULL AND s.project_id IS NOT NULL${p ? sql` AND s.project_id = ${p}::uuid` : sql``}
         GROUP BY s.project_id
      ) sh ON uu.project_id IS NULL AND uu.project_basis IS DISTINCT FROM 'person-none'
     WHERE uu.tool = ${REVIEW.tools[0]!} AND uu.surface = ${REVIEW.surface!}
       AND NOT uu.pre_surface_split AND uu.activity IS NULL AND ${day} AND ${who}
       -- why(provider): a day the provider priced for the person and only named the surfaces of (an App label) has no measured split, so its review row is not measured review work; the day stays "Kind of work not given", as spendBySurface leaves it unsplit.
       AND NOT EXISTS (SELECT 1 FROM v_copilot_surface_daily v
                        WHERE v.teammate_id = uu.teammate_id AND v.day = uu.day AND v.tool = ${REVIEW.tools[0]!} AND v.surfaces_used IS NOT NULL)
       AND ${p ? sql`(uu.project_id = ${p}::uuid OR (uu.project_id IS NULL AND sh.pct IS NOT NULL))` : sql`(uu.project_id IS NOT NULL OR sh.pct IS NOT NULL)`}`
}

// why(perf): the review money as one scalar, so a read that already sends a statement carries it as a column (spendByActivity) and a read that wants it alone selects it (spendDefaultActivityMove).
const defaultableReviewSql = (q: SpendQuery): SQL => sql`SELECT COALESCE(SUM(r.usd), 0)::text AS usd FROM (${reviewRowsSql(q)}) r`

async function defaultableReviewUsd(tx: SpendTx, q: SpendQuery): Promise<number> {
  const rows = await tx.execute<{ usd: string }>(defaultableReviewSql(q))
  return num([...rows][0]?.usd)
}

export async function spendByActivity(tx: SpendTx, q: SpendQuery): Promise<SpendResult> {
  if (q.scope.clamp) throw new Error('spendByActivity reads a project or a person')
  if (q.scope.projectIds?.length === 0) return { rows: [], floor: await readFloor(tx, q.window, q.archivedThrough) }
  const dflt = REVIEW.defaultActivity
  const [raw, floor] = await Promise.all([
    readGroups(tx, q, { activity: activityKey(sql`u.activity`) }, 'plain', sql`TRUE`, { unpriced: rowLeavesOutPriceSql() }, {
      label: activityLabel(sql`g.d_activity`),
      ...(dflt ? { dflt_label: activityLabel(sql`${dflt}::text`), review_usd: defaultableReviewSql(q) } : {}),
    }),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const reviewUsd = num(raw[0]?.outer.review_usd)
  const dfltLabel = raw[0]?.outer.dflt_label ?? dflt
  const rows = foldGroups(raw, (g) => ({
    key: g.dims.activity ?? NO_ACTIVITY_KEY,
    label: g.dims.activity ? (g.outer.label ?? g.dims.activity) : NO_ACTIVITY_LABEL,
    dims: { activity: g.dims.activity },
  }))
  const gaps = new Set(raw.filter((g) => g.agg.unpriced === 'true').map((g) => g.dims.activity ?? NO_ACTIVITY_KEY))
  for (const r of rows) if (gaps.has(r.key)) r.leavesOutPrice = true

  const none = rows.find((r) => r.key === NO_ACTIVITY_KEY)
  const moved = dflt && none ? Math.min(reviewUsd, none.usd) : 0
  if (dflt && none && moved > 0) {
    const f = moved / none.usd
    const target: SpendRow = rows.find((r) => r.key === dflt) ?? {
      key: dflt,
      label: dfltLabel ?? dflt,
      dims: { activity: dflt },
      usd: 0, tokens: 0, interactions: 0, measured: false, unpricedTokens: 0, unpricedRecords: 0, gaps: [], sources: [],
    }
    if (!rows.includes(target)) rows.push(target)
    // why(invariant): only the money moves; tokens and interactions stay with the row they were counted on, so the window's totals do not change.
    target.usd += moved
    none.usd -= moved
    for (const g of none.gaps) {
      const part = g.usd * f
      g.usd -= part
      const t = target.gaps.find((x) => x.reason === g.reason)
      if (t) t.usd += part
      else target.gaps.push({ reason: g.reason, usd: part })
    }
    none.gaps = none.gaps.filter((g) => g.usd !== 0)
    if (!target.sources.includes(REVIEW.key)) target.sources.push(REVIEW.key)
    target.sources.sort()
    if (none.usd === 0 && none.tokens === 0 && none.interactions === 0) rows.splice(rows.indexOf(none), 1)
  }
  return { rows: rows.sort(byUsdDesc), floor }
}

export interface DefaultActivityMove {
  key: string
  label: string
  usd: number
}

// why(invariant): the same read-time default spendByActivity applies, for a caller that reads its rows another way (the outlook's older months come from the daily rollup): how much measured, untagged review money in the window has no kind of work of its own and no assignment's, and the label the default activity carries.
export async function spendDefaultActivityMove(tx: SpendTx, q: SpendQuery): Promise<DefaultActivityMove | null> {
  const dflt = REVIEW.defaultActivity
  if (!dflt) return null
  const [usd, labels] = await Promise.all([
    defaultableReviewUsd(tx, q),
    tx.execute<{ label: string }>(sql`SELECT ${activityLabel(sql`${dflt}::text`)} AS label`),
  ])
  return usd > 0 ? { key: dflt, label: [...labels][0]?.label ?? dflt, usd } : null
}

// why(invariant): only money moves, and no more than the row with no kind of work holds, so the default changes a row's kind and never the total.
export function applyDefaultActivityMove<T extends { activity: string | null; costUsd: number; unpriced?: boolean }>(
  kinds: readonly T[],
  move: DefaultActivityMove | null,
): Array<{ activity: string | null; costUsd: number; unpriced?: boolean }> {
  const out: Array<{ activity: string | null; costUsd: number; unpriced?: boolean }> = kinds.map((k) => ({ activity: k.activity, costUsd: k.costUsd, ...(k.unpriced ? { unpriced: true } : {}) }))
  const none = out.find((k) => k.activity === null)
  const m = move && none ? Math.min(move.usd, none.costUsd) : 0
  if (!move || !none || m <= 0) return out
  none.costUsd -= m
  const target = out.find((k) => k.activity === move.label)
  if (target) target.costUsd += m
  else out.push({ activity: move.label, costUsd: m })
  return out.filter((k) => k.activity !== null || k.costUsd !== 0 || k.unpriced === true)
}
