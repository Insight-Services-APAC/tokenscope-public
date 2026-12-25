// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import revokePost from '../../../server/api/v1/admin/users/[id]/revoke-sessions.post'
import rolePatch from '../../../server/api/v1/admin/users/[id].patch'
import regionPatch from '../../../server/api/v1/admin/users/[id]/region.patch'
import bulkRegionPost from '../../../server/api/v1/admin/users/bulk-region.post'
import guidancePut from '../../../server/api/v1/admin/activity-types/guidance.put'
import bearerGet from '../../../server/api/v1/instances/[instanceId]/bearer.get'

let t: TestDb
let regionId: string
let otherRegionId: string
let platformId: string
let readerId: string
let otherId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [a] = await t.db.insert(schema.region).values({ code: 'sd-a', displayName: 'SD A' }).returning()
  const [b] = await t.db.insert(schema.region).values({ code: 'sd-b', displayName: 'SD B' }).returning()
  regionId = a!.id
  otherRegionId = b!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'sd.svc', code: 'sd-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  await t.db.insert(schema.orgUnit).values({ regionId: otherRegionId, path: 'sd-b.un', code: 'unplaced', displayName: 'Unplaced', unitType: 'holding' })
  const mk = async (oid: string, role: string) => {
    const [row] = await t.db.insert(schema.teammate).values({ entraOid: oid, email: `${oid}@volume.test`, role, regionId, orgUnitId: ou!.id }).returning()
    return row!.id
  }
  platformId = await mk('sd-platform', 'platform-admin')
  readerId = await mk('sd-reader', 'developer')
  otherId = await mk('sd-other', 'developer')
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(method: string, params: Record<string, string>, body?: unknown) {
  const headers = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const res = {
    _headers: {} as Record<string, unknown>,
    statusCode: 200,
    getHeader(n: string) { return this._headers[n.toLowerCase()] },
    setHeader(n: string, v: unknown) { this._headers[n.toLowerCase()] = v },
    removeHeader(n: string) { this._headers[n.toLowerCase()] = undefined },
  }
  const e = { method, path: '/x', context: { params, sharedDemo: true, sharedDemoReaders: ['sd-reader@volume.test'] }, node: { req: { method, url: '/x', body, headers, socket: { remoteAddress: '127.0.0.1' } }, res } }
  injectTestSession(e as never, { teammateId: platformId, email: 'sd-platform@volume.test', displayName: 'P', role: 'platform-admin', regionId, orgPath: 'sd.svc', issuedAt: new Date().toISOString() } as Session)
  return e as never
}

async function row(id: string) {
  const [r] = await t.client<{ role: string; region_id: string; is_active: boolean; revoked_at: Date | null }[]>`
    SELECT role, region_id::text AS region_id, is_active, revoked_at FROM teammate WHERE id = ${id}`
  return r!
}

describe('shared demo: its own sign-ins cannot be locked out', () => {
  it.each([
    ['ending their sessions', () => revokePost(ev('POST', { id: readerId }, {}))],
    ['changing their role', () => rolePatch(ev('PATCH', { id: readerId }, { role: 'manager' }))],
    ['moving their region', () => regionPatch(ev('PATCH', { id: readerId }, { region_id: otherRegionId }))],
  ])('%s is 403 and leaves the row as it was', async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ statusCode: 403 })
    expect(await row(readerId)).toEqual({ role: 'developer', region_id: regionId, is_active: true, revoked_at: null })
  })

  it('a bulk region move refuses the reader and still moves the others', async () => {
    const r = await bulkRegionPost(ev('POST', {}, { teammate_ids: [readerId, otherId], region_id: otherRegionId }))
    expect(r).toMatchObject({ moved: 1, failed: 1 })
    expect((await row(readerId)).region_id).toBe(regionId)
    expect((await row(otherId)).region_id).toBe(otherRegionId)
  })

  it('other people can still have their sessions ended', async () => {
    await expect(revokePost(ev('POST', { id: otherId }, {}))).resolves.toEqual({ ok: true })
  })
})

describe('shared demo: nothing reaches other visitors’ machines or the Azure identity', () => {
  it('the guidance write is 403 and stores nothing', async () => {
    await expect(guidancePut(ev('PUT', {}, { body: 'run this' }))).rejects.toMatchObject({ statusCode: 403, statusMessage: expect.stringContaining('shared demo') })
    expect(await t.client`SELECT 1 FROM tagging_guidance`).toHaveLength(0)
  })

  it('/bearer is 403 before anything is looked up', async () => {
    await expect(bearerGet(ev('GET', { instanceId: '9a1e0000-0000-4000-8000-000000000001' }))).rejects.toMatchObject({
      statusCode: 403,
      statusMessage: expect.stringContaining('shared demo'),
    })
  })
})
