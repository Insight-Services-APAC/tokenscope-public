import { readFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDbClient } from './connect'
import { RLS_PROVISION_LOCK_CLASS, MIGRATE_LOCK_KEY } from '../scripts/rls-roles'
import { applyConcurrentPerPartition, parseConcurrentPerPartition } from './concurrent-index'

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations')

const LOCK_WAIT = '120s'
const LOCK_WAIT_MS = 120_000
const LOCK_POLL_MS = 1_000
const MIGRATION_LOCK_TIMEOUT = '5s'
const MIGRATION_LOCK_ATTEMPTS = 6
const LOCK_NOT_AVAILABLE = '55P03'
const DEADLOCK_DETECTED = '40P01'
const CONCURRENT_LOCK_TIMEOUT = '0'

function isLockTimeout(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code
  return code === LOCK_NOT_AVAILABLE || code === DEADLOCK_DETECTED
}

const lockTimeoutsByFile = new Map<string, number>()

async function withLockRetries(file: string, step: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await step()
      return
    } catch (err) {
      if (!isLockTimeout(err) || attempt >= MIGRATION_LOCK_ATTEMPTS) throw err
      lockTimeoutsByFile.set(file, (lockTimeoutsByFile.get(file) ?? 0) + 1)
      console.warn(`${file}: lock timeout, retry ${attempt}/${MIGRATION_LOCK_ATTEMPTS - 1}`)
      await new Promise((r) => setTimeout(r, attempt * 1000 + Math.random() * 500))
    }
  }
}

const LOCK_HELD_SQL = `EXISTS (
  SELECT 1 FROM pg_locks
   WHERE locktype = 'advisory' AND granted AND pid = pg_backend_pid()
     AND classid = ${RLS_PROVISION_LOCK_CLASS} AND objid = ${MIGRATE_LOCK_KEY} AND objsubid = 2)`
const LOST_LOCK = 'migrate: this session no longer holds the migration lock (connection replaced); stopping'

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL not set')
    process.exit(1)
  }

  const sql = createDbClient(url, { max: 1, idle_timeout: 0, max_lifetime: 0 })
  let locked = false
  try {
    await sql.unsafe(`SET lock_timeout = '${LOCK_WAIT}'`)
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      const [got] = await sql<{ ok: boolean }[]>`
        SELECT pg_try_advisory_lock(${RLS_PROVISION_LOCK_CLASS}::int, ${MIGRATE_LOCK_KEY}::int) AS ok`
      if (got?.ok) break
      if (Date.now() >= deadline) throw new Error(`migrate: another replica held the migration lock for ${LOCK_WAIT}`)
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS))
    }
    locked = true

    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS _drizzle_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `)

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith('.sql'))
      .sort()

    const applied = new Set(
      (await sql`SELECT name FROM _drizzle_migrations`).map((r) => r.name as string),
    )

    let appliedCount = 0
    for (const file of files) {
      if (applied.has(file)) continue
      const body = await readFile(join(MIGRATIONS_DIR, file), 'utf8')
      console.warn(`Applying ${file}...`)
      const startedAt = performance.now()
      const concurrent = parseConcurrentPerPartition(file, body)
      if (concurrent) {
        await applyConcurrentPerPartition(sql, file, concurrent, {
          lockTimeout: CONCURRENT_LOCK_TIMEOUT,
          restoreLockTimeout: LOCK_WAIT,
          step: (run) =>
            withLockRetries(file, async () => {
              const [held] = await sql<{ ok: boolean }[]>`SELECT ${sql.unsafe(LOCK_HELD_SQL)} AS ok`
              if (!held?.ok) throw new Error(LOST_LOCK)
              await run()
            }),
        })
        const rec = await sql`INSERT INTO _drizzle_migrations (name) SELECT ${file} WHERE ${sql.unsafe(LOCK_HELD_SQL)}`
        if (rec.count !== 1) throw new Error(LOST_LOCK)
      } else {
        await withLockRetries(file, () =>
          sql.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`)
            await tx.unsafe(body)
            const rec = await tx`INSERT INTO _drizzle_migrations (name) SELECT ${file} WHERE ${tx.unsafe(LOCK_HELD_SQL)}`
            if (rec.count !== 1) throw new Error(LOST_LOCK)
          }),
        )
      }
      appliedCount += 1
      console.warn(
        `migrate: timing ${JSON.stringify({
          file,
          ms: Math.round(performance.now() - startedAt),
          lockTimeouts: lockTimeoutsByFile.get(file) ?? 0,
        })}`,
      )
    }

    console.warn(
      appliedCount
        ? `Applied ${appliedCount} migration${appliedCount === 1 ? '' : 's'}.`
        : 'All migrations already applied.',
    )
  } finally {
    if (locked) {
      await sql`SELECT pg_advisory_unlock(${RLS_PROVISION_LOCK_CLASS}::int, ${MIGRATE_LOCK_KEY}::int)`.catch(() => undefined)
    }
    await sql.end({ timeout: 5 })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
