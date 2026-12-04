// why(rls): the condition's region is the flag's over_emission.region_id; RLS scopes the flag by that stamp, so the person's current region would show admins a flag they cannot open.
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { reportCondition, clearUnseen, startRun } from '../alerts'

type Db = PostgresJsDatabase<typeof schema>

export const ESCALATED_AT_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'

export function escalatedFlagKey(flagId: string, escalatedAt: string): string {
  return `over-emission:${flagId}:${escalatedAt}`
}

export interface EscalationNotifyResult {
  notified: number
  items: number
  cleared: number
}

export async function notifyEscalatedOverEmission(db: Db): Promise<EscalationNotifyResult> {
  const runStarted = await startRun(db)
  const flags = await db.execute<{
    id: string
    teammate_id: string
    teammate_name: string
    region_id: string | null
    day: string
    tool: string
    over_usd: string
    resolved_over_usd: string | null
    computed_at: string
    escalated_at: string
    by_system: boolean
  }>(sql`
    SELECT oe.id::text AS id,
           oe.teammate_id::text AS teammate_id,
           COALESCE(NULLIF(t.display_name, ''), t.email) AS teammate_name,
           oe.region_id::text AS region_id,
           oe.day::text AS day, oe.tool,
           oe.over_usd::text AS over_usd,
           oe.resolved_over_usd::text AS resolved_over_usd,
           to_char(oe.computed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS computed_at,
           to_char(oe.resolved_at AT TIME ZONE 'UTC', ${ESCALATED_AT_FORMAT}) AS escalated_at,
           oe.resolved_by IS NULL AS by_system
      FROM over_emission oe JOIN teammate t ON t.id = oe.teammate_id
     WHERE oe.state = 'escalated'
  `)
  let notified = 0
  for (const f of flags) {
    const r = await reportCondition(
      db,
      'over-emission-escalated',
      { key: escalatedFlagKey(f.id, f.escalated_at), teammateId: f.teammate_id, regionId: f.region_id },
      {
        line: f.by_system
          ? `An over-emission flag for ${f.teammate_name} was escalated automatically (${f.tool}, ${f.day})`
          : `${f.teammate_name} escalated an over-emission flag (${f.tool}, ${f.day})`,
        overEmissionId: f.id,
        teammateId: f.teammate_id,
        teammateName: f.teammate_name,
        day: f.day,
        tool: f.tool,
        resolvedOverUsd: f.resolved_over_usd === null ? null : Number(f.resolved_over_usd),
        currentOverUsd: Number(f.over_usd),
        computedAt: f.computed_at,
        escalatedBy: f.by_system ? 'system' : 'teammate',
        href: f.region_id
          ? `/reporting/teammate/${encodeURIComponent(f.teammate_id)}?${new URLSearchParams({
              src: `region:${f.region_id}`,
              from: f.day,
              to: f.day,
            }).toString()}`
          : undefined,
      },
    )
    if (r.opened) notified++
  }
  const cleared = await clearUnseen(db, 'over-emission-escalated', runStarted)
  return { notified, items: 0, cleared }
}
