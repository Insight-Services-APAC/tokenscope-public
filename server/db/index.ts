// why(rls): this pool carries no RLS identity on purpose; handlers must set it per request through withRequestRls, so an unconverted one fails instead of reading estate-wide.
import { drizzle } from 'drizzle-orm/postgres-js'
import { createDbClient, RUNTIME_SESSION_PARAMETERS, runtimeDatabaseUrl } from '../../drizzle/connect'
import * as schema from '../../drizzle/schema'
import { instrumentRequestClient } from '../observability/request-timing'

export const REQUEST_STATEMENT_TIMEOUT_MS = 30_000

let client: ReturnType<typeof createDbClient> | null = null
let db: ReturnType<typeof drizzle<typeof schema>> | null = null

export function getDb() {
  if (db) return db
  const url = runtimeDatabaseUrl()
  if (!url) {
    throw new Error('DATABASE_URL not set — TokenScope cannot reach Postgres')
  }
  // why(perf): pool size and idle_timeout must fit the server's max_connections across replicas (tests/unit/infra/postgres-connection-budget.test.ts).
  client = createDbClient(url, {
    max: 10,
    idle_timeout: 120,
    connect_timeout: 10,
    connection: { TimeZone: 'UTC', statement_timeout: REQUEST_STATEMENT_TIMEOUT_MS, ...RUNTIME_SESSION_PARAMETERS },
  })
  db = drizzle(instrumentRequestClient(client), { schema })
  return db
}

export { schema }
