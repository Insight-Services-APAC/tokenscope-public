// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { resolveRegionalScope } from '../../../server/reporting/regional'

let t: TestDb
let regionId = ''
let otherRegionId = ''

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (code, display_name) VALUES ('sk', 'Scope Key'), ('sk2', 'Scope Key 2')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='sk'`
  ;[{ id: otherRegionId }] =
    await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='sk2'`

  const unit = async (path: string, code: string, region: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, 'practice', true)`
  }
  await unit('sk', 'sk-root', regionId)
  await unit('sk.sales', 'sk-sales', regionId)
  await unit('sk.eng', 'sk-eng', regionId)
})

afterAll(async () => {
  await stopTestDb(t)
})

async function scopeKeyFor(orgPath: string, role: string, region: string): Promise<string> {
  return await t.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.user_org_path', ${orgPath}, true)`)
    await tx.execute(sql`SELECT set_config('app.user_region_id', ${region}, true)`)
    await tx.execute(sql`SELECT set_config('app.user_role', ${role}, true)`)
    const scope = await resolveRegionalScope(tx, { role, regionId: region }, { region: null, ou: null })
    return scope.scopeKey
  })
}

describe('scopeKey separates scopes that resolve to different predicates', () => {
  it('two managers in ONE region with different subtrees do not collide', async () => {
    const sales = await scopeKeyFor('sk.sales', 'manager', regionId)
    const eng = await scopeKeyFor('sk.eng', 'manager', regionId)
    expect(sales).not.toBe(eng)
  })

  it('the same manager resolves to a STABLE key, so the cache still hits', async () => {
    const a = await scopeKeyFor('sk.sales', 'manager', regionId)
    const b = await scopeKeyFor('sk.sales', 'manager', regionId)
    expect(a).toBe(b)
  })

  it('a developer and a manager on one subtree do not collide', async () => {
    const dev = await scopeKeyFor('sk.sales', 'developer', regionId)
    const mgr = await scopeKeyFor('sk.sales', 'manager', regionId)
    expect(dev).not.toBe(mgr)
  })

  it('the same subtree path in two regions does not collide', async () => {
    const a = await scopeKeyFor('sk.sales', 'manager', regionId)
    const b = await scopeKeyFor('sk.sales', 'manager', otherRegionId)
    expect(a).not.toBe(b)
  })

  it('carries the org path itself, not just a role and region', async () => {
    const k = await scopeKeyFor('sk.sales', 'manager', regionId)
    expect(k).toContain('sk.sales')
  })
})
