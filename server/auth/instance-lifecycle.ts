import { createError } from 'h3'
import { eq } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { schema } from '../db'

export function deviceEnded(row: Pick<InstanceRow, 'tsActualEnd' | 'tsPurged'>): boolean {
  return row.tsActualEnd !== null || row.tsPurged !== null
}

export function instanceLifecycleSilent(row: InstanceRow): boolean {
  if (deviceEnded(row)) return true
  if (row.teammateId !== null && row.teammateIsActive === false) return true
  return Boolean(
    row.teammateEmitRevokedAt && row.tsStart && row.teammateEmitRevokedAt.getTime() > row.tsStart.getTime(),
  )
}

export interface InstanceRow {
  instanceId: string
  principalOid: string
  teammateId: string | null
  tsActualEnd: Date | null
  tsPurged: Date | null
  tsStart: Date | null
  teammateEmitRevokedAt: Date | null
  teammateIsActive: boolean | null
}

export async function loadInstance(
  db: PostgresJsDatabase<typeof schema>,
  sid: string,
  opts: { lock?: boolean } = {},
): Promise<InstanceRow | null> {
  const query = db
    .select({
      instanceId: schema.instanceAttestation.instanceId,
      principalOid: schema.instanceAttestation.principalOid,
      teammateId: schema.instanceAttestation.teammateId,
      tsActualEnd: schema.instanceAttestation.tsActualEnd,
      tsPurged: schema.instanceAttestation.tsPurged,
      tsStart: schema.instanceAttestation.tsStart,
      teammateEmitRevokedAt: schema.teammate.emitRevokedAt,
      teammateIsActive: schema.teammate.isActive,
    })
    .from(schema.instanceAttestation)
    .leftJoin(schema.teammate, eq(schema.teammate.id, schema.instanceAttestation.teammateId))
    .where(eq(schema.instanceAttestation.instanceId, sid))
    .limit(1)
  const [row] = await (opts.lock ? query.for('update', { of: schema.instanceAttestation }) : query)
  return row ?? null
}

export function assertInstanceLive(row: InstanceRow): void {
  if (deviceEnded(row)) {
    throw createError({ statusCode: 401, statusMessage: 'Session ended' })
  }
  // why(security): compare is_active === false, never !== true; a NULL from the LEFT JOIN means no owner row, not a deactivated owner.
  if (row.teammateId !== null && row.teammateIsActive === false) {
    throw createError({ statusCode: 401, statusMessage: 'Session revoked' })
  }
  if (row.teammateEmitRevokedAt && row.tsStart && row.teammateEmitRevokedAt.getTime() > row.tsStart.getTime()) {
    throw createError({ statusCode: 401, statusMessage: 'Session revoked' })
  }
}
