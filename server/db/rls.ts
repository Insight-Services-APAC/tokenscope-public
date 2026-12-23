import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import { timePhase } from '../observability/request-timing'
import { rememberRequestAllowance, savedAllowanceColumnSql } from '../utils/base-allowance'

export interface RlsContext {
  userRegionId: string
  userOrgPath: string
  userRole: 'developer' | 'manager' | 'admin' | 'finance' | 'global-finops'
  userTeammateId: string
  impersonatorOid?: string | null
}

const RLS_ROLES: ReadonlySet<string> = new Set([
  'developer',
  'manager',
  'admin',
  'finance',
  'global-finops',
])

// why(rls): platform-admin maps to global-finops, which every policy already reads as org-wide.
// why(security): an unrecognised role fails closed to developer; a throw on the emit path would stop the whole fleet.
export function rlsRoleFor(role: string): RlsContext['userRole'] {
  if (role === 'platform-admin') return 'global-finops'
  if (RLS_ROLES.has(role)) return role as RlsContext['userRole']
  consola.warn(
    `[rls] unrecognised role ${JSON.stringify(role)} — falling back to 'developer' (least privilege)`,
  )
  return 'developer'
}

export async function applyRlsContext<TSchema extends Record<string, unknown>>(
  tx: PostgresJsDatabase<TSchema>,
  ctx: RlsContext,
): Promise<void> {
  // why(perf): all GUCs and the saved base allowance go in one statement; every RLS request pays this roundtrip.
  const rows = await timePhase('rls-context', () => tx.execute<{ base_allowance_usd?: string | null }>(sql`SELECT
    set_config('app.user_region_id', ${ctx.userRegionId}, true),
    set_config('app.user_org_path', ${ctx.userOrgPath}, true),
    set_config('app.user_role', ${ctx.userRole}, true),
    set_config('app.user_teammate_id', ${ctx.userTeammateId}, true),
    set_config('app.impersonator_oid', ${ctx.impersonatorOid ?? ''}, true),
    ${savedAllowanceColumnSql}`))
  rememberRequestAllowance(tx, [...(rows ?? [])][0]?.base_allowance_usd)
}

export type RlsIsolation = 'read committed' | 'repeatable read'

export async function withRlsContext<TSchema extends Record<string, unknown>, T>(
  db: PostgresJsDatabase<TSchema>,
  ctx: RlsContext,
  fn: (tx: PostgresJsDatabase<TSchema>) => Promise<T>,
  opts: { isolationLevel?: RlsIsolation } = {},
): Promise<T> {
  return db.transaction(
    async (tx) => {
      await applyRlsContext(tx as unknown as PostgresJsDatabase<TSchema>, ctx)
      return fn(tx as unknown as PostgresJsDatabase<TSchema>)
    },
    opts.isolationLevel ? { isolationLevel: opts.isolationLevel } : undefined,
  )
}
