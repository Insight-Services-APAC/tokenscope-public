// why(rls): the worker identity rides the connection startup parameter, not a transaction wrapper; a wrapper breaks the dispatch lock and per-item fault isolation.
import { drizzle } from 'drizzle-orm/postgres-js'
import type postgres from 'postgres'
import { createDbClient, RUNTIME_SESSION_PARAMETERS, runtimeDatabaseUrl } from '../../drizzle/connect'
import * as schema from '../../drizzle/schema'

export const WORKER_RLS_ROLE = 'global-finops'

export const WORKER_RLS_STARTUP_OPTIONS = `-c app.user_role=${WORKER_RLS_ROLE}`

export const WORKER_CONNECTION_PARAMETERS = {
  TimeZone: 'UTC',
  options: WORKER_RLS_STARTUP_OPTIONS,
  ...RUNTIME_SESSION_PARAMETERS,
} as const

type PgOptions = postgres.Options<Record<string, postgres.PostgresType>>

export function workerConnectionOptions(overrides: PgOptions = {}): PgOptions {
  const { connection, ...rest } = overrides
  return {
    max: 10,
    idle_timeout: 60,
    connect_timeout: 10,
    ...rest,
    connection: { ...WORKER_CONNECTION_PARAMETERS, ...connection },
  }
}

// why(rls): a mistyped app.* GUC name fails open, so read the identity back off a real connection before handing out a handle.
export async function assertWorkerRlsIdentity(
  client: postgres.Sql<Record<string, unknown>>,
): Promise<void> {
  const [row] = await client<{ role: string | null; tz: string }[]>`
    SELECT current_setting('app.user_role', true) AS role,
           current_setting('TimeZone')            AS tz
  `
  if (row?.role !== WORKER_RLS_ROLE) {
    throw new Error(
      `worker pool has no RLS identity: app.user_role is ${row?.role ?? 'unset'}, expected '${WORKER_RLS_ROLE}'. ` +
        'Under FORCE ROW LEVEL SECURITY this connection would read part of the estate and report success — refusing to hand it out.',
    )
  }
  if (row.tz !== 'UTC') {
    throw new Error(
      `worker pool is not pinned to UTC: TimeZone is '${row.tz}'. Day-bucket SQL would bucket in the server's zone.`,
    )
  }
}

export async function createWorkerDb(
  url: string,
  overrides?: PgOptions,
): Promise<{
  client: ReturnType<typeof createDbClient>
  db: ReturnType<typeof drizzle<typeof schema>>
}> {
  const client = createDbClient(url, workerConnectionOptions(overrides))
  try {
    await assertWorkerRlsIdentity(client)
  } catch (err) {
    await client.end({ timeout: 5 }).catch(() => undefined)
    throw err
  }
  return { client, db: drizzle(client, { schema }) }
}

let lane: {
  db: ReturnType<typeof drizzle<typeof schema>>
  identity: Promise<void>
} | null = null

export async function getWorkerDb(): Promise<ReturnType<typeof drizzle<typeof schema>>> {
  if (!lane) {
    const url = runtimeDatabaseUrl()
    if (!url) {
      throw new Error('DATABASE_URL not set — TokenScope cannot reach Postgres')
    }
    const client = createDbClient(url, workerConnectionOptions())
    lane = { db: drizzle(client, { schema }), identity: assertWorkerRlsIdentity(client) }
  }
  await lane.identity
  return lane.db
}
