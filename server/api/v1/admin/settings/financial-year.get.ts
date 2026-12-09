import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { installFyStartMonth, storedFyStartMonth } from '../../../../db/financial-year'
import { FY_START_DEFAULT } from '../../../../../shared/reports/financial-year'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  return await withRequestRls(event, async (tx) => {
    const stored = await storedFyStartMonth(tx)
    const install = installFyStartMonth()
    return {
      start_month: stored ?? install,
      install_default_month: install,
      built_in_default_month: FY_START_DEFAULT,
      source: stored === null ? 'install-default' : 'admin',
    }
  })
})
