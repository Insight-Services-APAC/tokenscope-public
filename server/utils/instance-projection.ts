import { sql, type SQL } from 'drizzle-orm'
import { openBearerFailureExists } from '../db/instance-health'
import { INSTANCE_STATES, type InstanceState } from '../../shared/schemas/device-name'

export const SILENT_AFTER_HOURS = 24

export const NOT_IN_USE_AFTER_DAYS = 30

export { INSTANCE_STATES, type InstanceState }

// why(perf): last_emission looks in the not-in-use window first and reads the whole history only when that finds nothing
export function instanceMetricColumns(
  w: { monthStartIso: string; notInUseCutoffMs: number },
  opts: { spend?: boolean } = {},
): SQL {
  const recentIso = new Date(w.notInUseCutoffMs).toISOString()
  const spend = opts.spend === false
    ? sql`NULL::text`
    : sql`COALESCE((SELECT SUM(ar.cost_usd)
       FROM attribution_record ar
      WHERE ar.instance_id = ia.instance_id
        AND ar.ts_event >= ${w.monthStartIso}::timestamptz), 0)::text`
  return sql`
    COALESCE(
      (SELECT MAX(ar.ts_event)
         FROM attribution_record ar
        WHERE ar.instance_id = ia.instance_id
          AND ar.ts_event >= ${recentIso}::timestamptz),
      (SELECT MAX(ar.ts_event)
         FROM attribution_record ar
        WHERE ar.instance_id = ia.instance_id)
    )::text                                                     AS last_emission,
    ${spend}                                                    AS spend_usd_mtd,
    ${openBearerFailureExists(sql`ia.instance_id`)}             AS cannot_send
  `
}

export function instanceStatePredicate(
  state: InstanceState,
  w: { silentCutoffMs: number; notInUseCutoffMs: number },
): SQL {
  const silentIso = new Date(w.silentCutoffMs).toISOString()
  const notInUseIso = new Date(w.notInUseCutoffMs).toISOString()
  const live = sql`ia.ts_actual_end IS NULL`
  const failing = openBearerFailureExists(sql`ia.instance_id`)
  const usedSince = (iso: string) => sql`EXISTS (
    SELECT 1 FROM attribution_record ar
     WHERE ar.instance_id = ia.instance_id
       AND ar.ts_event >= ${iso}::timestamptz)`
  const everUsed = sql`EXISTS (SELECT 1 FROM attribution_record ar WHERE ar.instance_id = ia.instance_id)`
  const healthy = sql`${live} AND NOT ${failing}`
  const notInUse = sql`(NOT ${usedSince(notInUseIso)} AND (${everUsed} OR ia.ts_start < ${notInUseIso}::timestamptz))`
  switch (state) {
    case 'revoked':
      return sql`(ia.ts_actual_end IS NOT NULL)`
    case 'cannot-send':
      return sql`(${live} AND ${failing})`
    case 'sending':
      return sql`(${healthy} AND ${usedSince(silentIso)})`
    case 'not-in-use':
      return sql`(${healthy} AND ${notInUse})`
    case 'idle':
      return sql`(${healthy} AND NOT ${usedSince(silentIso)} AND NOT ${notInUse})`
  }
}

export interface InstanceMetricRow {
  instance_id: string
  tool: string
  display_name: string | null
  raw_project_code: string | null
  ts_start: string
  ts_actual_end: string | null
  last_emission: string | null
  spend_usd_mtd: string | null
  cannot_send: boolean
}

export interface ProjectedInstance {
  instance_id: string
  tool: string
  display_name: string | null
  project: string | null
  ts_start: string
  ts_actual_end: string | null
  last_emission: string | null
  spend_usd_mtd: string | null
  revoked: boolean
  state: InstanceState
}

export function projectInstanceRow(
  r: InstanceMetricRow,
  w: { silentCutoffMs: number; notInUseCutoffMs: number },
): ProjectedInstance {
  const revoked = r.ts_actual_end !== null
  return {
    instance_id: r.instance_id,
    tool: r.tool,
    display_name: r.display_name,
    project: r.raw_project_code,
    ts_start: r.ts_start,
    ts_actual_end: r.ts_actual_end,
    last_emission: r.last_emission,
    spend_usd_mtd: r.spend_usd_mtd === null ? null : Number(r.spend_usd_mtd).toFixed(2),
    revoked,
    state: instanceState(r, w),
  }
}

function instanceState(
  r: Pick<InstanceMetricRow, 'ts_actual_end' | 'ts_start' | 'last_emission' | 'cannot_send'>,
  w: { silentCutoffMs: number; notInUseCutoffMs: number },
): InstanceState {
  if (r.ts_actual_end !== null) return 'revoked'
  if (r.cannot_send) return 'cannot-send'
  const lastMs = r.last_emission ? new Date(r.last_emission).getTime() : null
  if (lastMs !== null && lastMs >= w.silentCutoffMs) return 'sending'
  if (lastMs !== null) return lastMs >= w.notInUseCutoffMs ? 'idle' : 'not-in-use'
  return new Date(r.ts_start).getTime() < w.notInUseCutoffMs ? 'not-in-use' : 'idle'
}

export function instanceProjectionWindow(now: Date): {
  monthStartIso: string
  silentCutoffMs: number
  notInUseCutoffMs: number
} {
  const monthStartIso = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  ).toISOString()
  const silentCutoffMs = now.getTime() - SILENT_AFTER_HOURS * 60 * 60_000
  const notInUseCutoffMs = now.getTime() - NOT_IN_USE_AFTER_DAYS * 24 * 60 * 60_000
  return { monthStartIso, silentCutoffMs, notInUseCutoffMs }
}
