import { defineEventHandler } from 'h3'
import { requireRole } from '../../../auth/rbac'
import { requireM365Preview } from '../../../m365/gate'
import { withRequestRls } from '../../../db/request-rls'
import { requestClock } from '../../../utils/request-clock'
import { connectedTenant, permissionRequestText, readStates, signInTenantId } from '../../../m365/tenant'

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  await requireRole(event, 'platform-admin')
  return await withRequestRls(event, async (tx) => {
    const clientId = process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID ?? null
    return {
      tenant: await connectedTenant(tx),
      reads: await readStates(tx),
      signInTenantId: signInTenantId(),
      itRequest: permissionRequestText(clientId),
      today: requestClock(event).today,
    }
  })
})
