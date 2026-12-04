import { createError, defineEventHandler, getRouterParam } from 'h3'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer } from '../../../../auth/oauth-bearer'
import { SILENT_AFTER_HOURS } from '../../../../utils/instance-projection'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
  const teammate = await requireOAuthBearer(event, 'tokenscope.emit', getDb() as never, sid)

  const { row, lastEmission } = await withMachineRls(teammate, async (tx) => {
    const [row] = await tx
      .select({
        instanceId: schema.instanceAttestation.instanceId,
        teammateId: schema.instanceAttestation.teammateId,
        tsStart: schema.instanceAttestation.tsStart,
        tsActualEnd: schema.instanceAttestation.tsActualEnd,
        lastBearerAt: schema.instanceAttestation.lastBearerAt,
      })
      .from(schema.instanceAttestation)
      .where(eq(schema.instanceAttestation.instanceId, sid))
      .limit(1)

    if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
      throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
    }

    const aggRows = await tx.execute<{ last_emission: string | null }>(sql`
      SELECT MAX(ar.ts_event)::text AS last_emission
        FROM attribution_record ar
       WHERE ar.instance_id = ${sid}::uuid
    `)
    return { row, lastEmission: [...aggRows][0]?.last_emission ?? null }
  })

  const lastMs = lastEmission ? Date.parse(lastEmission) : null
  const revoked = row.tsActualEnd != null
  const silentCutoffMs = Date.now() - SILENT_AFTER_HOURS * 60 * 60_000
  const silent = !revoked && (lastMs === null || lastMs < silentCutoffMs)

  return {
    instance_id: sid,
    last_emission: lastEmission,
    last_bearer_at: row.lastBearerAt ? row.lastBearerAt.toISOString() : null,
    ts_start: row.tsStart.toISOString(),
    silent,
    revoked,
  }
})
