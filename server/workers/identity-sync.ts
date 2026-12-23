import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { IDENTITY_RESOLVERS } from '../reconciliation/adapters/registry'
import { describeError } from '../utils/redact-probe-error'
import { failureClass } from './copilot-pool-bill'

type Db = PostgresJsDatabase<typeof schema>

export interface IdentitySyncResult {
  resolversRun: number
  resolversErrored: number
  upserts: number
  scopesSkippedNoCredential: number
  partsFailed: number
  firstPartFailure?: string
}

export async function runIdentitySync(db: Db): Promise<IdentitySyncResult> {
  const result: IdentitySyncResult = { resolversRun: 0, resolversErrored: 0, upserts: 0, scopesSkippedNoCredential: 0, partsFailed: 0 }
  for (const resolver of IDENTITY_RESOLVERS) {
    try {
      const r = await resolver(db)
      result.upserts += r.upserts
      result.scopesSkippedNoCredential += r.noCredential
      result.partsFailed += r.failed.length
      if (r.failed[0]) result.firstPartFailure ??= r.failed[0]
      result.resolversRun += 1
    } catch (err) {
      result.resolversErrored += 1
      result.partsFailed += 1
      result.firstPartFailure ??= failureClass(err)
      console.warn(`[identity-sync] resolver failed: ${describeError(err)}`)
    }
  }
  return result
}
