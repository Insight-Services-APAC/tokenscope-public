// why(rbac): only a manual admin move may re-home history; graph/API placement must never reach this module.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { createHash } from 'node:crypto'
import { advisoryXactLock } from '../db/advisory-lock'
import { requestRollupRebuild } from '../usage/rollup-rebuild'
import type * as schema from '../../drizzle/schema'

type Tx = PostgresJsDatabase<typeof schema>

export type RehomeRange = { from: string } | { from: 'all'; confirmUnbounded: true }

export interface RehomePeriodEffect {
  periodMonth: string
  rows: number
  usd: number
}

export type RehomeRefusal = 'archived'

export interface RehomeRefusedPeriod extends RehomePeriodEffect {
  reason: RehomeRefusal
}

export interface RehomePlan {
  projectId: string
  toCostOwningUnitId: string
  fromCostOwningUnits: { costOwningUnitId: string | null; rows: number; usd: number }[]
  affected: RehomePeriodEffect[]
  refused: RehomeRefusedPeriod[]
  totalRows: number
  totalUsd: number
  token: string
}

function planToken(p: Omit<RehomePlan, 'token'>): string {
  const shape = JSON.stringify([
    p.projectId,
    p.toCostOwningUnitId,
    p.affected.map((e) => [e.periodMonth, e.rows, e.usd.toFixed(4)]),
    p.fromCostOwningUnits.map((e) => [e.costOwningUnitId, e.rows]),
    p.refused.map((e) => [e.periodMonth, e.reason, e.rows]),
  ])
  return createHash('sha256').update(shape).digest('hex').slice(0, 32)
}

function freezeFloorSql() {
  const days = process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS
    ? Number(process.env.LEDGER_ROLLUP_FREEZE_FLOOR_DAYS)
    : null
  return days != null && Number.isFinite(days)
    ? sql`((now() AT TIME ZONE 'UTC')::date - ${days}::int)`
    : null
}

function scopePredicate(projectId: string, range: RehomeRange, toCouId: string) {
  const fromClause = range.from === 'all' ? sql`TRUE` : sql`ar.ts_event >= ${range.from}::date`
  return sql`
    ar.project_id = ${projectId}::uuid
    AND ${fromClause}
    AND ar.cost_owning_unit_id IS DISTINCT FROM ${toCouId}::uuid`
}

export async function planRehome(
  tx: Tx,
  opts: { projectId: string; toCostOwningUnitId: string; range: RehomeRange },
): Promise<RehomePlan> {
  const floor = freezeFloorSql()
  const archivedExpr = floor ? sql`(ar.ts_event AT TIME ZONE 'UTC')::date <= ${floor}` : sql`FALSE`

  const rows = [
    ...(await tx.execute<{
      period_month: string
      archived: boolean
      from_cou: string | null
      rows: string
      usd: string
    }>(sql`
      SELECT date_trunc('month', ar.ts_event AT TIME ZONE 'UTC')::date::text AS period_month,
             ${archivedExpr}                                                 AS archived,
             ar.cost_owning_unit_id::text                                    AS from_cou,
             COUNT(*)::text                                                  AS rows,
             COALESCE(SUM(ar.cost_usd), 0)::text                             AS usd
        FROM attribution_record ar
       WHERE ${scopePredicate(opts.projectId, opts.range, opts.toCostOwningUnitId)}
       GROUP BY 1, 2, 3
       ORDER BY 1`)),
  ]

  const byPeriod = new Map<string, RehomePeriodEffect>()
  const refusedByKey = new Map<string, RehomeRefusedPeriod>()
  const bySource = new Map<string, { costOwningUnitId: string | null; rows: number; usd: number }>()
  for (const r of rows) {
    const rowCount = Number(r.rows)
    const usd = Number(r.usd)
    const reason: RehomeRefusal | null = r.archived ? 'archived' : null
    if (reason) {
      const k = `${r.period_month}:${reason}`
      const prev = refusedByKey.get(k)
      refusedByKey.set(k, {
        periodMonth: r.period_month,
        reason,
        rows: (prev?.rows ?? 0) + rowCount,
        usd: (prev?.usd ?? 0) + usd,
      })
      continue
    }
    const prev = byPeriod.get(r.period_month)
    byPeriod.set(r.period_month, {
      periodMonth: r.period_month,
      rows: (prev?.rows ?? 0) + rowCount,
      usd: (prev?.usd ?? 0) + usd,
    })
    const sk = r.from_cou ?? '__null__'
    const ps = bySource.get(sk)
    bySource.set(sk, {
      costOwningUnitId: r.from_cou,
      rows: (ps?.rows ?? 0) + rowCount,
      usd: (ps?.usd ?? 0) + usd,
    })
  }
  const affected = [...byPeriod.values()].sort((a, b) => a.periodMonth.localeCompare(b.periodMonth))
  const refused = [...refusedByKey.values()].sort((a, b) => a.periodMonth.localeCompare(b.periodMonth))

  const base = {
    projectId: opts.projectId,
    toCostOwningUnitId: opts.toCostOwningUnitId,
    fromCostOwningUnits: [...bySource.values()].sort((a, b) => b.usd - a.usd),
    affected,
    refused,
    totalRows: affected.reduce((a, e) => a + e.rows, 0),
    totalUsd: affected.reduce((a, e) => a + e.usd, 0),
  }
  return { ...base, token: planToken(base) }
}

export class RehomePlanStale extends Error {
  constructor(readonly current: RehomePlan) {
    super('rehome: the data changed since the preview — re-check the plan before applying')
    this.name = 'RehomePlanStale'
  }
}

export interface RehomeResult extends RehomePlan {
  updated: number
  appliedUsd: number
  affectedDays: string[]
}

export async function applyRehome(
  tx: Tx,
  opts: { projectId: string; toCostOwningUnitId: string; range: RehomeRange; expectToken?: string },
): Promise<RehomeResult> {
  const scouted = await planRehome(tx, opts)
  for (const p of scouted.affected) await tx.execute(advisoryXactLock('reportingSnapshot', p.periodMonth))

  const plan = await planRehome(tx, opts)
  if (opts.expectToken !== undefined && opts.expectToken !== plan.token) throw new RehomePlanStale(plan)
  if (plan.affected.length === 0) return { ...plan, updated: 0, appliedUsd: 0, affectedDays: [] }

  const floor = freezeFloorSql()
  const notArchived = floor ? sql`AND (ar.ts_event AT TIME ZONE 'UTC')::date > ${floor}` : sql``

  const plannedMonths = sql.join(
    plan.affected.map((p) => sql`${p.periodMonth}::date`),
    sql`, `,
  )

  const [measured] = [
    ...(await tx.execute<{ rows: string; usd: string; days: string[]; people: string[] }>(sql`
      WITH moved AS (
        UPDATE attribution_record ar
           SET cost_owning_unit_id = ${opts.toCostOwningUnitId}::uuid,
               ts_recorded = now()
         WHERE ${scopePredicate(opts.projectId, opts.range, opts.toCostOwningUnitId)}
           AND date_trunc('month', ar.ts_event AT TIME ZONE 'UTC')::date IN (${plannedMonths})
           ${notArchived}
        RETURNING (ar.ts_event AT TIME ZONE 'UTC')::date AS day, ar.cost_usd, ar.teammate_id
      )
      SELECT COUNT(*)::text                                          AS rows,
             COALESCE(SUM(cost_usd), 0)::text                        AS usd,
             COALESCE(ARRAY_AGG(DISTINCT day::text ORDER BY day::text), '{}') AS days,
             COALESCE(ARRAY_AGG(DISTINCT teammate_id::text), '{}')   AS people
        FROM moved`)),
  ]

  // why(invariant): the move is stamped at the transaction's start and the route's statements may run for minutes, longer than the rollup gate's margin; the rebuild request commits with the move and keeps the gate closed until the worker has seen it.
  const movedDays = measured?.days ?? []
  if (movedDays.length > 0) {
    await requestRollupRebuild(tx, {
      dedupeKey: `rehome:${opts.projectId}`,
      people: measured?.people ?? [],
      firstDay: movedDays[0]!,
      lastDay: movedDays[movedDays.length - 1]!,
      tool: null,
      reason: 'rehome',
    })
  }

  return {
    ...plan,
    updated: Number(measured?.rows ?? 0),
    appliedUsd: Number(measured?.usd ?? 0),
    affectedDays: measured?.days ?? [],
  }
}
