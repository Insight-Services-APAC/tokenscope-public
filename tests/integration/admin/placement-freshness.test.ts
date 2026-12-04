// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import type { PlacementFreshness } from '../../../shared/placement/precedence'

const { default: getFreshness } = await import('../../../server/api/v1/admin/placement-check/freshness.get')

let t: TestDb
let r1 = ''
let platformId = ''
let regionAdminId = ''

function ev(session: Session) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450', 'user-agent': 'vitest' }
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: {} },
    node: {
      req: { method: 'GET', url: '/x', socket: { remoteAddress: '10.0.0.9' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>, statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof getFreshness>[0]
}

const sess = (id: string, role: Session['role']): Session => ({ teammateId: id, email: `${role}@fr.test`, displayName: role, role, regionId: r1, orgPath: 'fr1.u1', issuedAt: new Date().toISOString() })

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [a] = await t.db.insert(schema.region).values({ code: 'fr1', displayName: 'Region One' }).returning()
  r1 = a!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r1, path: 'fr1.u1', code: 'fr1-u1', displayName: 'Unit', unitType: 'bu', isCostOwningUnit: true }).returning()
  const [p] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-fr-platform', email: 'platform-admin@fr.test', role: 'platform-admin', regionId: r1, orgUnitId: o!.id, isActive: false }).returning()
  platformId = p!.id
  const [ra] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-fr-ra', email: 'admin@fr.test', role: 'admin', regionId: r1, orgUnitId: o!.id, isActive: false }).returning()
  regionAdminId = ra!.id
}, 180_000)

afterAll(async () => { await stopTestDb(t) }, 30_000)

describe('GET /api/v1/admin/placement-check/freshness', () => {
  it('reports stale with no read at all', async () => {
    const res = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(res.startedAt).toBeNull()
    expect(res.stale).toBe(true)
    expect(res.staleAfterHours).toBe(48)
  })

  it('reports stale for a five-day-old read and fresh for a recent one', async () => {
    await t.client`INSERT INTO placement_check_cycle (started_by, started_at) VALUES (${platformId}::uuid, now() - interval '5 days')`
    const old = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(old.stale).toBe(true)
    expect(old.startedAt).not.toBeNull()

    await t.client`INSERT INTO placement_check_cycle (started_by, started_at) VALUES (${platformId}::uuid, now() - interval '1 hour')`
    const fresh = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(fresh.stale).toBe(false)
  })

  it('an unfinished recent check is reported as incomplete but is not a stale warning of its own', async () => {
    const [o] = await t.db.select().from(schema.orgUnit).limit(1)
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-fr-unread', email: 'unread@fr.test', role: 'developer', regionId: r1, orgUnitId: o!.id }).returning()
    const started = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(started.remaining).toBe(1)
    expect(started.complete).toBe(false)
    expect(started.stale).toBe(false)
    expect(started.topSet).toBe(false)
    const [cycle] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM placement_check_cycle ORDER BY started_at DESC LIMIT 1`
    await t.client`INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
                   VALUES (${tm!.id}::uuid, now(), ${cycle!.id}::uuid, 'oid', '{}'::jsonb, '[]'::jsonb, 'top-of-chart')`
    const done = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(done).toMatchObject({ remaining: 0, failed: 0, complete: true, stale: false })
  })

  it('reports the roster read as its own fact, apart from the placement check start', async () => {
    await t.client`INSERT INTO directory_roster_read (singleton, read_at, users) VALUES (true, now() - interval '2 hours', 3)
                   ON CONFLICT (singleton) DO UPDATE SET read_at = EXCLUDED.read_at`
    const res = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(res.rosterReadAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(res.rosterReadAt).not.toBe(res.startedAt)
  })

  it('with a top set, stale follows the cadence and the last worker run is reported', async () => {
    await t.client`DELETE FROM placement_evidence`
    await t.client`DELETE FROM placement_check_cycle`
    await t.client`UPDATE org_setup_setting SET top_oid = 'oid-top', top_name = 'Top', read_cadence = 'month'`
    const [cyc] = await t.client<{ id: string }[]>`INSERT INTO placement_check_cycle (started_by, started_at) VALUES (${platformId}::uuid, now() - interval '25 days') RETURNING id::text AS id`
    const [tm] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = 'unread@fr.test'`
    await t.client`INSERT INTO placement_evidence (teammate_id, gathered_at, cycle_id, lookup, attributes, chain, walk_end)
                   VALUES (${tm!.id}::uuid, now(), ${cyc!.id}::uuid, 'oid', '{}'::jsonb, '[]'::jsonb, 'top-of-chart')`
    await t.client`INSERT INTO worker_run (worker_name, started_at, status) VALUES ('placement-check', now() - interval '30 minutes', 'success')`
    const monthly = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(monthly).toMatchObject({ readCadence: 'month', staleAfterHours: 33 * 24, complete: true, stale: false, staleReason: null })
    expect(monthly.lastRunAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    await t.client`UPDATE org_setup_setting SET read_cadence = 'week'`
    const weekly = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(weekly).toMatchObject({ readCadence: 'week', staleAfterHours: 9 * 24, stale: true })
    await t.client`UPDATE org_setup_setting SET read_cadence = 'month'`
    await t.client`DELETE FROM worker_run WHERE worker_name = 'placement-check'`
    await t.client`INSERT INTO worker_run (worker_name, started_at, status) VALUES ('placement-check', now() - interval '3 days', 'success')`
    const quiet = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(quiet).toMatchObject({ stale: true, staleReason: 'worker-quiet' })
    await t.client`DELETE FROM worker_run WHERE worker_name = 'placement-check'`
    await t.client`INSERT INTO worker_run (worker_name, started_at, status, result) VALUES
      ('placement-check', now() - interval '10 minutes', 'skipped', '{"skipped":true,"reason":"disabled-by-admin"}'::jsonb),
      ('placement-check', now() - interval '5 minutes', 'success', '{"skipped":"no-top"}'::jsonb)`
    const onlySkips = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(onlySkips).toMatchObject({ lastRunAt: null, stale: true, staleReason: 'worker-quiet', topSet: true })
    await t.client`UPDATE org_setup_setting SET top_oid = NULL, top_name = NULL`
    const noTop = (await getFreshness(ev(sess(platformId, 'platform-admin')))) as PlacementFreshness
    expect(noTop).toMatchObject({ topSet: false, staleReason: 'cycle-old' })
  })

  it('refuses a region admin, who cannot start a read', async () => {
    await expect(getFreshness(ev(sess(regionAdminId, 'admin')))).rejects.toMatchObject({ statusCode: 403 })
  })
})
