import { defineEventHandler, createError, getHeader, setResponseStatus } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { isProjectAdmin, loadProjectTarget } from '../../../../../auth/project-authority'
import { isProjectManager } from '../../../../../auth/org-roles'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { requireUuidParam } from '../../../../../utils/require-uuid-param'
import { readValidated } from '../../../../../utils/validated-body'
import { lockProjectRowAt } from '../../../../../projects/last-manager'
import { bindRepository, isProjectMember } from '../../../../../projects/repo-binding'
import { requestClock } from '../../../../../utils/request-clock'
import { clientAddress } from '../../../../../utils/client-address'

const Body = z.object({ repository: z.string().trim().min(1).max(400) })

// why(rbac): the project's members, its managers and the admins of its region bind a repository to it, checked at the post-lock instant like the other project writes; a member can only claim a repository nobody has bound and that one of their own sessions reported (a bound one is refused naming its project, and removing or changing stays with managers and admins). The repository is bound for everyone, from this instant on.
export default defineEventHandler(async (event) => {
  const caller = await requireAuth(event)
  assertSameOrigin(event)
  const id = requireUuidParam(event, 'id', 'project id')
  const body = await readValidated(event, Body)
  const clock = requestClock(event)

  const result = await withRequestRls(event, async (tx) => {
    const proj = await loadProjectTarget(tx, id)
    if (!proj) throw createError({ statusCode: 404, statusMessage: 'Project not found' })
    const lockedAt = await lockProjectRowAt(tx, id, clock.now)
    const runs = isProjectAdmin(caller, proj.regionId) || (await isProjectManager(tx, caller.teammateId, id, lockedAt))
    const allowed = runs || (await isProjectMember(tx, caller.teammateId, id, lockedAt))
    if (!allowed) {
      throw createError({
        statusCode: 403,
        statusMessage: 'Forbidden',
        data: {
          type: 'https://tokenscope.example.com/errors/project-authority',
          title: 'Not a member of this project',
          status: 403,
          detail: "Only this project's members, managers or an admin can bind a repository to it.",
        },
      })
    }
    return await bindRepository(tx, {
      projectId: id,
      repository: body.repository,
      actor: { teammateId: caller.teammateId, ipAddress: clientAddress(event) ?? null, userAgent: getHeader(event, 'user-agent') ?? null },
      at: lockedAt,
      memberOnly: !runs,
    })
  })
  setResponseStatus(event, result.created ? 201 : 200)
  return result
})
