import { ACTIVITY_LABEL_MAX, displayText } from '../../../../../../shared/schemas/display-text'
import { createError, defineEventHandler, readValidatedBody, getRouterParam } from 'h3'
import { z } from 'zod'
import { requireAuth } from '../../../../../auth/rbac'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { withRequestRls } from '../../../../../db/request-rls'
import { tagSessionTx } from '../../../../../utils/tag-session'

const Body = z
  .object({
    project_id: z.string().uuid().nullable().optional(),
    activity: z.union([displayText(ACTIVITY_LABEL_MAX, { trim: true }), z.null()]).optional(),
  })
  .refine((b) => b.project_id !== undefined || b.activity !== undefined, {
    message: 'Provide project_id and/or activity (or null to clear).',
  })

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const session = await requireAuth(event)
  const sidParsed = z.string().min(1).max(256).safeParse(getRouterParam(event, 'sid'))
  if (!sidParsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid conversation id' })
  const conversationId = sidParsed.data
  const body = await readValidatedBody(event, (d) => Body.parse(d))

  return await withRequestRls(event, (tx) =>
    tagSessionTx(
      tx,
      session.teammateId,
      conversationId,
      {
        setProject: body.project_id !== undefined,
        projectVal: body.project_id ?? null,
        setActivity: body.activity !== undefined,
        activityVal: body.activity ?? null,
      },
      { actorSystem: 'me-sessions-assign' },
    ),
  )
})
