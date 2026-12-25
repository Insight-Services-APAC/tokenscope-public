import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { conversationKeyExpr } from '../db/conversation-key'
import { ladderSharesSql, onLadderSql, unplacedMoneyShareSql } from './ladder'
import {
  toCountsTowardsParts,
  type CountsTowards,
  type CountsTowardsBasis,
  type CountsTowardsWeighted,
} from '../../shared/usage/counts-towards'
import { REPO_BASES } from './spend/my-sessions'
import { M365_TOOL, m365RowVisibleSql } from '../m365/people'
import { m365SessionCostSql, m365SessionUsableSql } from '../m365/sessions'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export interface CountsTowardsKeys {
  sessionIds: readonly string[]
  legacySessionIds?: readonly string[]
  dayIds: readonly string[]
  m365SessionIds?: readonly string[]
  tool?: string
  bounds?: { from: string; to: string }
}

export type CountsTowardsKind = 'session' | 'provider-day' | 'm365-session'

interface PartRow extends Record<string, unknown> {
  kind: CountsTowardsKind
  id: string
  basis: CountsTowardsBasis
  project_id: string | null
  project_code: string | null
  project_display_name: string | null
  project_ended: boolean | null
  cost: string
  weight: string
  frozen: boolean
}

const list = (ids: readonly string[]): SQL =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )

export const countsTowardsKey = (kind: CountsTowardsKind, id: string): string => `${kind}:${id}`

export function countsTowardsStatement(teammateId: string, keys: CountsTowardsKeys): SQL {
  const arms: SQL[] = []
  if (keys.sessionIds.length > 0) {
    const legacy = keys.legacySessionIds ?? keys.sessionIds
    // why(perf): two equalities an index can answer, the legacy arm only when asked
    const legacyArm =
      legacy.length > 0
        ? sql`OR (ar.claude_session_id IS NULL AND ar.instance_id::text IN (${list(legacy)}))`
        : sql``
    arms.push(sql`
      SELECT 'session'::text AS kind, ${conversationKeyExpr('ar')} AS id, ar.tool AS tool,
             (ar.ts_event AT TIME ZONE 'UTC')::date AS day,
             ar.project_id, ar.project_basis AS basis,
             SUM(ar.cost_usd) AS cost, COUNT(*)::numeric AS n
        FROM attribution_record ar
       WHERE ar.teammate_id = ${teammateId}::uuid
         AND (ar.claude_session_id IN (${list(keys.sessionIds)}) ${legacyArm})
         ${keys.tool ? sql`AND ar.tool = ${keys.tool}` : sql``}
         ${keys.bounds ? sql`AND ar.ts_event >= ${keys.bounds.from}::timestamptz AND ar.ts_event < ${keys.bounds.to}::timestamptz` : sql``}
       GROUP BY 1, 2, 3, 4, 5, 6`)
  }
  if (keys.dayIds.length > 0) {
    arms.push(sql`
      SELECT 'provider-day'::text AS kind, uu.id::text AS id, uu.tool AS tool, uu.day AS day,
             uu.project_id, uu.project_basis AS basis,
             uu.cost_usd AS cost, 1::numeric AS n
        FROM unaccounted_usage uu
       WHERE uu.teammate_id = ${teammateId}::uuid
         AND ${m365RowVisibleSql(sql`uu.tool`)}
         AND uu.id IN (${sql.join(
           keys.dayIds.map((id) => sql`${id}::uuid`),
           sql`, `,
         )})`)
  }
  if (keys.m365SessionIds && keys.m365SessionIds.length > 0) {
    arms.push(sql`
      SELECT 'm365-session'::text AS kind, ms.id::text AS id, ${M365_TOOL}::text AS tool, ms.day AS day,
             ms.project_id, ms.project_basis AS basis,
             ${m365SessionCostSql(sql`ms`)} AS cost, 1::numeric AS n
        FROM m365_session ms
       WHERE ms.teammate_id = ${teammateId}::uuid
         AND ${m365SessionUsableSql(sql`ms`)}
         AND ms.id IN (${sql.join(
           keys.m365SessionIds.map((id) => sql`${id}::uuid`),
           sql`, `,
         )})`)
  }
  const onLadder = onLadderSql(sql`c.project_id`, sql`c.basis`)
  const teammate = sql`${teammateId}::uuid`
  return sql`
    WITH cells AS (${sql.join(arms, sql` UNION ALL `)}),
    parts AS (
      SELECT c.kind, c.id,
             CASE WHEN c.project_id IS NULL THEN 'own-none'
                  WHEN c.basis IS NULL THEN 'before-basis'
                  WHEN c.basis IN (${list([...REPO_BASES])}) THEN 'own-repo'
                  ELSE 'own-tag' END AS basis,
             c.project_id, 100::numeric AS pct, c.cost, c.n, FALSE AS frozen
        FROM cells c
       WHERE c.project_id IS NOT NULL OR c.basis IS NOT DISTINCT FROM 'person-none'
      UNION ALL
      SELECT c.kind, c.id, sh.basis, sh.project_id, sh.pct, c.cost, c.n, sh.ended AS frozen
        FROM cells c
       CROSS JOIN LATERAL ${ladderSharesSql(teammate, sql`c.tool`, sql`c.day`)} sh
       WHERE ${onLadder} AND sh.live
      UNION ALL
      SELECT c.kind, c.id, 'none', NULL::uuid,
             100 * ${unplacedMoneyShareSql(teammate, sql`c.tool`, sql`c.day`, sql`c.basis`)},
             c.cost, c.n, FALSE
        FROM cells c
       WHERE ${onLadder}
    )
    SELECT pt.kind, pt.id, pt.basis,
           pt.project_id::text AS project_id,
           p.code AS project_code,
           p.display_name AS project_display_name,
           COALESCE(p.end_date <= now(), FALSE) AS project_ended,
           SUM(pt.cost * pt.pct / 100)::text AS cost,
           SUM(pt.n * pt.pct / 100)::text AS weight,
           bool_or(pt.frozen) AS frozen
      FROM parts pt
      LEFT JOIN project p ON p.id = pt.project_id
     GROUP BY pt.kind, pt.id, pt.basis, pt.project_id, p.code, p.display_name, p.end_date
    HAVING SUM(pt.n * pt.pct / 100) > 0
  `
}

// why(security): teammateId is in every arm's WHERE, so an id that is not the caller's finds nothing
export async function fetchCountsTowards(
  tx: Tx,
  teammateId: string,
  keys: CountsTowardsKeys,
): Promise<Map<string, CountsTowards>> {
  const out = new Map<string, CountsTowards>()
  if (keys.sessionIds.length === 0 && keys.dayIds.length === 0 && !keys.m365SessionIds?.length) return out
  const rows = [...(await tx.execute<PartRow>(countsTowardsStatement(teammateId, keys)))]
  return foldCountsTowards(rows)
}

export function foldCountsTowards(rows: readonly PartRow[]): Map<string, CountsTowards> {
  const byRow = new Map<string, PartRow[]>()
  for (const r of rows) {
    const k = countsTowardsKey(r.kind, r.id)
    const held = byRow.get(k)
    if (held) held.push(r)
    else byRow.set(k, [r])
  }
  const out = new Map<string, CountsTowards>()
  for (const [k, group] of byRow) {
    const money = group.reduce((a, r) => a + Number(r.cost), 0)
    const weighted: CountsTowardsWeighted[] = group.map((r) => ({
      basis: r.basis,
      project_id: r.project_id,
      project_code: r.project_code,
      project_display_name: r.project_display_name,
      project_ended: r.project_ended === true,
      weight: money > 0 ? Number(r.cost) : Number(r.weight),
    }))
    const parts = toCountsTowardsParts(weighted)
    if (parts.length === 0) continue
    const frozen = group
      .filter((r) => r.frozen && r.project_code)
      .sort((a, b) => a.project_code!.localeCompare(b.project_code!))[0]
    out.set(k, {
      parts,
      frozen_project: frozen
        ? { code: frozen.project_code!, display_name: frozen.project_display_name }
        : null,
    })
  }
  return out
}

export type { PartRow as CountsTowardsPartRow }
