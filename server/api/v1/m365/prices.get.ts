import { defineEventHandler } from 'h3'
import { requireRole } from '../../../auth/rbac'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { livePrices } from '../../../m365/prices'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  await requireRole(event, 'platform-admin')
  return await withRequestRls(event, async (tx) => ({ prices: await livePrices(tx) }))
})
