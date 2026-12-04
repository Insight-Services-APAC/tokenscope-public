// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the session TimeZone pin', () => {
  it('GUARDS THE GUARD — a non-UTC startup parameter really takes on this server', async () => {
    const c = postgres(t.url, { max: 1, idle_timeout: 5, connection: { TimeZone: 'Pacific/Midway' } })
    try {
      const [row] = await c<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`
      expect(row!.tz).toBe('Pacific/Midway')
    } finally {
      await c.end({ timeout: 5 })
    }
  })

  it('getDb() serves connections pinned to UTC', async () => {
    const { getDb } = await import('../../../server/db/index')
    const db = getDb()
    const { sql } = await import('drizzle-orm')
    const rows = await db.execute<{ tz: string }>(sql`SELECT current_setting('TimeZone') AS tz`)
    expect([...rows][0]!.tz).toBe('UTC')
  })

  it('the production pool declares the pin in source — delete the line and this goes red', async () => {
    const src = readFileSync(resolve(__dirname, '../../../server/db/index.ts'), 'utf8')
    expect(src).toMatch(/connection:\s*\{[^}]*\bTimeZone:\s*'UTC'[^}]*\}/)
  })

  it('the INTEGRATION HELPER runs production\'s connection config too (§F-d)', async () => {
    const [row] = await t.client<{ tz: string }[]>`SELECT current_setting('TimeZone') AS tz`
    expect(row!.tz).toBe('UTC')
  })

  it('GUARDS THE GUARD: this database compiles plans unless a connection says otherwise', async () => {
    const [db] = await t.client<{ name: string }[]>`SELECT current_database() AS name`
    await t.client.unsafe(`ALTER DATABASE "${db!.name.replace(/"/g, '""')}" SET jit = on`)
    const c = postgres(t.url, { max: 1, idle_timeout: 5 })
    try {
      const [row] = await c<{ jit: string }[]>`SELECT current_setting('jit') AS jit`
      expect(row!.jit).toBe('on')
    } finally {
      await c.end({ timeout: 5 })
    }
  })

  it('the request pool, the worker lane and the integration helper all run with plan compilation off', async () => {
    const { sql } = await import('drizzle-orm')
    const { getDb } = await import('../../../server/db/index')
    const request = await getDb().execute<{ jit: string }>(sql`SELECT current_setting('jit') AS jit`)
    expect([...request][0]!.jit).toBe('off')

    const { createWorkerDb } = await import('../../../server/db/worker-db')
    const worker = await createWorkerDb(t.url, { max: 1, idle_timeout: 5 })
    try {
      const rows = await worker.db.execute<{ jit: string }>(sql`SELECT current_setting('jit') AS jit`)
      expect([...rows][0]!.jit).toBe('off')
    } finally {
      await worker.client.end({ timeout: 5 })
    }

    const [helper] = await t.client<{ jit: string }[]>`SELECT current_setting('jit') AS jit`
    expect(helper!.jit).toBe('off')
  })

  it('a bare `timestamptz::date` cast is only correct BECAUSE of the pin', async () => {
    const ts = '2026-06-15T22:00:00Z'
    const [utc] = await t.client<{ d: string }[]>`
      SELECT to_char(${ts}::timestamptz::date, 'YYYY-MM-DD') AS d`
    expect(utc!.d).toBe('2026-06-15')

    const east = postgres(t.url, {
      max: 1,
      idle_timeout: 5,
      connection: { TimeZone: 'Pacific/Kiritimati' },
    })
    try {
      const [shifted] = await east<{ d: string }[]>`
        SELECT to_char(${ts}::timestamptz::date, 'YYYY-MM-DD') AS d`
      expect(shifted!.d).toBe('2026-06-16')
      expect(shifted!.d).not.toBe(utc!.d)
    } finally {
      await east.end({ timeout: 5 })
    }
  })
})
