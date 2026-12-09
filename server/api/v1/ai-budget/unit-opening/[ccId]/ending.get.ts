import { defineEventHandler } from 'h3'
import { loadUnitEnding } from '../../../../../ai-budget/unit-project-path'
import { withUnitScope } from '../../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const clock = requestClock(event)
  return await withUnitScope(event, (c) => loadUnitEnding(c.tx, { unitId: c.unit.id, clock }))
})
