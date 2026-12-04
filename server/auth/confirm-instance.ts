import { createError } from 'h3'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { recordAuditEvent } from '../db/audit'
import { advisoryGlobalCapLock, advisoryXactLock } from '../db/advisory-lock'
import { maxLiveInstancesGlobal, maxLiveInstancesPerTeammate } from './emit-provision'
import { queueUnaccountedRecompute, recomputeQueuedSpan } from '../usage/unaccounted-recompute'
import { markDeviceConfirmed } from './first-use'

type Db = PostgresJsDatabase<Record<string, unknown>>

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export interface ConfirmInstanceInput {
  realTeammateId: string
  realTeammateEmail: string
  instanceId: string
  ipAddress?: string | null
  userAgent?: string | null
}

export interface ConfirmInstanceResult {
  instanceId: string
  identityState: 'confirmed'
  alreadyConfirmed: boolean
  retiredShadowTeammateId: string | null
}

interface AttRow extends Record<string, unknown> {
  identity_state: string
  claimed_email: string | null
  teammate_id: string
}
interface RealRow extends Record<string, unknown> {
  entra_oid: string
  email: string
  region_id: string
  org_unit_id: string
}

export async function confirmProvisionalInstance(
  db: Db,
  input: ConfirmInstanceInput,
): Promise<ConfirmInstanceResult> {
  const realEmail = normalizeEmail(input.realTeammateEmail)

  let queued = false
  const result = await db.transaction(async (tx) => {
    const realRows = await tx.execute<RealRow>(sql`
      SELECT entra_oid,
             email,
             region_id::text  AS region_id,
             org_unit_id::text AS org_unit_id
        FROM teammate
       WHERE id = ${input.realTeammateId}::uuid
         AND NOT provisional
       LIMIT 1
         FOR NO KEY UPDATE
    `)
    await tx.execute(advisoryXactLock('principal', input.realTeammateId))
    await tx.execute(advisoryGlobalCapLock('confirmed'))

    const attRows = await tx.execute<AttRow>(sql`
      SELECT identity_state,
             claimed_email,
             teammate_id::text AS teammate_id
        FROM instance_attestation
       WHERE instance_id = ${input.instanceId}::uuid
       FOR UPDATE
    `)
    const att = [...attRows][0]
    if (!att) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    if (att.identity_state === 'confirmed') {
      if (att.teammate_id === input.realTeammateId) {
        return {
          instanceId: input.instanceId,
          identityState: 'confirmed' as const,
          alreadyConfirmed: true,
          retiredShadowTeammateId: null,
        }
      }
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    // why(security): only the genuine owner of the claimed email may confirm a provisional instance; this stops an enrolled spoof being laundered onto a real person.
    if (!att.claimed_email || normalizeEmail(att.claimed_email) !== realEmail) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/forbidden',
          title: 'Forbidden',
          status: 403,
          detail: 'This device claimed a different email; only the claimed owner can confirm it.',
        },
      })
    }

    const real = [...realRows][0]
    if (!real) {
      throw createError({ statusCode: 404, statusMessage: 'Confirming teammate not found' })
    }

    const teammateLive = await tx.execute<{ count: string }>(sql`
      SELECT COUNT(*)::text AS count FROM instance_attestation
       WHERE teammate_id = ${input.realTeammateId}::uuid
         AND ts_actual_end IS NULL AND ts_purged IS NULL
    `)
    if (Number([...teammateLive][0]?.count ?? 0) >= maxLiveInstancesPerTeammate()) {
      throw createError({
        statusCode: 429,
        statusMessage: 'Device capacity reached',
        data: {
          type: 'https://tokenscope.example.com/errors/capacity-reached',
          title: 'Device capacity reached',
          status: 429,
          detail:
            'You already have the maximum number of live devices. Revoke one, then confirm this device.',
        },
      })
    }
    const confirmedLive = await tx.execute<{ count: string }>(sql`
      SELECT COUNT(*)::text AS count FROM instance_attestation
       WHERE identity_state = 'confirmed'
         AND ts_actual_end IS NULL AND ts_purged IS NULL
    `)
    if (Number([...confirmedLive][0]?.count ?? 0) >= maxLiveInstancesGlobal()) {
      throw createError({
        statusCode: 429,
        statusMessage: 'Enrollment capacity reached',
        data: {
          type: 'https://tokenscope.example.com/errors/capacity-reached',
          title: 'Enrollment capacity reached',
          status: 429,
          detail: 'This deployment is at its device limit. Contact your TokenScope administrator.',
        },
      })
    }

    const priorShadowTeammateId = att.teammate_id
    const priorClaimedEmail = att.claimed_email

    await tx.execute(sql`
      UPDATE instance_attestation
         SET teammate_id    = ${input.realTeammateId}::uuid,
             identity_state = 'confirmed',
             claimed_email  = NULL,
             principal_oid  = ${real.entra_oid},
             principal_email = ${real.email},
             region_id      = ${real.region_id}::uuid,
             org_unit_id    = ${real.org_unit_id}::uuid
       WHERE instance_id = ${input.instanceId}::uuid
    `)
    await markDeviceConfirmed(tx as never, input.realTeammateId)

    await tx.execute(sql`
      UPDATE oauth_token
         SET teammate_id = ${input.realTeammateId}::uuid
       WHERE instance_id = ${input.instanceId}::uuid
         AND revoked_at IS NULL
         AND scope = 'tokenscope.emit'
    `)

    const moved = await tx.execute<{ first_day: string | null; last_day: string | null }>(sql`
      WITH moved AS (
        UPDATE attribution_record
           SET teammate_id         = ${input.realTeammateId}::uuid,
               identity_state      = 'confirmed',
               region_id           = ${real.region_id}::uuid,
               cost_owning_unit_id = CASE
                 WHEN cost_owning_unit_id IS NOT DISTINCT FROM org_unit_id
                   THEN ${real.org_unit_id}::uuid
                 ELSE cost_owning_unit_id
               END,
               org_unit_id         = ${real.org_unit_id}::uuid,
               ts_recorded         = now()
         WHERE instance_id = ${input.instanceId}::uuid
           AND teammate_id = ${priorShadowTeammateId}::uuid
        RETURNING ts_event
      )
      SELECT to_char(MIN((ts_event AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS first_day,
             to_char(MAX((ts_event AT TIME ZONE 'UTC')::date), 'YYYY-MM-DD') AS last_day
        FROM moved
    `)

    const span = [...moved][0]
    if (span?.first_day && span.last_day) {
      await queueUnaccountedRecompute(tx, input.realTeammateId, span.first_day, span.last_day)
      queued = true
    }

    await recordAuditEvent(tx as never, {
      eventType: 'instance-confirmed',
      actorTeammateId: input.realTeammateId,
      actorSystem: 'me',
      subjectKind: 'instance',
      subjectId: input.instanceId,
      payload: {
        prior_provisional_teammate_id: priorShadowTeammateId,
        claimed_email: priorClaimedEmail,
        confirmed_email: real.email,
      },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    })

    let retiredShadowTeammateId: string | null = null
    const remainingRows = await tx.execute<{ n: string }>(sql`
      SELECT COUNT(*)::text AS n
        FROM instance_attestation
       WHERE teammate_id = ${priorShadowTeammateId}::uuid
    `)
    const remaining = Number([...remainingRows][0]?.n ?? 0)
    if (remaining === 0) {
      const retired = await tx.execute<{ id: string }>(sql`
        UPDATE teammate
           SET revoked_at = now(),
               emit_revoked_at = now(),
               ended_at   = now(),
               is_active  = false
         WHERE id = ${priorShadowTeammateId}::uuid
           AND provisional = true
        RETURNING id::text AS id
      `)
      retiredShadowTeammateId = [...retired][0]?.id ?? null
    }

    // why(invariant): LAST in the transaction. The moved rows carry ts_recorded = now(), this transaction's start, and the first-use work above can run past the rollup gate's one-minute margin; a rollup run in between could not see them yet would stamp its slice later than that start. Restamping to the clock here, as provider-transform does, leaves only this statement and the commit in the gap. The clock is read per row, not once as a scalar subquery would be, so a row lock this statement waits on is waited out before its row is stamped. The day bound keeps it to the partitions the move touched.
    if (span?.first_day && span.last_day) {
      await tx.execute(sql`
        UPDATE attribution_record SET ts_recorded = clock_timestamp()
         WHERE instance_id = ${input.instanceId}::uuid
           AND teammate_id = ${input.realTeammateId}::uuid
           AND ts_recorded = now()
           AND ts_event >= ${span.first_day}::timestamp AT TIME ZONE 'UTC'
           AND ts_event < (${span.last_day}::date + 1)::timestamp AT TIME ZONE 'UTC'`)
    }

    return {
      instanceId: input.instanceId,
      identityState: 'confirmed' as const,
      alreadyConfirmed: false,
      retiredShadowTeammateId,
    }
  })

  if (queued) await recomputeQueuedSpan(db as never, input.realTeammateId)
  return result
}
