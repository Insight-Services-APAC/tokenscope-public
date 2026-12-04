// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { PROVIDER_LANE_DB_OBJECTS } from '../../../server/usage/provider-lane-readers'


let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('database objects that read the provider lane', () => {
  it('every view and function that names it is listed in the reader table', async () => {
    const views = await t.client<{ name: string }[]>`
      SELECT DISTINCT c.relname AS name
        FROM pg_depend d
        JOIN pg_rewrite r ON r.oid = d.objid
        JOIN pg_class c ON c.oid = r.ev_class
        JOIN pg_class src ON src.oid = d.refobjid
       WHERE d.classid = 'pg_rewrite'::regclass
         AND (src.relname = 'provider_usage_fact' OR src.relname = 'v_provider_usage_fact_current'
              OR src.relname LIKE 'provider_usage_fact\\_%')
         AND c.relname NOT LIKE 'provider_usage_fact%'`
    const fns = await t.client<{ name: string }[]>`
      SELECT p.proname AS name
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosrc ~ '\\m(provider_usage_fact|v_provider_usage_fact_current)\\M'`
    const found = [...views, ...fns].map((r) => r.name).sort()
    const missing = found.filter((n) => !PROVIDER_LANE_DB_OBJECTS.includes(n))
    expect(missing, 'add each to PROVIDER_LANE_DB_OBJECTS, with the reader that owns it').toEqual([])
  })

  it('every listed object still exists', async () => {
    const rows = await t.client<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_class c WHERE c.relname = ANY(${[...PROVIDER_LANE_DB_OBJECTS]}::text[])
      UNION SELECT p.proname FROM pg_proc p WHERE p.proname = ANY(${[...PROVIDER_LANE_DB_OBJECTS]}::text[])`
    const have = new Set(rows.map((r) => r.name))
    expect([...PROVIDER_LANE_DB_OBJECTS].filter((n) => !have.has(n))).toEqual([])
  })
})
