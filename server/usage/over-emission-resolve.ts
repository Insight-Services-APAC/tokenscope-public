import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type FlagAction = 'quarantine' | 'accept' | 'escalate'
export type FlagState = 'quarantined' | 'accepted' | 'escalated'

export interface LockedFlag {
  id: string
  teammateId: string
  day: string
  tool: string
  overUsd: string
}

export async function resolveFlag(
  tx: Tx,
  flag: LockedFlag,
  decision: { action: FlagAction; conversationId?: string; actorId: string; by: 'developer' | 'admin' },
): Promise<FlagState> {
  const watermark = flag.overUsd
  if (decision.by === 'admin' && decision.action === 'escalate') {
    throw createError({ statusCode: 400, statusMessage: 'An admin decides an escalated flag; it cannot be escalated again.' })
  }

  if (decision.action === 'quarantine') {
    const conversationId = decision.conversationId
    if (!conversationId) throw createError({ statusCode: 400, statusMessage: 'Name the session that is wrong.' })
    // why(security): a quarantine drops the whole conversation, so every record of it must sit in the flag's (UTC day, tool) cell, else it is refused
    const convRows = await tx.execute<{
      instance_id: string; region_id: string; org_unit_id: string
      ts_start: string; ts_end: string; cost_usd: string; tokens: string
      outside_cell: string
    }>(sql`
      SELECT MAX(ar.instance_id::text) AS instance_id, MAX(ar.region_id::text) AS region_id,
             MAX(ar.org_unit_id::text) AS org_unit_id,
             MIN(ar.ts_event)::text AS ts_start, MAX(ar.ts_event)::text AS ts_end,
             SUM(ar.cost_usd)::text AS cost_usd, SUM(ar.tokens)::text AS tokens,
             COUNT(*) FILTER (
               WHERE (ar.ts_event AT TIME ZONE 'UTC')::date <> ${flag.day}::date
                  OR ar.tool <> ${flag.tool}
             )::text AS outside_cell
      FROM attribution_record ar
      WHERE ar.teammate_id = ${flag.teammateId}::uuid
        AND COALESCE(ar.claude_session_id, ar.instance_id::text) = ${conversationId}
    `)
    const conv = [...convRows][0]
    if (!conv || !conv.instance_id) {
      throw createError({
        statusCode: 404,
        statusMessage: decision.by === 'admin' ? "That session is not in this person's usage" : 'That conversation is not in your usage',
      })
    }
    if (Number(conv.outside_cell) > 0) {
      throw createError({
        statusCode: 422,
        statusMessage:
          decision.by === 'admin'
            ? `That session has usage outside this flag (${flag.day}, ${flag.tool}); excluding it would remove more than the flag covers.`
            : `That conversation has usage outside this flag (${flag.day}, ${flag.tool}); quarantine would remove more than the flag covers. Escalate instead.`,
      })
    }
    await tx.execute(sql`
      INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      SELECT ${conversationId}, ${conv.instance_id}::uuid, ${flag.teammateId}::uuid,
             ${conv.region_id}::uuid, ${conv.org_unit_id}::uuid,
             ${conv.ts_start}::timestamptz, ${conv.ts_end}::timestamptz,
             COALESCE(ia.ts_start, ${conv.ts_start}::timestamptz),
             ${conv.cost_usd}::numeric, ${conv.tokens}::bigint, 'api-uncorroborated'
      FROM instance_attestation ia WHERE ia.instance_id = ${conv.instance_id}::uuid
      ON CONFLICT (conversation_id, instance_id) DO UPDATE SET
        reason = 'api-uncorroborated', resolved_at = NULL, updated_at = now(),
        session_ts_start = EXCLUDED.session_ts_start, session_ts_end = EXCLUDED.session_ts_end,
        instance_ts_start = EXCLUDED.instance_ts_start,
        cost_usd = EXCLUDED.cost_usd, tokens = EXCLUDED.tokens
    `)
    await tx.execute(sql`
      INSERT INTO usage_rollup_refresh (teammate_id, requested_at)
      VALUES (${flag.teammateId}::uuid, statement_timestamp())
      ON CONFLICT (teammate_id) DO UPDATE SET requested_at = GREATEST(usage_rollup_refresh.requested_at + interval '1 microsecond', statement_timestamp())
    `)
  }

  const state: FlagState = decision.action === 'quarantine' ? 'quarantined' : decision.action === 'accept' ? 'accepted' : 'escalated'
  if (decision.by === 'admin') {
    await tx.execute(sql`
      UPDATE over_emission SET state = ${state},
        quarantined_conversation_id = ${decision.action === 'quarantine' ? sql`${decision.conversationId!}` : sql`quarantined_conversation_id`},
        resolved_over_usd = ${watermark}::numeric,
        admin_decided_by = ${decision.actorId}::uuid, admin_decided_at = now()
      WHERE id = ${flag.id}::uuid
    `)
  } else {
    await tx.execute(sql`
      UPDATE over_emission SET state = ${state},
        quarantined_conversation_id = ${decision.action === 'quarantine' ? sql`${decision.conversationId!}` : sql`quarantined_conversation_id`},
        resolved_at = now(), resolved_by = ${decision.actorId}::uuid, resolved_over_usd = ${watermark}::numeric,
        admin_decided_by = NULL, admin_decided_at = NULL
      WHERE id = ${flag.id}::uuid
    `)
  }
  return state
}
