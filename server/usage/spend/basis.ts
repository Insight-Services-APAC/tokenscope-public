import { sql, type SQL } from 'drizzle-orm'
import { m365Aggregates, m365DisclosureOf, type M365AggregateRow } from '../m365-lane'
import { m365IncompleteNote } from '../../../shared/usage/microsoft-surface'
import { num } from '../complete-spend'
import { readFloor, resolveSource, type SpendTx } from './core'
import type { FloorDisclosure, SpendQuery } from './types'

export interface ToolBasisLine {
  tool: string
  basis: string
  costUsd: number
  unpriced?: boolean
}

export interface ToolBasisResult {
  rows: ToolBasisLine[]
  dollarsIncomplete: string | null
  unpricedMonths: string[]
  floor: FloorDisclosure
}

export const TAGGED_BASIS = 'own-tag'
export const DEFAULT_BASIS = 'own-default'

// why(invariant): the lane carries one basis for a row a person or the reconciliation put on a project (own-tag); the stored row says whether that was a tag or the person's default for days with no repository. 'default-project' is the default, so the basis dimension reports it as the default.
export async function defaultProjectMoney(tx: SpendTx, q: SpendQuery): Promise<Map<string, number>> {
  const w = q.window
  const projectId = q.scope.projectIds?.[0]
  if (!projectId) throw new Error('defaultProjectMoney reads one project')
  const rows = await tx.execute<{ tool: string; usd: string }>(sql`
    SELECT uu.tool, COALESCE(SUM(uu.cost_usd), 0)::text AS usd
      FROM unaccounted_usage uu
     WHERE uu.project_id = ${projectId}::uuid AND uu.project_basis = 'default-project'
       AND (uu.day::timestamp AT TIME ZONE 'UTC') >= ${w.startIso}::timestamptz
       AND (uu.day::timestamp AT TIME ZONE 'UTC') < ${w.endIso}::timestamptz
     GROUP BY uu.tool`)
  return new Map([...rows].map((r) => [r.tool, num(r.usd)]))
}

// why(invariant): the stored row says how a person's money got onto a budget (a tag, the repository, the person's default for days with no repository); the lane keeps one basis for all of them. A lateral over the person-day the caller already groups by, so the lines read it in the statement they have and not in one of their own.
export function placementBasisLateral(projectId: string, who: { teammate: SQL; tool: SQL; day: SQL }): SQL {
  return sql`LEFT JOIN LATERAL (
            SELECT MIN(uu.project_basis) FILTER (WHERE uu.project_id = ${projectId}::uuid) AS raw_basis
              FROM unaccounted_usage uu
             WHERE uu.teammate_id = ${who.teammate} AND uu.tool = ${who.tool} AND uu.day = ${who.day}
          ) x ON true`
}

// why(invariant): only money that is already counted under a tag moves, and no more of it than there is, so the correction changes a row's basis and never the total.
export function moveDefaultPlaced<T extends ToolBasisLine>(rows: readonly T[], moved: ReadonlyMap<string, number>): ToolBasisLine[] {
  const out = new Map<string, ToolBasisLine>(rows.map((r) => [`${r.tool}|${r.basis}`, { ...r }]))
  for (const [tool, usd] of moved) {
    const tagged = out.get(`${tool}|${TAGGED_BASIS}`)
    const m = Math.min(usd, Math.max(tagged?.costUsd ?? 0, 0))
    if (!tagged || m <= 0) continue
    tagged.costUsd -= m
    const dflt = out.get(`${tool}|${DEFAULT_BASIS}`) ?? { tool, basis: DEFAULT_BASIS, costUsd: 0 }
    dflt.costUsd += m
    out.set(`${tool}|${DEFAULT_BASIS}`, dflt)
  }
  return [...out.values()].filter((r) => r.costUsd !== 0 || r.unpriced === true)
}

export async function spendByToolBasis(tx: SpendTx, q: SpendQuery): Promise<ToolBasisResult> {
  const src = resolveSource(q.scope, q.window)
  const [rows, moved, floor] = await Promise.all([
    tx.execute<M365AggregateRow & { tool: string; basis: string; cost_usd: string; unpriced: string }>(sql`
      SELECT u.tool, u.basis,
             COALESCE(SUM(u.cost_usd), 0)::text AS cost_usd,
             (COALESCE(SUM(u.unpriced_tokens), 0) + COALESCE(SUM(u.unpriced_records), 0))::text AS unpriced,
             ${m365Aggregates(sql`(u.ts_event AT TIME ZONE 'UTC')::date`)}
        FROM ${src.rows} u
       WHERE ${src.where}
       GROUP BY u.tool, u.basis`),
    defaultProjectMoney(tx, q),
    readFloor(tx, q.window, q.archivedThrough),
  ])
  const list = [...rows]
  const months = new Set<string>()
  for (const r of list) for (const m of m365DisclosureOf(r)?.unpricedMonths ?? []) months.add(m)
  const unpricedMonths = [...months].sort()
  return {
    rows: moveDefaultPlaced(
      list.map((r) => ({
        tool: r.tool, basis: r.basis, costUsd: num(r.cost_usd),
        ...(num(r.unpriced) > 0 || num(r.m365_unpriced_credits) > 0 ? { unpriced: true } : {}),
      })),
      moved,
    ),
    dollarsIncomplete: m365IncompleteNote(unpricedMonths),
    unpricedMonths,
    floor,
  }
}
