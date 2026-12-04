import { defineEventHandler } from 'h3'
import { assertSameOrigin } from '../../../../../auth/csrf'
import { remindUntagged } from '../../../../../ai-budget/unit-actions'
import { withUnitScope } from '../../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  assertSameOrigin(event)
  const clock = requestClock(event)
  return await withUnitScope(event, (c) => remindUntagged(event, c.tx, { session: c.session, unit: c.unit, clock }))
})
