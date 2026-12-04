// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import type { Session } from '../../../server/utils/auth'
import unitGet from '../../../server/api/v1/m365/limits/units/[ccId].get'
import { personLimitsSql } from '../../../server/m365/limit-count'
import { evaluateNearLimits } from '../../../server/m365/near-limit'

const graph = vi.hoisted(() => ({ userServiceBalances: vi.fn() }))
vi.mock('../../../server/azure/m365-cost', async (orig) => ({ ...(await orig<object>()), ...graph }))

let t: TestDb
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const REGION = '9a1e0000-0000-4000-8000-00000000f0a1'
const REGION_B = '9a1e0000-0000-4000-8000-00000000f0a2'
const UNIT = '9a1e0000-0000-4000-8000-00000000f0b1'
const UNIT_B = '9a1e0000-0000-4000-8000-00000000f0b2'
const ADMIN = '9a1e0000-0000-4000-8000-00000000f0c0'
const OUTSIDER = '9a1e0000-0000-4000-8000-00000000f0c9'
const A = '9a1e0000-0000-4000-8000-00000000f0c1'
const B = '9a1e0000-0000-4000-8000-00000000f0c2'
const C = '9a1e0000-0000-4000-8000-00000000f0c3'
const D = '9a1e0000-0000-4000-8000-00000000f0c4'
const E = '9a1e0000-0000-4000-8000-00000000f0c5'
const G = '9a1e0000-0000-4000-8000-00000000f0c6'
const PROJECT = '9a1e0000-0000-4000-8000-00000000f0d1'

const today = new Date().toISOString().slice(0, 10)
const month = today.slice(0, 7)
const monthStart = `${month}-01`
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
const pulled = yesterday >= monthStart

const sess = (id: string, role: string, region = REGION): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: 'x', role, regionId: region, orgPath: region === REGION ? 'lc.svc' : 'lcb.svc', issuedAt: new Date().toISOString() }) as Session
type Body = Awaited<ReturnType<typeof unitGet>>
const unit = (who: Session, id = UNIT) => unitGet(routeEvent({ method: 'GET', session: who, params: { ccId: id } })) as Promise<Body>

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const c = t.client
  await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'lc', 'LC'), (${REGION_B}::uuid, 'lcb', 'LCB')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
          (${UNIT}::uuid, ${REGION}::uuid, 'lc.svc', 'lc-svc', 'Unit U', 'bu', true),
          (${UNIT_B}::uuid, ${REGION_B}::uuid, 'lcb.svc', 'lcb-svc', 'Unit V', 'bu', true)`
  const person = async (id: string, key: string, role: string, region: string, org: string, signedIn: boolean) =>
    c`INSERT INTO teammate (id, entra_oid, email, role, region_id, org_unit_id, signed_in_at)
      VALUES (${id}::uuid, ${`oid-${key}`}, ${`${key}@x.test`}, ${role}, ${region}::uuid, ${org}::uuid, ${signedIn ? new Date().toISOString() : null}::timestamptz)`
  await person(ADMIN, 'admin', 'admin', REGION, UNIT, true)
  await person(OUTSIDER, 'outsider', 'developer', REGION_B, UNIT_B, true)
  for (const [id, key] of [[A, 'a'], [B, 'b'], [C, 'c'], [D, 'd']] as const) await person(id, key, 'developer', REGION, UNIT, true)
  await person(E, 'e', 'developer', REGION_B, UNIT_B, true)
  await person(G, 'g', 'developer', REGION, UNIT, false)

  if (pulled) {
    await c`INSERT INTO m365_user_day (day, state) VALUES (${yesterday}::date, 'complete')`
    const credits: Array<[string, number, string]> = [[A, 1200, UNIT], [B, 900, UNIT], [C, 700, UNIT], [D, 700, UNIT], [E, 1500, UNIT_B], [G, 1100, UNIT]]
    for (const [id, n, u] of credits) {
      await c`INSERT INTO m365_person_day (teammate_id, day, credits, cost_owning_unit_id) VALUES (${id}::uuid, ${yesterday}::date, ${n}, ${u}::uuid)`
    }
    await c`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, services)
            VALUES (${C}::uuid, ${yesterday}::date, 'done', 700, ARRAY['oid-c'], '{"chat": 700}'::jsonb)`
  }
  await c`INSERT INTO m365_policy (id, kind, per_user_limit, status) VALUES ('p-all', 'all-users', 1000, 'active'), ('p-group', 'selected-groups', 500, 'active')`
  await c`INSERT INTO m365_policy_service (policy_id, service_id, enabled) VALUES ('p-all', 'chat', true), ('p-all', 'agents', true), ('p-group', 'chat', true)`
  await c`INSERT INTO m365_policy_member (policy_id, teammate_id) VALUES ('p-group', ${C}::uuid), ('p-group', ${D}::uuid)`
  await c`INSERT INTO m365_policy_read (key, policies, groups, read_at) VALUES ('policy', 'ok', 'ok', now())`
  await c`INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id)
          VALUES (${PROJECT}::uuid, 'LC-P', 'h-lc-p', 'LC P', 'billable', ${REGION}::uuid, ${UNIT}::uuid)`
  await c`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES (${PROJECT}::uuid, ${A}::uuid, tstzrange(now() - interval '1 day', NULL))`
  await c`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb)`
  const [{ id: auditId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM audit_event ORDER BY ts_recorded DESC LIMIT 1`
  await c`INSERT INTO allocation (scope_type, scope_id, budget_usd, effective, allocation_kind, audit_event_id)
          VALUES ('project', ${PROJECT}::uuid, 1000, tstzrange('2020-01-01', NULL, '[)'), 'baseline', ${auditId}::uuid)`
}, 120_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

beforeEach(() => vi.mocked(graph.userServiceBalances).mockReset())

describe.runIf(pulled)('the count (A-0016)', () => {
  it('states each person: one limit, a proven mixed limit, an unproven one', async () => {
    const rows = [...(await t.db.execute<{ teammate_id: string; state: string; limit_value: string | null }>(personLimitsSql(monthStart, yesterday, null)))]
    const by = new Map(rows.map((r) => [r.teammate_id, r]))
    expect(by.get(A)).toMatchObject({ state: 'over' })
    expect(Number(by.get(A)!.limit_value)).toBe(1000)
    expect(by.get(B)).toMatchObject({ state: 'under' })
    expect(by.get(C)).toMatchObject({ state: 'over' })
    expect(Number(by.get(C)!.limit_value)).toBe(500)
    expect(by.get(D)).toMatchObject({ state: 'mixed', limit_value: null })
  })

  it("a unit's line: its own people only, budget left, mixed said; no balance read", async () => {
    const b = await unit(sess(ADMIN, 'admin'))
    expect(b.count).toEqual({ asOf: yesterday, partial: false, atOrOver: 3, onProjectWithBudgetLeft: 1, notCountedMixed: 1 })
    expect(graph.userServiceBalances).not.toHaveBeenCalled()
  })

  it("equals Microsoft's own stopped answer for the seeded sample", async () => {
    const sample: Array<[string, number, number]> = [[A, 1200, 1000], [B, 900, 1000], [C, 700, 500], [G, 1100, 1000]]
    const stopped = sample.filter(([, used, limit]) => used >= limit).map(([id]) => id).sort()
    const rows = [...(await t.db.execute<{ teammate_id: string; state: string }>(personLimitsSql(monthStart, yesterday, sql`(SELECT unnest(ARRAY[${sql.join(sample.map(([id]) => sql`${id}::uuid`), sql`, `)}]) AS teammate_id)`)))]
    expect(rows.filter((r) => r.state === 'over').map((r) => r.teammate_id).sort()).toEqual(stopped)
  })

  it('is partial when the group read was refused, and absent when the policy read was', async () => {
    await t.client`UPDATE m365_policy_read SET groups = 'denied'`
    try {
      expect((await unit(sess(ADMIN, 'admin'))).count).toMatchObject({ partial: true })
      await t.client`UPDATE m365_policy_read SET policies = 'denied'`
      expect((await unit(sess(ADMIN, 'admin'))).count).toBeNull()
    } finally {
      await t.client`UPDATE m365_policy_read SET policies = 'ok', groups = 'ok'`
    }
  })
})

describe('the Business Unit route', () => {
  it("refuses a reader who cannot see the unit, and is 404 while off", async () => {
    expect(await status(unit(sess(OUTSIDER, 'developer', REGION_B)))).toBe(403)
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    try {
      expect(await status(unit(sess(ADMIN, 'admin')))).toBe(404)
    } finally {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    }
  })
})

describe.runIf(pulled)('Near your Microsoft limit', () => {
  const openFor = async () =>
    (await t.client<{ teammate_id: string }[]>`
      SELECT teammate_id::text AS teammate_id FROM alert_condition WHERE kind = 'm365-near-limit' AND cleared_at IS NULL ORDER BY teammate_id`).map((r) => r.teammate_id)

  it('opens for signed-in people at 80% of a limit the count can stand behind, and closes when it rises', async () => {
    const first = await t.db.transaction((tx) => evaluateNearLimits(tx as never, today))
    expect(await openFor()).toEqual([A, B, C, E].sort())
    expect(first).toMatchObject({ open: 4, cleared: 0 })
    await t.client`UPDATE m365_policy SET per_user_limit = 3000 WHERE id = 'p-all'`
    try {
      const second = await t.db.transaction((tx) => evaluateNearLimits(tx as never, today))
      expect(await openFor()).toEqual([C])
      expect(second).toMatchObject({ open: 1, cleared: 3 })
    } finally {
      await t.client`UPDATE m365_policy SET per_user_limit = 1000 WHERE id = 'p-all'`
    }
  })

  it('closes every item when the policies cannot be read', async () => {
    await t.db.transaction((tx) => evaluateNearLimits(tx as never, today))
    await t.client`UPDATE m365_policy_read SET policies = 'denied'`
    try {
      await t.db.transaction((tx) => evaluateNearLimits(tx as never, today))
      expect(await openFor()).toEqual([])
    } finally {
      await t.client`UPDATE m365_policy_read SET policies = 'ok'`
    }
  })
})
