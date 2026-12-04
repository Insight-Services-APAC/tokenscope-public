// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const FIRST = '0197_m365_company_view.sql'

let anchor: TestDb
let db: ReturnType<typeof postgres>
let dbName = ''

beforeAll(async () => {
  anchor = await startTestDb()
  dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const admin = postgres(anchor.url, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${dbName}`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const url = new URL(anchor.url)
  url.pathname = `/${dbName}`
  db = postgres(url.toString(), { max: 2, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  await applyMigrations(db, { before: FIRST })

  await db`INSERT INTO directory_roster (oid, mail, upn, display_name) VALUES ('mig-1', 'mig-1@x.test', 'mig-1@x.test', 'One')`
  await db`INSERT INTO directory_roster_pending (oid, mail, upn, display_name) VALUES ('mig-2', 'mig-2@x.test', 'mig-2@x.test', 'Two')`
  await db`
    INSERT INTO directory_roster_read (singleton, read_at, users, pages, pending_next_link, pending_started_at, pending_pages, pending_users, pending_ms)
    VALUES (true, now(), 1, 1, 'https://graph.example.test/v1.0/users?$select=id&$skiptoken=3', now(), 2, 1, 5000)`

  await applyMigrations(db, { from: FIRST })
}, 240_000)

afterAll(async () => {
  if (db) await db.end({ timeout: 5 })
  if (anchor) {
    const admin = postgres(anchor.url, { max: 1 })
    try {
      if (dbName) await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    await stopTestDb(anchor)
  }
}, 60_000)

describe('mig 0197 and a directory read in progress', () => {
  it('drops the read in progress and its place', async () => {
    expect(await db`SELECT oid FROM directory_roster_pending`).toEqual([])
    const [state] = await db`
      SELECT pending_next_link, pending_started_at, pending_pages, pending_users, pending_ms::int AS pending_ms, users
        FROM directory_roster_read`
    expect(state).toEqual({ pending_next_link: null, pending_started_at: null, pending_pages: 0, pending_users: 0, pending_ms: 0, users: 1 })
  })

  it('keeps the complete roster, with no licences until the next read', async () => {
    expect(await db`SELECT oid, assigned_sku_ids FROM directory_roster`).toEqual([{ oid: 'mig-1', assigned_sku_ids: null }])
  })

  it('the read in progress can carry licences from now on', async () => {
    await db`INSERT INTO directory_roster_pending (oid, display_name, assigned_sku_ids) VALUES ('mig-3', 'Three', ${['639dec6b-bb19-468b-871c-c5c441c4b0cb']})`
    expect(await db`SELECT assigned_sku_ids FROM directory_roster_pending WHERE oid = 'mig-3'`).toEqual([
      { assigned_sku_ids: ['639dec6b-bb19-468b-871c-c5c441c4b0cb'] },
    ])
  })
})
