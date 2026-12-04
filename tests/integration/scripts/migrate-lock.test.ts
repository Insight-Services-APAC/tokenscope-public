// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import postgres from 'postgres'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const ROOT = resolve(__dirname, '../../..')
const DB_NAME = 'tokenscope_migrate_lock'
const REWRITTEN_VIEW_MIGRATION = '0163_bill_region_from_teammate.sql'
const REWRITTEN_VIEW = 'v_finance_bill_chargeback'

let t: TestDb
let url = ''

function runMigrate(timeoutMs: number): Promise<{ code: number | null; out: string; timedOut: boolean }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [resolve(ROOT, 'node_modules/.bin/tsx'), 'drizzle/migrate.ts'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url },
    })
    let out = ''
    child.stdout.on('data', (b) => (out += String(b)))
    child.stderr.on('data', (b) => (out += String(b)))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, out, timedOut })
    })
  })
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`CREATE DATABASE ${DB_NAME}`)
  const u = new URL(t.url)
  u.pathname = `/${DB_NAME}`
  url = u.toString()
}, 180_000)

afterAll(async () => {
  if (t) {
    await t.client.unsafe(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`).catch(() => undefined)
    await stopTestDb(t)
  }
}, 60_000)

describe('migrate.ts across replicas', () => {
  it('two runs against a fresh database both succeed and record each migration once', async () => {
    const [a, b] = await Promise.all([runMigrate(170_000), runMigrate(170_000)])
    expect(a.code, a.out).toBe(0)
    expect(b.code, b.out).toBe(0)
    const applying = (out: string) => [...out.matchAll(/^Applying (\S+)\.\.\.$/gm)].map((m) => m[1])
    const timed = (out: string) =>
      [...out.matchAll(/^migrate: timing (\{.*\})$/gm)].map((m) => (JSON.parse(m[1]!) as { file: string }).file)
    expect(timed(a.out)).toEqual(applying(a.out))
    expect(timed(b.out)).toEqual(applying(b.out))
    expect(applying(a.out).length + applying(b.out).length).toBeGreaterThan(0)
    const db = postgres(url, { max: 1 })
    try {
      const dupes = await db`SELECT name FROM _drizzle_migrations GROUP BY name HAVING COUNT(*) > 1`
      expect(dupes).toHaveLength(0)
      const [row] = await db<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM _drizzle_migrations WHERE name = ${REWRITTEN_VIEW_MIGRATION}`
      expect(row!.n).toBe(1)
    } finally {
      await db.end({ timeout: 5 })
    }
  }, 180_000)

  it('a migration whose DDL waits on a lock held by a live query gives up after its retries instead of hanging', async () => {
    const db = postgres(url, { max: 2 })
    try {
      await db`DELETE FROM _drizzle_migrations WHERE name = ${REWRITTEN_VIEW_MIGRATION}`
      const reader = await db.reserve()
      try {
        await reader`BEGIN`
        await reader.unsafe(`SELECT 1 FROM ${REWRITTEN_VIEW} LIMIT 0`)
        const started = Date.now()
        const run = await runMigrate(90_000)
        expect(run.timedOut, 'migrate hung behind the lock').toBe(false)
        expect(run.code).not.toBe(0)
        expect(run.out).toMatch(/retry 5\/5/)
        expect(run.out).toMatch(/lock timeout/)
        expect(Date.now() - started).toBeLessThan(80_000)
      } finally {
        await reader`ROLLBACK`.catch(() => undefined)
        reader.release()
      }
      const [row] = await db<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM _drizzle_migrations WHERE name = ${REWRITTEN_VIEW_MIGRATION}`
      expect(row!.n, 'the failed migration rolled back and stays pending').toBe(0)
    } finally {
      await db.end({ timeout: 5 })
    }
  }, 120_000)

  it('a migration blocked by a reader that finishes within the retries is applied', async () => {
    const db = postgres(url, { max: 2 })
    try {
      await db`DELETE FROM _drizzle_migrations WHERE name = ${REWRITTEN_VIEW_MIGRATION}`
      const reader = await db.reserve()
      await reader`BEGIN`
      await reader.unsafe(`SELECT 1 FROM ${REWRITTEN_VIEW} LIMIT 0`)
      const release = setTimeout(() => {
        void reader`ROLLBACK`.finally(() => reader.release())
      }, 8_000)
      const run = await runMigrate(90_000)
      clearTimeout(release)
      expect(run.code, run.out).toBe(0)
      expect(run.out).toMatch(/lock timeout, retry 1\//)
      const timing = run.out.match(/^migrate: timing (\{.*\})$/m)
      expect(timing, run.out).not.toBeNull()
      const line = JSON.parse(timing![1]!) as { file: string; ms: number; lockTimeouts: number }
      expect(line.file).toBe(REWRITTEN_VIEW_MIGRATION)
      expect(line.lockTimeouts).toBeGreaterThanOrEqual(1)
      expect(line.ms).toBeGreaterThanOrEqual(5_000)
      const [row] = await db<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM _drizzle_migrations WHERE name = ${REWRITTEN_VIEW_MIGRATION}`
      expect(row!.n).toBe(1)
    } finally {
      await db.end({ timeout: 5 })
    }
  }, 120_000)
})
