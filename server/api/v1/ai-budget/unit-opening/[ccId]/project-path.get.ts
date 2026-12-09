import { defineEventHandler } from 'h3'
import { loadUnitProjectPath } from '../../../../../ai-budget/unit-project-path'
import { withUnitScope } from '../../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const clock = requestClock(event)
  return await withUnitScope(event, (c) => loadUnitProjectPath(c.tx, { unitId: c.unit.id, clock }))
})
