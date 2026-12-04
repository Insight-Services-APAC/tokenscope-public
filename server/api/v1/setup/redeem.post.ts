import { createError, defineEventHandler, getRequestHeaders, readValidatedBody, setResponseHeaders } from 'h3'
import { assertTrustedPublicOrigin } from '../../../utils/public-url'
import { z } from 'zod'
import { eq, sql } from 'drizzle-orm'
import { schema } from '../../../db'
import { readSetupModeHeader } from '../../../utils/client-version'
import { withDeferredMachineRls } from '../../../db/machine-rls'
import { issueEmitCredential } from '../../../auth/emit-credential'
import {
  consumeEmitHandoff,
  issueInstanceEmitCredentialTx,
  buildOtelBundle,
  requireEmitTool,
} from '../../../auth/emit-provision'
import { recordAuditEvent } from '../../../db/audit'

const Body = z.object({
  handoff_code: z.string().min(10).max(512),
  instance_id: z.string().uuid().optional(),
})

export default defineEventHandler(async (event) => {
  setResponseHeaders(event, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
  assertTrustedPublicOrigin(event)
  const { handoff_code, instance_id } = await readValidatedBody(event, (d) => Body.parse(d))

  // why(rls): consuming the handoff code discovers the teammate, so the RLS identity is adopted mid-transaction, before the mint and audit writes.
  const { claimed, att, emit, tool } = await withDeferredMachineRls(async (tx, adopt) => {
    const claimed = await consumeEmitHandoff(tx as never, handoff_code)
    if (!claimed) {
      throw createError({
        statusCode: 401,
        statusMessage: 'Invalid, expired, or already-used handoff code',
      })
    }
    // why(security): a supplied instance id must match the handoff's bound instance, so a code cannot be redirected onto another device.
    if (instance_id && instance_id !== claimed.instanceId) {
      throw createError({ statusCode: 401, statusMessage: 'Handoff is not bound to that instance' })
    }

    const attRows = await tx.execute<{
      project_code_hash: string | null
      tool: string | null
      region_id: string
      org_path: string
      role: string
    }>(sql`
      SELECT ia.project_code_hash,
             ia.tool,
             tm.region_id::text AS region_id,
             ou.path::text      AS org_path,
             tm.role            AS role
        FROM instance_attestation ia
        JOIN teammate tm ON tm.id = ia.teammate_id
        JOIN org_unit ou ON ou.id = tm.org_unit_id
       WHERE ia.instance_id = ${claimed.instanceId}::uuid
         AND ia.teammate_id = ${claimed.teammateId}::uuid
       LIMIT 1
    `)
    const att = [...attRows][0]
    if (!att) {
      throw createError({ statusCode: 401, statusMessage: 'Handoff references a missing instance' })
    }

    await adopt({
      teammateId: claimed.teammateId,
      regionId: att.region_id,
      orgPath: att.org_path,
      role: att.role,
    })
    const tool = requireEmitTool(att.tool)

    const emit = await issueInstanceEmitCredentialTx(
      tx as never,
      claimed.teammateId,
      claimed.instanceId,
      issueEmitCredential,
    )

    await recordAuditEvent(tx as never, {
      eventType: 'emit-provisioned',
      actorTeammateId: claimed.teammateId,
      actorSystem: 'setup-redeem',
      subjectKind: 'instance',
      subjectId: claimed.instanceId,
      payload: { oauth_emit_credential: true, tool: att.tool ?? 'claude-code' },
    })

    const setupMode = readSetupModeHeader(getRequestHeaders(event))
    try {
      await tx.transaction(async (sp) => {
        await sp
          .update(schema.instanceAttestation)
          .set({ setupMode })
          .where(eq(schema.instanceAttestation.instanceId, claimed.instanceId))
      })
    } catch {
      /* setup mode is a diagnostic hint */
    }

    return { claimed, att, emit, tool }
  })

  const { bearerEndpoint, oauthTokenEndpoint, bundle } = buildOtelBundle(
    event,
    claimed.instanceId,
    att.project_code_hash,
    tool,
  )

  const telemetry = tool === 'copilot-cli' ? { copilot: bundle } : { claude: bundle }
  return {
    instance_id: claimed.instanceId,
    session_id: claimed.instanceId,
    bearer_endpoint: bearerEndpoint,
    oauth_refresh_token: emit.refreshToken,
    oauth_token_endpoint: oauthTokenEndpoint,
    oauth_client_id: emit.clientId,
    project_code: null,
    unassigned: att.project_code_hash === null,
    tool,
    telemetry,
  }
})
