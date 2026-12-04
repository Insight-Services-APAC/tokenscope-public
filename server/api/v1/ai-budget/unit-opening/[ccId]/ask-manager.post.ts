import { defineEventHandler } from 'h3'
import { z } from 'zod'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { askManager } from '../../../../../ai-budget/unit-actions'
import { withUnitScope } from '../../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../../utils/request-clock'
import { readValidated } from '../../../../../utils/validated-body'

const Body = z.object({ projectId: z.string().uuid() })

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const body = await readValidated(event, Body)
  const clock = requestClock(event)
  return await withUnitScope(event, (c) => askManager(event, c.tx, { session: c.session, unit: c.unit, projectId: body.projectId, clock }))
})
