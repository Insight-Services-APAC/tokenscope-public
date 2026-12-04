import { defineEventHandler, getHeader, getRouterParam } from 'h3'
import { requireRole } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { readValidated } from '../../../../../utils/validated-body'
import { withRequestRls } from '../../../../../db/request-rls'
import { recordAuditEvent } from '../../../../../db/audit'
import { requestClock } from '../../../../../utils/request-clock'
import { clientAddress } from '../../../../../utils/client-address'
import { requireAgentCostOn } from '../../../../../agent-cost/gate'
import { agentNotFound, applyAgentUnlink, loadAdminAgent, lockAgent, problem } from '../../../../../agent-cost/admin-links'
import { AgentIdParam, AgentUnlinkBody } from '../../../../../../shared/schemas/agent-cost'

export default defineEventHandler(async (event) => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = AgentIdParam.safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw agentNotFound()
  const body = await readValidated(event, AgentUnlinkBody)
  const today = requestClock(event).today
  const fromDay = body.fromDay ?? today
  if (fromDay > today) problem(422, 'Day is in the future', 'Choose today or an earlier day.')
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await lockAgent(tx, id.data)
    const agent = await loadAdminAgent(event, tx, id.data)
    const { before } = await applyAgentUnlink(event, tx, agent.id, fromDay, today)
    await recordAuditEvent(tx, {
      eventType: 'agent-unlinked',
      actorTeammateId: caller.teammateId,
      subjectKind: 'agent',
      subjectId: agent.id,
      payload: { name: agent.name, kind: agent.kind, foundryResource: agent.foundryResource, before, after: null, fromDay },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id: agent.id, fromDay }
  })
})
