import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { withRequestRls } from '../../../../db/request-rls'
import { installTopupWarnUsd, storedTopupWarnUsd } from '../../../../db/topup-warning'
import { TOPUP_WARN_DEFAULT_USD, TOPUP_WARN_MAX_USD } from '../../../../../shared/override-warnings'

export default defineEventHandler(async (event) => {
  await requireRole(event, 'admin')
  return await withRequestRls(event, async (tx) => {
    const stored = await storedTopupWarnUsd(tx)
    const install = installTopupWarnUsd()
    return {
      warn_usd: stored ?? install,
      install_default_usd: install,
      built_in_default_usd: TOPUP_WARN_DEFAULT_USD,
      max_usd: TOPUP_WARN_MAX_USD,
      source: stored === null ? 'install-default' : 'admin',
    }
  })
})
