import { createError, defineEventHandler, getRouterParam, getRequestHeaders, setResponseHeader, type H3Event } from 'h3'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getDb, schema } from '../../../../db'
import { withMachineRls } from '../../../../db/machine-rls'
import { requireOAuthBearer, presentedTokenInfo } from '../../../../auth/oauth-bearer'
import { mintAzureMonitorBearer } from '../../../../auth/obo'
import { deviceIdleWindowEnd } from '../../../../auth/oauth'
import { recordBearerAuthFailed, resolveBearerAuthFailed } from '../../../../db/instance-health'
import { assertInstanceLive, deviceEnded, instanceLifecycleSilent, loadInstance, type InstanceRow } from '../../../../auth/instance-lifecycle'
import { readClientVersionHeaders } from '../../../../utils/client-version'

const SidSchema = z.string().uuid()

export default defineEventHandler(async (event) => {
  // why(security): a demo visitor is not an org member, so is never handed a token of the app's own Azure identity.
  if (event.context.sharedDemo) {
    throw createError({ statusCode: 403, statusMessage: 'This is a shared demo: it gives out no ingest token.' })
  }
  const parsed = SidSchema.safeParse(getRouterParam(event, 'instanceId'))
  if (!parsed.success) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid instance id' })
  }
  const sid = parsed.data

  const db = getDb()

  let teammate
  try {
    // why(security): authenticate before any instance lookup so an unknown id is not told apart from a foreign one.
    teammate = await requireOAuthBearer(event, 'tokenscope.emit', db as never, sid)
  } catch (err: unknown) {
    if ((err as { statusCode?: number })?.statusCode === 401) {
      const row = await loadInstance(db, sid)
      const token = row ? await presentedTokenInfo(event, db as never) : null
      const isOwner = Boolean(row && token && token.teammateId === row.teammateId)
      const isEmit = Boolean(token?.scope.split(' ').includes('tokenscope.emit'))
      const boundHere = token?.instanceId === null || token?.instanceId === sid
      if (row && isOwner && isEmit && boundHere) {
        if (deviceEnded(row)) throw createError({ statusCode: 401, statusMessage: 'Session ended' })
        if (!instanceLifecycleSilent(row)) await recordBearerAuthFailed(db, sid)
      }
    }
    throw err
  }

  const row = await withMachineRls(teammate, async (tx) => {
  const row = await loadInstance(tx, sid, { lock: true })
  if (!row || !row.teammateId || row.teammateId !== teammate.teammateId) {
    throw createError({ statusCode: 404, statusMessage: 'Instance not found' })
  }

  await resolveBearerAuthFailed(tx, sid)

  assertInstanceLive(row)

  await tx
    .update(schema.instanceAttestation)
    .set({
      lastBearerAt: new Date(),
      tsExpectedEnd: sql`GREATEST(${schema.instanceAttestation.tsExpectedEnd}, ${deviceIdleWindowEnd()})`,
    })
    .where(eq(schema.instanceAttestation.instanceId, sid))

  const claim = readClientVersionHeaders(getRequestHeaders(event))
  if (claim.reported) {
    try {
      await tx.transaction(async (sp) => {
        await sp
          .update(schema.instanceAttestation)
          .set({
            ...(claim.pluginVersion !== null ? { clientPluginVersion: claim.pluginVersion } : {}),
            ...(claim.cliVersion !== null ? { clientCliVersion: claim.cliVersion } : {}),
            ...(claim.platform !== null ? { clientPlatform: claim.platform } : {}),
            ...(claim.surface !== null ? { clientSurface: claim.surface } : {}),
            clientVersionAt: new Date(),
          })
          .where(eq(schema.instanceAttestation.instanceId, sid))
      })
    } catch {
      /* version capture is a diagnostic hint */
    }
  }

    return row
  })

  return mintFor(event, row)
})

export const BEARER_EXPIRES_AT_HEADER = 'X-TokenScope-Bearer-Expires-At'

async function mintFor(event: H3Event, row: InstanceRow) {
  const obo = await mintAzureMonitorBearer({
    principalOid: row.principalOid,
    sessionId: row.instanceId,
  })
  setResponseHeader(event, BEARER_EXPIRES_AT_HEADER, String(Math.floor(Date.now() / 1000) + obo.expiresInSeconds))
  setResponseHeader(event, 'cache-control', 'no-store')
  return { Authorization: `Bearer ${obo.bearer}` }
}
