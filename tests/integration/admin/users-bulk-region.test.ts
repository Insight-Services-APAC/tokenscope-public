// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import bulkRegionHandler from '../../../server/api/v1/admin/users/bulk-region.post'
import bulkPlaceHandler from '../../../server/api/v1/admin/users/bulk-place.post'
import usersHandler from '../../../server/api/v1/admin/users/index.get'
import { REGION_AUDIT_EVENT } from '../../../server/reconciliation/placement-manual'

let t: TestDb
let regionA = ''
let regionB = ''
let regionC = ''
let buA1 = ''
let buA2 = ''
let buB1 = ''
let projectId = ''
let instanceId = ''

const PA_ADMIN = '9a1e0000-0000-4000-8000-0000000000b1'
const B_ADMIN = '9a1e0000-0000-4000-8000-0000000000b2'
const ORG_ADMIN = '9a1e0000-0000-4000-8000-0000000000b3'
const ANN = '9a1e0000-0000-4000-8000-0000000000b4'
const BEN = '9a1e0000-0000-4000-8000-0000000000b5'
const CARA = '9a1e0000-0000-4000-8000-0000000000b6'
const PROVISIONAL = '9a1e0000-0000-4000-8000-0000000000b7'
const UNKNOWN = '9a1e0000-0000-4000-8000-0000000000b8'
const NEVER = '9a1e0000-0000-4000-8000-0000000000b9'

function post(session: Session, body: unknown) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'POST',
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method: 'POST',
        url: '/x',
        body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as never
}

function get(session: Session, query: Record<string, string>) {
  const qs = `?${new URLSearchParams(query).toString()}`
  const e = {
    path: `/api/v1/admin/users${qs}`,
    node: {
      req: {
        method: 'GET',
        url: `/api/v1/admin/users${qs}`,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) {
          return this._headers[n.toLowerCase()]
        },
        setHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        removeHeader(n: string) {
          this._headers[n.toLowerCase()] = ''
        },
        appendHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as never
}

const orgAdmin = (): Session =>
  ({ teammateId: ORG_ADMIN, email: 'ub-org@x.test', displayName: 'Org', role: 'platform-admin', regionId: regionA, orgPath: 'ub_a' }) as Session
const adminA = (): Session =>
  ({ teammateId: PA_ADMIN, email: 'ub-a@x.test', displayName: 'Admin A', role: 'admin', regionId: regionA, orgPath: 'ub_a' }) as Session
const adminB = (): Session =>
  ({ teammateId: B_ADMIN, email: 'ub-b@x.test', displayName: 'Admin B', role: 'admin', regionId: regionB, orgPath: 'ub_b' }) as Session

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const region = async (code: string) => {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES (${code}, ${code.toUpperCase()}) RETURNING id::text AS id`
    return r!.id
  }
  regionA = await region('ub-a')
  regionB = await region('ub-b')
  regionC = await region('ub-c')
  const unit = async (rid: string, path: string) => {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${rid}::uuid, ${path}::ltree, ${path}, ${path}, 'bu', true) RETURNING id::text AS id`
    return r!.id
  }
  buA1 = await unit(regionA, 'ub_a1')
  buA2 = await unit(regionA, 'ub_a2')
  buB1 = await unit(regionB, 'ub_b1')
  const person = (id: string, oid: string, rid: string, ou: string, role = 'developer', provisional = false) =>
    t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active, role, provisional)
      VALUES (${id}::uuid, ${oid}, ${oid + '@x.test'}, ${oid}, ${rid}::uuid, ${ou}::uuid, true, ${role}, ${provisional})`
  await person(ORG_ADMIN, 'oid-ub-org', regionA, buA1, 'platform-admin')
  await person(PA_ADMIN, 'oid-ub-a', regionA, buA1, 'admin')
  await person(B_ADMIN, 'oid-ub-b', regionB, buB1, 'admin')
  await person(ANN, 'oid-ub-ann', regionA, buA1)
  await person(BEN, 'oid-ub-ben', regionA, buA1)
  await person(CARA, 'oid-ub-cara', regionB, buB1)
  await person(NEVER, 'oid-ub-never', regionA, buA1)
  await person(PROVISIONAL, 'oid-ub-prov', regionA, buA1, 'developer', true)
  ;[{ id: projectId }] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('UB1', 'hub1', 'UB1', 'internal', ${regionA}::uuid, ${buA1}::uuid) RETURNING id::text AS id`
  ;[{ id: instanceId }] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p', ${ANN}::uuid, 'claude-code', ${regionA}::uuid, ${buA1}::uuid, 'h', 'P')
    RETURNING instance_id::text AS id`
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`UPDATE teammate SET region_id = ${regionA}::uuid, org_unit_id = ${buA1}::uuid WHERE id IN (${ANN}::uuid, ${BEN}::uuid)`
  await t.client.begin(async (tx) => {
    await tx`ALTER TABLE audit_event DISABLE TRIGGER audit_event_no_update`
    await tx`DELETE FROM audit_event WHERE event_type = ${REGION_AUDIT_EVENT}`
    await tx`ALTER TABLE audit_event ENABLE TRIGGER audit_event_no_update`
  })
})

async function regionOf(id: string) {
  const [r] = await t.client<{ rid: string }[]>`SELECT region_id::text AS rid FROM teammate WHERE id = ${id}::uuid`
  return r!.rid
}

describe('POST /admin/users/bulk-region', () => {
  it('a platform-admin moves several people; every audit row carries the same batch id', async () => {
    const res = (await bulkRegionHandler(post(orgAdmin(), { teammate_ids: [ANN, BEN], region_id: regionC }))) as {
      batch_id: string
      region_id: string
      moved: number
      noop: number
      failed: number
      results: { teammate_id: string; status: string }[]
    }
    expect(res).toMatchObject({ region_id: regionC, moved: 2, noop: 0, failed: 0 })
    expect(await regionOf(ANN)).toBe(regionC)
    expect(await regionOf(BEN)).toBe(regionC)

    const audits = await t.client<{ subject_id: string; payload: Record<string, unknown> }[]>`
      SELECT subject_id::text AS subject_id, payload FROM audit_event WHERE event_type = ${REGION_AUDIT_EVENT}`
    expect(audits).toHaveLength(2)
    expect(new Set(audits.map((a) => a.payload.batchId))).toEqual(new Set([res.batch_id]))
    expect(audits.map((a) => a.subject_id).sort()).toEqual([ANN, BEN].sort())
    for (const a of audits) expect(a.payload).toMatchObject({ newRegionId: regionC, sessionsRevoked: true })
  })

  it('lands them unplaced in the new region', async () => {
    await bulkRegionHandler(post(orgAdmin(), { teammate_ids: [ANN], region_id: regionC }))
    const [row] = await t.client<{ region_id: string; org_unit_region: string }[]>`
      SELECT t.region_id::text AS region_id, ou.region_id::text AS org_unit_region
      FROM teammate t JOIN org_unit ou ON ou.id = t.org_unit_id WHERE t.id = ${ANN}::uuid`
    expect(row!.org_unit_region).toBe(regionC)
  })

  it('a person already in that region is a noop and writes no audit row', async () => {
    const res = (await bulkRegionHandler(post(orgAdmin(), { teammate_ids: [ANN], region_id: regionA }))) as {
      moved: number
      noop: number
    }
    expect(res).toMatchObject({ moved: 0, noop: 1 })
    expect(await regionOf(ANN)).toBe(regionA)
    const [n] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM audit_event WHERE event_type = ${REGION_AUDIT_EVENT}`
    expect(n!.n).toBe('0')
  })

  it('a region admin is refused, and nobody moves', async () => {
    await expect(bulkRegionHandler(post(adminA(), { teammate_ids: [ANN], region_id: regionC }))).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(await regionOf(ANN)).toBe(regionA)
  })

  it('a provisional or unknown person is reported as failed without stopping the others', async () => {
    const res = (await bulkRegionHandler(
      post(orgAdmin(), { teammate_ids: [ANN, PROVISIONAL, UNKNOWN, BEN], region_id: regionC }),
    )) as { moved: number; failed: number; results: { teammate_id: string; status: string; status_code?: number; reason?: string }[] }
    expect(res).toMatchObject({ moved: 2, failed: 2 })
    const by = Object.fromEntries(res.results.map((r) => [r.teammate_id, r]))
    expect(by[ANN]!.status).toBe('moved')
    expect(by[BEN]!.status).toBe('moved')
    expect(by[PROVISIONAL]).toMatchObject({ status: 'failed', status_code: 422 })
    expect(by[PROVISIONAL]!.reason).toBeTruthy()
    expect(by[UNKNOWN]).toMatchObject({ status: 'failed', status_code: 404 })
    expect(await regionOf(ANN)).toBe(regionC)
    expect(await regionOf(BEN)).toBe(regionC)
    expect(await regionOf(PROVISIONAL)).toBe(regionA)
  })

  it('refuses an unknown region before moving anyone', async () => {
    await expect(
      bulkRegionHandler(post(orgAdmin(), { teammate_ids: [ANN], region_id: '9a1e0000-0000-4000-8000-0000000000ff' })),
    ).rejects.toMatchObject({ statusCode: 422 })
    expect(await regionOf(ANN)).toBe(regionA)
  })

  it('refuses an empty list, a list over 200 and a body that is not uuids', async () => {
    await expect(bulkRegionHandler(post(orgAdmin(), { teammate_ids: [], region_id: regionC }))).rejects.toMatchObject({ statusCode: 400 })
    const many = Array.from({ length: 201 }, (_, i) => `9a1e0000-0000-4000-8000-${String(i + 5000).padStart(12, '0')}`)
    await expect(bulkRegionHandler(post(orgAdmin(), { teammate_ids: many, region_id: regionC }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(bulkRegionHandler(post(orgAdmin(), { teammate_ids: ['nope'], region_id: regionC }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a repeated id moves once', async () => {
    const res = (await bulkRegionHandler(post(orgAdmin(), { teammate_ids: [ANN, ANN], region_id: regionC }))) as {
      moved: number
      results: unknown[]
    }
    expect(res.moved).toBe(1)
    expect(res.results).toHaveLength(1)
  })
})

describe('POST /admin/users/bulk-place with a second region', () => {
  it('region B admin cannot place region A people: reported failed, nothing moves', async () => {
    const res = (await bulkPlaceHandler(post(adminB(), { teammate_ids: [ANN], org_unit_id: buB1 }))) as {
      placed: number
      failed: number
      results: { status: string; status_code?: number }[]
    }
    expect(res).toMatchObject({ placed: 0, failed: 1 })
    expect([403, 404, 422]).toContain(res.results[0]!.status_code)
    const [r] = await t.client<{ ou: string }[]>`SELECT org_unit_id::text AS ou FROM teammate WHERE id = ${ANN}::uuid`
    expect(r!.ou).toBe(buA1)
  })

  it('region B admin cannot aim at a region A Business Unit at all', async () => {
    await expect(bulkPlaceHandler(post(adminB(), { teammate_ids: [CARA], org_unit_id: buA2 }))).rejects.toMatchObject({
      statusCode: 403,
    })
  })

  it('region A admin still places their own people', async () => {
    const res = (await bulkPlaceHandler(post(adminA(), { teammate_ids: [ANN, BEN], org_unit_id: buA2 }))) as {
      placed: number
      failed: number
    }
    expect(res).toMatchObject({ placed: 2, failed: 0 })
  })
})

describe('GET /admin/users', () => {
  it('returns the region name and the last time each person used TokenScope, Never as null', async () => {
    await t.client`DELETE FROM attribution_record`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES
        (${instanceId}::uuid, ${ANN}::uuid, ${regionA}::uuid, ${buA1}::uuid, ${buA1}::uuid, ${projectId}::uuid,
         'claude-code', 'claude-sonnet-4-6', 'input', 10, '1.000000', 'tier-1', 'estimated', '2026-11-10T01:02:03Z', 'ub-s1'),
        (${instanceId}::uuid, ${ANN}::uuid, ${regionA}::uuid, ${buA1}::uuid, ${buA1}::uuid, ${projectId}::uuid,
         'claude-code', 'claude-sonnet-4-6', 'input', 10, '1.000000', 'tier-1', 'estimated', '2026-11-20T03:04:05Z', 'ub-s2')`
    await t.client`DELETE FROM usage_session_daily`
    await t.client`INSERT INTO usage_session_daily
        (teammate_id, session_key, day, tool, project_id, cost_usd, tokens, record_count, first_event, last_event, instance_id)
      VALUES
        (${ANN}::uuid, 'ub-s1', '2026-11-10', 'claude-code', ${projectId}::uuid, '1.000000', 10, 1, '2026-11-10T01:02:03Z', '2026-11-10T01:02:03Z', ${instanceId}),
        (${ANN}::uuid, 'ub-s2', '2026-11-20', 'claude-code', ${projectId}::uuid, '1.000000', 10, 1, '2026-11-20T03:04:05Z', '2026-11-20T03:04:05Z', ${instanceId})`
    const res = (await usersHandler(get(adminA(), { region: regionA, limit: '25' }))) as {
      users: { id: string; regionName: string; lastUsedAt: string | null }[]
      total: number
      limit: number
    }
    expect(res.limit).toBe(25)
    const by = Object.fromEntries(res.users.map((u) => [u.id, u]))
    expect(by[ANN]!.lastUsedAt).toBe('2026-11-20T03:04:05Z')
    expect(by[NEVER]!.lastUsedAt).toBeNull()
    expect(by[ANN]!.regionName).toBe('UB-A')
  })

  it('defaults to a page of 25', async () => {
    const res = (await usersHandler(get(adminA(), { region: regionA }))) as { limit: number }
    expect(res.limit).toBe(25)
  })

  it('region B admin is refused region A, and sees only region B people in their own', async () => {
    await expect(usersHandler(get(adminB(), { region: regionA }))).rejects.toMatchObject({ statusCode: 403 })
    const own = (await usersHandler(get(adminB(), { region: regionB }))) as { users: { id: string }[] }
    expect(own.users.map((u) => u.id)).toContain(CARA)
    expect(own.users.map((u) => u.id)).not.toContain(ANN)
  })
})
