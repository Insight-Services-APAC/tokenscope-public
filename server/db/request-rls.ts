// why(rls): every handler that hits user-scoped data wraps its DB work in withRequestRls; SET LOCAL drops the GUCs when the body returns.
import type { H3Event } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { getDb } from './index'
import { requireAuth } from '../utils/auth'
import { withRlsContext, type RlsIsolation, rlsRoleFor } from './rls'

export async function withRequestRls<T>(
  event: H3Event,
  fn: (tx: PostgresJsDatabase<typeof schema>) => Promise<T>,
  opts: { isolationLevel?: RlsIsolation } = {},
): Promise<T> {
  const session = await requireAuth(event)
  return withRlsContext(
    getDb(),
    {
      userRegionId: session.regionId,
      userOrgPath: session.orgPath,
      userRole: rlsRoleFor(session.role),
      userTeammateId: session.teammateId,
      impersonatorOid: session.impersonatorOid ?? null,
    },
    fn,
    opts,
  )
}
