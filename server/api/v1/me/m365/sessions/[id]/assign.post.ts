import { ACTIVITY_LABEL_MAX, displayText } from '../../../../../../../shared/schemas/display-text'
import { defineEventHandler, getRouterParam, createError } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../../auth/csrf'
import { withRequestRls } from '../../../../../../db/request-rls'
import { readValidated } from '../../../../../../utils/validated-body'
import { requireM365Preview } from '../../../../../../m365/gate'
import { tagM365SessionTx } from '../../../../../../m365/tag-session'
import { m365SessionIsUsable } from '../../../../../../m365/sessions'

const Body = z
  .object({
    project_id: z.string().uuid().nullable().optional(),
    activity: z.union([displayText(ACTIVITY_LABEL_MAX, { trim: true }), z.null()]).optional(),
  })
  .refine((b) => b.project_id !== undefined || b.activity !== undefined, {
    message: 'Provide project_id and/or activity (or null to clear).',
  })

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const idParsed = z.string().uuid().safeParse(getRouterParam(event, 'id'))
  if (!idParsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid session id' })
  const body = await readValidated(event, Body)
  return await withRequestRls(event, async (tx) => {
    if (!(await m365SessionIsUsable(tx, session.teammateId, idParsed.data))) {
      throw createError({ statusCode: 404, statusMessage: 'Session not found or not yours' })
    }
    return await tagM365SessionTx(
      tx,
      session.teammateId,
      idParsed.data,
      {
        setProject: body.project_id !== undefined,
        projectVal: body.project_id ?? null,
        setActivity: body.activity !== undefined,
        activityVal: body.activity ?? null,
      },
      { actorSystem: 'me-m365-session-assign' },
    )
  })
})
