import { defineEventHandler } from 'h3'
import { loadUnitOpeningHead } from '../../../../ai-budget/unit-opening'
import { withUnitScope } from '../../../../ai-budget/unit-scope'
import { requestClock } from '../../../../utils/request-clock'

export default defineEventHandler(async (event) => {
  const clock = requestClock(event)
  return await withUnitScope(event, (c) => loadUnitOpeningHead(c.tx, { unitId: c.unit.id, unitName: c.unit.displayName, clock }))
})
