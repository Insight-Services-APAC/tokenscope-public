// why(rls): this lane covers only the handler's own work; requireOAuthBearer's lookup runs before any identity and works only because oauth_token, teammate and org_unit are in RLS_BOOTSTRAP_TABLES.
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { getDb } from './index'
import { withRlsContext, applyRlsContext, rlsRoleFor, type RlsContext, type RlsIsolation } from './rls'

type Tx = PostgresJsDatabase<typeof schema>

export interface MachineIdentity {
  teammateId: string
  regionId: string
  orgPath: string
  role: string
}

function contextFor(identity: MachineIdentity): RlsContext {
  // why(security): fail closed on an empty org path; '' is the universal ltree ancestor and would make every manager-scope predicate unbounded.
  if (!identity.orgPath) {
    throw new Error(
      `Teammate ${identity.teammateId} has no org_unit path — refusing to build an RLS context`,
    )
  }
  return {
    userRegionId: identity.regionId,
    userOrgPath: identity.orgPath,
    userRole: rlsRoleFor(identity.role),
    userTeammateId: identity.teammateId,
  }
}

export async function withMachineRls<T>(
  identity: MachineIdentity,
  fn: (tx: Tx) => Promise<T>,
  opts: { isolationLevel?: RlsIsolation } = {},
): Promise<T> {
  return withRlsContext(getDb(), contextFor(identity), fn, opts)
}

// why(rls): adopt must run before the first statement on a policy-bearing table; a body that never calls it runs with no context.
export async function withDeferredMachineRls<T>(
  fn: (tx: Tx, adopt: (identity: MachineIdentity) => Promise<void>) => Promise<T>,
): Promise<T> {
  return getDb().transaction(async (tx) => {
    const handle = tx as unknown as Tx
    return fn(handle, (identity) => applyRlsContext(handle, contextFor(identity)))
  })
}
