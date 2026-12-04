import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { IDENTITY_RESOLVERS } from '../reconciliation/adapters/registry'
import { describeError } from '../utils/redact-probe-error'

type Db = PostgresJsDatabase<typeof schema>

export interface IdentitySyncResult {
  resolversRun: number
  resolversErrored: number
  upserts: number
}

export async function runIdentitySync(db: Db): Promise<IdentitySyncResult> {
  const result: IdentitySyncResult = { resolversRun: 0, resolversErrored: 0, upserts: 0 }
  for (const resolver of IDENTITY_RESOLVERS) {
    try {
      const r = await resolver(db)
      result.upserts += r.upserts
      result.resolversRun += 1
    } catch (err) {
      result.resolversErrored += 1
      console.warn(`[identity-sync] resolver failed: ${describeError(err)}`)
    }
  }
  return result
}
