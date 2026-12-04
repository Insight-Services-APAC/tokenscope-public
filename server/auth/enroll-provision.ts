// why(security): enroll never looks up or touches a real teammate by claimed email, which would be an existence oracle.
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { hashSessionToken, constantTimeEqualHex } from './hmac'
import { checkEnvKeyStrength } from './key-strength'
import { advisoryGlobalCapLock, advisoryXactLock } from '../db/advisory-lock'
import { deviceIdleWindowEnd } from './oauth'
import type { EmitTool } from './emit-provision'
import { resolveDefaultRegionId, unplacedOrgUnitIdForRegion } from './placement-home'

type Db = PostgresJsDatabase<Record<string, unknown>>

export const DEFAULT_MAX_PROVISIONAL_INSTANCES = 100_000
export const DEFAULT_MAX_PROVISIONAL_INSTANCES_PER_EMAIL = 50

export function maxProvisionalInstances(): number {
  const raw = Number(process.env.MAX_PROVISIONAL_INSTANCES)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_PROVISIONAL_INSTANCES
}
export function maxProvisionalInstancesPerEmail(): number {
  const raw = Number(process.env.MAX_PROVISIONAL_INSTANCES_PER_EMAIL)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_PROVISIONAL_INSTANCES_PER_EMAIL
}

let weakBootstrapWarned = false

export async function verifyEnrollmentSecret(db: Db, rawSecret: string): Promise<boolean> {
  const hash = hashSessionToken(rawSecret)

  const bootstrap = process.env.NUXT_ENROLLMENT_SECRET
  if (bootstrap) {
    const strength = checkEnvKeyStrength('NUXT_ENROLLMENT_SECRET')
    if (!strength.ok) {
      if (!weakBootstrapWarned) {
        weakBootstrapWarned = true
        console.warn(`[enroll] bootstrap secret ignored: ${strength.message}`)
      }
    } else if (constantTimeEqualHex(hash, hashSessionToken(bootstrap))) {
      return true
    }
  }

  const rows = await db.execute<{ ok: number }>(sql`
    SELECT 1 AS ok
      FROM enrollment_secret
     WHERE secret_hash = ${hash}
       AND revoked_at IS NULL
       AND (not_before IS NULL OR not_before <= now())
       AND (not_after  IS NULL OR not_after  > now())
     LIMIT 1
  `)
  return [...rows].length > 0
}

export interface EnrolledInstance {
  instanceId: string
  teammateId: string
}

export interface CapExceeded {
  capExceeded: true
}

async function defaultPlacement(db: Db): Promise<{ regionId: string; orgUnitId: string }> {
  const regionId = await resolveDefaultRegionId(db)
  if (!regionId) {
    throw new Error(
      'enroll: no region rows — seed the DB (npm run db:seed) before emit-on-install enroll',
    )
  }
  const orgUnitId = await unplacedOrgUnitIdForRegion(db, regionId)
  return { regionId, orgUnitId }
}

// why(security): every call mints a new instance; an unauthenticated caller never gets an existing id or credential returned, revoked or rotated.
export async function locateOrCreateProvisionalInstance(
  db: Db,
  claimedEmail: string,
  deviceBinding: string,
  tool: EmitTool = 'claude-code',
): Promise<EnrolledInstance | CapExceeded> {
  const deviceHash = hashSessionToken(deviceBinding)

  await db.execute(advisoryXactLock('principal', claimedEmail.toLowerCase()))
  await db.execute(advisoryGlobalCapLock('provisional'))

  const globalRows = await db.execute<{ count: string }>(sql`
    SELECT COUNT(*)::text AS count FROM instance_attestation
     WHERE identity_state = 'provisional' AND ts_actual_end IS NULL AND ts_purged IS NULL
  `)
  if (Number([...globalRows][0]?.count ?? 0) >= maxProvisionalInstances()) {
    return { capExceeded: true }
  }
  const emailRows = await db.execute<{ count: string }>(sql`
    SELECT COUNT(*)::text AS count FROM instance_attestation
     WHERE identity_state = 'provisional' AND claimed_email = ${claimedEmail}
       AND ts_actual_end IS NULL AND ts_purged IS NULL
  `)
  if (Number([...emailRows][0]?.count ?? 0) >= maxProvisionalInstancesPerEmail()) {
    return { capExceeded: true }
  }

  const { regionId, orgUnitId } = await defaultPlacement(db)

  const provisionalOid = `provisional:${randomUUID()}`
  const teammateRows = await db.execute<{ id: string }>(sql`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, provisional, signed_in_at)
    VALUES (${provisionalOid}, ${claimedEmail}, ${claimedEmail}, 'developer',
            ${regionId}::uuid, ${orgUnitId}::uuid, true, NULL)
    RETURNING id::text AS id
  `)
  const teammateId = [...teammateRows][0]!.id

  const instanceId = randomUUID()
  await db.execute(sql`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, tool,
       ts_expected_end, region_id, org_unit_id, attestation_state,
       identity_state, claimed_email, notes)
    VALUES (${instanceId}::uuid, ${provisionalOid}, NULL, ${teammateId}::uuid, ${tool},
            ${deviceIdleWindowEnd()}, ${regionId}::uuid, ${orgUnitId}::uuid,
            'unassigned', 'provisional', ${claimedEmail},
            ${JSON.stringify({ device_binding_hash: deviceHash })}::jsonb)
  `)
  return { instanceId, teammateId }
}
