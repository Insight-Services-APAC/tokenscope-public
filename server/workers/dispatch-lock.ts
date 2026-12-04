import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type { Sql } from 'postgres'
import type * as schema from '../../drizzle/schema'
import { clientUrl, createDbClient, RUNTIME_SESSION_PARAMETERS } from '../../drizzle/connect'

type Db = PostgresJsDatabase<typeof schema> & { $client: Sql }

export const DISPATCH_LOCK_POOL_MAX = 24

const lockClients = new WeakMap<object, Sql>()

function lockClientFor(db: Db): Sql {
  const parent = db.$client
  const existing = lockClients.get(parent)
  if (existing) return existing
  const url = clientUrl(parent)
  if (!url) {
    throw new Error(
      'dispatch-lock: db client has no registered URL — open it via createDbClient (drizzle/connect.ts)',
    )
  }
  const client = createDbClient(url, {
    max: DISPATCH_LOCK_POOL_MAX,
    idle_timeout: 30,
    connect_timeout: 10,
    connection: { TimeZone: 'UTC', ...RUNTIME_SESSION_PARAMETERS },
  })
  lockClients.set(parent, client)
  return client
}

export interface WorkerDispatchLock {
  acquired: boolean
  release: () => Promise<void>
}

export async function acquireWorkerDispatchLock(db: Db, workerName: string): Promise<WorkerDispatchLock> {
  const reserved = await lockClientFor(db).reserve()
  let released = false
  const release = async (): Promise<void> => {
    if (released) return
    released = true
    try {
      await reserved`SELECT pg_advisory_unlock(hashtext('worker:' || ${workerName}))`.catch(() => undefined)
    } finally {
      reserved.release()
    }
  }
  try {
    const [row] = await reserved<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtext('worker:' || ${workerName})) AS locked
    `
    if (!row?.locked) {
      released = true
      reserved.release()
      return { acquired: false, release: async () => undefined }
    }
    return { acquired: true, release }
  } catch (err) {
    released = true
    reserved.release()
    throw err
  }
}

export async function closeDispatchLockPool(db: Db): Promise<void> {
  const client = lockClients.get(db.$client)
  if (!client) return
  lockClients.delete(db.$client)
  await client.end({ timeout: 5 })
}
