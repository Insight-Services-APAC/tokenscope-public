import { createError, defineEventHandler, getHeader, readValidatedBody, setResponseHeaders } from 'h3'
import { assertTrustedPublicOrigin } from '../../../utils/public-url'
import { z } from 'zod'
import { getDb } from '../../../db'
import { issueEmitCredential } from '../../../auth/emit-credential'
import { issueInstanceEmitCredentialTx, buildOtelBundle } from '../../../auth/emit-provision'
import {
  verifyEnrollmentSecret,
  locateOrCreateProvisionalInstance,
} from '../../../auth/enroll-provision'
import { recordAuditEvent } from '../../../db/audit'
import { clientAddress } from '../../../utils/client-address'

const Body = z.object({
  enrollment_secret: z.string().min(1).max(512),
  claimed_email: z.string().email().max(320),
  device_binding: z.string().min(1).max(512),
  tool: z.enum(['claude-code', 'copilot-cli']).default('claude-code'),
})

export default defineEventHandler(async (event) => {
  setResponseHeaders(event, { 'Cache-Control': 'no-store', Pragma: 'no-cache' })
  assertTrustedPublicOrigin(event)
  const { enrollment_secret, claimed_email, device_binding, tool } = await readValidatedBody(
    event,
    (d) => Body.parse(d),
  )
  const db = getDb()

  // why(security): a bad secret is the only distinguishable outcome (401); nothing else reveals whether an email exists.
  if (!(await verifyEnrollmentSecret(db, enrollment_secret))) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid enrollment secret' })
  }

  const claimedEmail = claimed_email.trim().toLowerCase()
  let ip: string | null = null
  try {
    ip = clientAddress(event) ?? null
  } catch {
    ip = null
  }
  const ua = getHeader(event, 'user-agent') ?? null

  // why(security): no RLS context is adopted here; the identity is an unverified claimed email, so adopting it would let the caller choose its own RLS identity.
  const result = await db.transaction(async (tx) => {
    const located = await locateOrCreateProvisionalInstance(
      tx as never,
      claimedEmail,
      device_binding,
      tool,
    )
    if ('capExceeded' in located) {
      throw createError({ statusCode: 429, statusMessage: 'Enrollment capacity reached' })
    }

    const emit = await issueInstanceEmitCredentialTx(
      tx as never,
      located.teammateId,
      located.instanceId,
      issueEmitCredential,
    )

    await recordAuditEvent(tx as never, {
      eventType: 'instance-enrolled-provisional',
      actorTeammateId: located.teammateId,
      actorSystem: 'setup-enroll',
      subjectKind: 'instance',
      subjectId: located.instanceId,
      payload: { identity_state: 'provisional', tool },
      ipAddress: ip,
      userAgent: ua,
    })

    return { instanceId: located.instanceId, emit }
  })

  const { bearerEndpoint, oauthTokenEndpoint, bundle } = buildOtelBundle(
    event,
    result.instanceId,
    null,
    tool,
  )

  const telemetry = tool === 'copilot-cli' ? { copilot: bundle } : { claude: bundle }
  return {
    instance_id: result.instanceId,
    session_id: result.instanceId,
    bearer_endpoint: bearerEndpoint,
    oauth_refresh_token: result.emit.refreshToken,
    oauth_token_endpoint: oauthTokenEndpoint,
    oauth_client_id: result.emit.clientId,
    project_code: null,
    unassigned: true,
    tool,
    telemetry,
  }
})
