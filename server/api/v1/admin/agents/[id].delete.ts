import { defineEventHandler, getHeader, getRouterParam } from 'h3'
import { sql } from 'drizzle-orm'
import { requireRole } from '../../../../auth/rbac'
import { assertSameOrigin } from '../../../../auth/csrf'
import { withRequestRls } from '../../../../db/request-rls'
import { recordAuditEvent } from '../../../../db/audit'
import { clientAddress } from '../../../../utils/client-address'
import { requireAgentCostOn } from '../../../../agent-cost/gate'
import { agentNotFound, loadAdminAgent, lockAgent, problem } from '../../../../agent-cost/admin-links'
import { AgentIdParam } from '../../../../../shared/schemas/agent-cost'

export default defineEventHandler(async (event) => {
  requireAgentCostOn(event)
  const caller = await requireRole(event, 'admin')
  assertSameOrigin(event)
  const id = AgentIdParam.safeParse(getRouterParam(event, 'id'))
  if (!id.success) throw agentNotFound()
  const ip = clientAddress(event) ?? null
  const ua = getHeader(event, 'user-agent') ?? null

  return await withRequestRls(event, async (tx) => {
    await lockAgent(tx, id.data)
    const agent = await loadAdminAgent(event, tx, id.data)
    if (agent.kind === 'foundry') {
      problem(409, 'Foundry agents are read from the export', 'A Foundry agent comes from the cost export and cannot be removed. Unlink it from its project instead.')
    }
    const links = await tx.execute<{ project_id: string; from_day: string; to_day: string | null }>(sql`
      SELECT project_id::text AS project_id, from_day::text AS from_day, to_day::text AS to_day
        FROM agent_project_link WHERE agent_id = ${agent.id}::uuid ORDER BY from_day`)
    if (links.length > 0) {
      problem(409, 'Agent has project history', 'This agent has been on a project. End its link instead; its history stays.')
    }
    await tx.execute(sql`DELETE FROM agent WHERE id = ${agent.id}::uuid AND kind <> 'foundry'`)
    await recordAuditEvent(tx, {
      eventType: 'agent-removed',
      actorTeammateId: caller.teammateId,
      subjectKind: 'agent',
      subjectId: agent.id,
      payload: {
        name: agent.name,
        kind: agent.kind,
        before: [...links].map((l) => ({ projectId: l.project_id, fromDay: l.from_day, toDay: l.to_day })),
        after: null,
      },
      ipAddress: ip,
      userAgent: ua,
    })
    return { id: agent.id }
  })
})
