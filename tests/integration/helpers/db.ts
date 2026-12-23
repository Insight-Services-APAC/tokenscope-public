import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { Wait } from 'testcontainers'
import postgres from 'postgres'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import * as schema from '../../../drizzle/schema'
import { WORKER_RLS_STARTUP_OPTIONS } from '../../../server/db/worker-db'
import { createDbClient, RUNTIME_SESSION_PARAMETERS } from '../../../drizzle/connect'
import { closeDispatchLockPool } from '../../../server/workers/dispatch-lock'
import { applyConcurrentPerPartition, parseConcurrentPerPartition } from '../../../drizzle/concurrent-index'

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'drizzle',
  'migrations',
)

export interface TestDb {
  container: StartedPostgreSqlContainer | null
  client: ReturnType<typeof postgres>
  db: PostgresJsDatabase<typeof schema>
  url: string
  teardown?: () => Promise<void>
}

const FIXTURE_PEOPLE_HAVE_SIGNED_IN = `ALTER TABLE teammate ALTER COLUMN signed_in_at SET DEFAULT now()`

export async function applyMigrations(
  client: ReturnType<typeof postgres>,
  opts: { before?: string; from?: string } = {},
): Promise<string[]> {
  const all = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()
  for (const name of [opts.before, opts.from]) {
    if (name && !all.includes(name)) throw new Error(`migration ${name} not found`)
  }
  const files = all.filter((f) => (!opts.before || f < opts.before) && (!opts.from || f >= opts.from))
  await applyMigrationFiles(client, files)
  return files
}

async function runMigrations(client: ReturnType<typeof postgres>): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()
  await applyMigrationFiles(client, files)
  await client.unsafe(FIXTURE_PEOPLE_HAVE_SIGNED_IN)
}

async function applyMigrationFiles(client: ReturnType<typeof postgres>, files: string[]): Promise<void> {
  for (const file of files) {
    const body = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
    const concurrent = parseConcurrentPerPartition(file, body)
    if (!concurrent) {
      await client.unsafe(body)
      continue
    }
    const session = await client.reserve()
    try {
      await applyConcurrentPerPartition(session, file, concurrent, {
        lockTimeout: '0',
        restoreLockTimeout: '0',
        log: () => undefined,
      })
    } finally {
      session.release()
    }
  }
}

const PROD_CONNECTION = {
  TimeZone: 'UTC',
  options: WORKER_RLS_STARTUP_OPTIONS,
  ...RUNTIME_SESSION_PARAMETERS,
} as const

async function migrationsHash(): Promise<string> {
  const h = createHash('sha256')
  for (const f of (await readdir(MIGRATIONS_DIR)).filter((x) => x.endsWith('.sql')).sort()) {
    h.update(f).update('\0').update(await readFile(join(MIGRATIONS_DIR, f))).update('\0')
  }
  return h.digest('hex').slice(0, 12)
}

const TEMPLATE_LOCK_KEY = 7_424_001

async function ensureTemplate(external: string, admin: ReturnType<typeof postgres>): Promise<string> {
  const name = `tokenscope_tmpl_${await migrationsHash()}`
  if (!/^tokenscope_tmpl_[0-9a-f]{12}$/.test(name)) throw new Error(`template name escaped its shape: ${name}`)
  const orphans = await admin<{ datname: string }[]>`
    SELECT datname FROM pg_database WHERE datname ~ '^tokenscope_tmpl_[0-9a-f]{12}_b[0-9a-f]{6}$'`
  for (const o of orphans) await admin.unsafe(`DROP DATABASE IF EXISTS ${o.datname} WITH (FORCE)`)
  const [found] = await admin<{ ok: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${name}) AS ok`
  if (found?.ok) return name
  const building = `${name}_b${randomUUID().replace(/-/g, '').slice(0, 6)}`
  await admin.unsafe(`CREATE DATABASE ${building}`)
  let built = false
  try {
    const u = new URL(external)
    u.pathname = `/${building}`
    const c = createDbClient(u.toString(), { max: 1, idle_timeout: 5, connection: PROD_CONNECTION })
    try {
      await runMigrations(c)
    } finally {
      await c.end({ timeout: 5 })
    }
    await admin.unsafe(`ALTER DATABASE ${building} RENAME TO ${name}`)
    built = true
  } finally {
    if (!built) await admin.unsafe(`DROP DATABASE IF EXISTS ${building} WITH (FORCE)`)
  }
  return name
}

export async function startTestDb(): Promise<TestDb> {
  const external = process.env.TEST_PG_URL
  if (external) {
    const dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    if (!/^tokenscope_test_[0-9a-f]{12}$/.test(dbName)) {
      throw new Error(`test db name escaped its expected shape: ${dbName}`)
    }
    const admin = postgres(external, { max: 1 })
    try {
      await admin`SELECT pg_advisory_lock(${TEMPLATE_LOCK_KEY})`
      try {
        const template = await ensureTemplate(external, admin)
        await admin.unsafe(`CREATE DATABASE ${dbName} TEMPLATE ${template}`)
      } finally {
        await admin`SELECT pg_advisory_unlock(${TEMPLATE_LOCK_KEY})`
      }
    } finally {
      await admin.end({ timeout: 5 })
    }
    let u: URL
    try {
      u = new URL(external)
    } catch {
      throw new Error(`TEST_PG_URL is not a valid URL: ${external}`)
    }
    u.pathname = `/${dbName}`
    const url = u.toString()
    const client = createDbClient(url, { max: 4, idle_timeout: 5, connection: PROD_CONNECTION })
    const db = drizzle(client, { schema })
    return {
      container: null,
      client,
      db,
      url,
      teardown: async () => {
        const adm = postgres(external, { max: 1 })
        try {
          await adm.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
        } finally {
          await adm.end({ timeout: 5 })
        }
      },
    }
  }

  if (!process.env.TESTCONTAINERS_RYUK_DISABLED) {
    process.env.TESTCONTAINERS_RYUK_DISABLED = 'true'
  }

  const cwNetwork = process.env.CW_NETWORK
  const usingCw = Boolean(cwNetwork) && cwNetwork !== 'bridge'

  let builder = new PostgreSqlContainer('postgres:16')
    .withDatabase('tokenscope_test')
    .withUsername('tokenscope')
    .withPassword('tokenscope')
    .withAutoRemove(true)
    // why(perf): a throwaway database survives no crash, so it skips the disk flushes, with the settings ci.yml uses.
    .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off'])

  const sessionLabel = process.env.TOKENSCOPE_TEST_SESSION ?? `pid-${process.pid}`
  builder = builder.withLabels({
    'tokenscope.test': 'true',
    'tokenscope.test-session': sessionLabel,
  })

  if (usingCw) {
    builder = builder
      .withNetworkMode(cwNetwork!)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
  }

  const container = await builder.start()

  let url: string
  if (usingCw) {
    const containerName = container.getName().replace(/^\//, '')
    url = `postgresql://tokenscope:tokenscope@${containerName}:5432/tokenscope_test`
  } else {
    url = container.getConnectionUri()
  }
  const client = createDbClient(url, { max: 4, idle_timeout: 5, connection: PROD_CONNECTION })
  const db = drizzle(client, { schema })

  await runMigrations(client)

  return { container, client, db, url }
}

export async function stopTestDb(t: TestDb): Promise<void> {
  await closeDispatchLockPool(t.db)
  await t.client.end({ timeout: 5 })
  if (t.container) await t.container.stop()
  if (t.teardown) await t.teardown()
}
