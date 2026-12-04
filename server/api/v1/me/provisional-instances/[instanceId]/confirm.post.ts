import { defineEventHandler, getHeader } from 'h3'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { requireAuth } from '../../../../../auth/rbac'
import { confirmProvisionalInstance } from '../../../../../auth/confirm-instance'
import { getDb } from '../../../../../db'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { clientAddress } from '../../../../../utils/client-address'

// why(rls): no RLS lane: the merge re-points the shadow teammate's rows, which the confirming user's region policy would hide.
export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const instanceId = requireUuidParam(event, 'instanceId', 'instance id')

  let ip: string | null = null
  try {
    ip = clientAddress(event) ?? null
  } catch {
    // Best-effort — `ip` stays null from the initializer.
  }
  const ua = getHeader(event, 'user-agent') ?? null

  const result = await confirmProvisionalInstance(getDb(), {
    realTeammateId: session.teammateId,
    realTeammateEmail: session.email,
    instanceId,
    ipAddress: ip,
    userAgent: ua,
  })

  return {
    id: result.instanceId,
    confirmed: true,
    already_confirmed: result.alreadyConfirmed,
  }
})
