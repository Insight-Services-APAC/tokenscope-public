import { defineEventHandler } from 'h3'
import { requireRole } from '../../../../auth/rbac'
import { isPlatformAdmin } from '../../../../../shared/auth/roles'
import { requireM365Preview } from '../../../../m365/gate'
import { withRequestRls } from '../../../../db/request-rls'
import { connectedTenant } from '../../../../m365/tenant'
import { z } from 'zod'
import { idleSeats } from '../../../../m365/seats'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../reporting/engine/people-page'
import { getValidated } from '../../../../utils/validated-body'

const Query = z.object({ ...peoplePageQueryShape })

export default defineEventHandler(async (event) => {
  await requireM365Preview(event)
  const session = await requireRole(event, 'admin')
  const regionId = isPlatformAdmin(session.role) ? null : (session.regionId ?? '00000000-0000-4000-8000-000000000000')
  const req = parsePeoplePage(await getValidated(event, Query))
  return await withRequestRls(event, async (tx) => {
    if ((await connectedTenant(tx)) === null) return { people: [], total: 0, matched: 0, nextCursor: null, checksum: '0' }
    return await idleSeats(tx, regionId, req)
  })
})
