// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import byCode from '../../../server/api/v1/admin/regions/by-code/[code].get'

const REGION_A = '9a1e0000-0000-4000-8000-0000000000a1'
const REGION_B = '9a1e0000-0000-4000-8000-0000000000b1'
const OU_A = '9a1e0000-0000-4000-8000-0000000000a2'
const OU_B = '9a1e0000-0000-4000-8000-0000000000b2'
const TM_PA = '9a1e0000-0000-4000-8000-0000000000c1'
const TM_ADMIN_A = '9a1e0000-0000-4000-8000-0000000000c2'
const TM_ADMIN_B = '9a1e0000-0000-4000-8000-0000000000c3'
const TM_READER = '9a1e0000-0000-4000-8000-0000000000c4'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'rbc-test-padded-to-thirty-two-characters'
  process.env.NUXT_HMAC_SESSION_KEY = 'rbc-test-hmac-key-padded-well-beyond-32-chars'
  await t.db.insert(schema.region).values([
    { id: REGION_A, code: 'rbc-a', displayName: 'Region A' },
    { id: REGION_B, code: 'rbc-b', displayName: 'Region B' },
  ])
  await t.db.insert(schema.orgUnit).values([
    { id: OU_A, regionId: REGION_A, path: 'rbca.svc', code: 'rbca-svc', displayName: 'A Svc', unitType: 'bu', isCostOwningUnit: true },
    { id: OU_B, regionId: REGION_B, path: 'rbcb.svc', code: 'rbcb-svc', displayName: 'B Svc', unitType: 'bu', isCostOwningUnit: true },
  ])
  await t.db.insert(schema.teammate).values([
    { id: TM_PA, entraOid: 'rbc-oid-pa', email: 'rbc-pa@example.com', displayName: 'PA', role: 'platform-admin', regionId: REGION_A, orgUnitId: OU_A },
    { id: TM_ADMIN_A, entraOid: 'rbc-oid-aa', email: 'rbc-aa@example.com', displayName: 'Admin A', role: 'admin', regionId: REGION_A, orgUnitId: OU_A },
    { id: TM_ADMIN_B, entraOid: 'rbc-oid-ab', email: 'rbc-ab@example.com', displayName: 'Admin B', role: 'admin', regionId: REGION_B, orgUnitId: OU_B },
    { id: TM_READER, entraOid: 'rbc-oid-rd', email: 'rbc-rd@example.com', displayName: 'Reader', role: 'developer', regionId: REGION_A, orgUnitId: OU_A },
  ])
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(code: string, session: Session) {
  const e = {
    method: 'GET',
    path: `/api/v1/admin/regions/by-code/${code}`,
    context: { params: { code } },
    node: {
      req: {
        method: 'GET',
        url: '/x',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:3450', origin: 'http://localhost:3450' },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const sess = (teammateId: string, role: Session['role'], regionId: string, orgPath: string): Session =>
  ({ teammateId, email: 'x@example.com', displayName: 'X', role, regionId, orgPath }) as Session

type Found = { id: string; code: string; display_name: string }
const call = (code: string, s: Session) => (byCode as unknown as (e: unknown) => Promise<Found>)(ev(code, s))

describe('GET /admin/regions/by-code/:code', () => {
  it('a platform admin resolves any region by its code', async () => {
    const out = await call('rbc-b', sess(TM_PA, 'platform-admin', REGION_A, 'rbca.svc'))
    expect(out).toEqual({ id: REGION_B, code: 'rbc-b', display_name: 'Region B' })
  })

  it('a region admin resolves their own region by code', async () => {
    const out = await call('rbc-a', sess(TM_ADMIN_A, 'admin', REGION_A, 'rbca.svc'))
    expect(out.id).toBe(REGION_A)
  })

  it('a region admin asking for another region gets 404, the same as a code that does not exist', async () => {
    const s = sess(TM_ADMIN_A, 'admin', REGION_A, 'rbca.svc')
    await expect(call('rbc-b', s)).rejects.toMatchObject({ statusCode: 404 })
    await expect(call('rbc-nope', s)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('the other region admin is scoped the same way in reverse', async () => {
    const s = sess(TM_ADMIN_B, 'admin', REGION_B, 'rbcb.svc')
    expect((await call('rbc-b', s)).id).toBe(REGION_B)
    await expect(call('rbc-a', s)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a non-admin is refused', async () => {
    await expect(call('rbc-a', sess(TM_READER, 'developer', REGION_A, 'rbca.svc'))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a malformed code is a 404 and never reaches a query', async () => {
    const s = sess(TM_PA, 'platform-admin', REGION_A, 'rbca.svc')
    await expect(call("a' or '1'='1", s)).rejects.toMatchObject({ statusCode: 404 })
    await expect(call('__unassigned__', s)).rejects.toMatchObject({ statusCode: 404 })
  })
})
