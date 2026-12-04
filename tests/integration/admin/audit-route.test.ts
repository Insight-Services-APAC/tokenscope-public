// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import auditHandler from '../../../server/api/v1/admin/audit/index.get'
import facetsHandler from '../../../server/api/v1/admin/audit/facets.get'


let t: TestDb
let regionA: string
let regionB: string

const ADMIN_A = '9a1e0000-0000-4000-8000-0000000840a1'
const DEV_A = '9a1e0000-0000-4000-8000-0000000840a2'
const ADMIN_B = '9a1e0000-0000-4000-8000-0000000840b1'
const DEV_B = '9a1e0000-0000-4000-8000-0000000840b2'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [ra] = await t.db.insert(schema.region).values({ code: 'aud-a', displayName: 'AUD A' }).returning()
  regionA = ra!.id
  const [rb] = await t.db.insert(schema.region).values({ code: 'aud-b', displayName: 'AUD B' }).returning()
  regionB = rb!.id
  const [oa] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: regionA, path: 'aud.a', code: 'aud-a-unit', displayName: 'Unit A', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const [ob] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: regionB, path: 'aud.b', code: 'aud-b-unit', displayName: 'Unit B', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  await t.db.insert(schema.teammate).values([
    { id: ADMIN_A, entraOid: 'oid-aud-a', email: 'admin-a@aud.test', displayName: 'Admin A', role: 'admin', regionId: regionA, orgUnitId: oa!.id },
    { id: DEV_A, entraOid: 'oid-aud-da', email: 'dev-a@aud.test', displayName: 'Dev A', role: 'developer', regionId: regionA, orgUnitId: oa!.id },
    { id: ADMIN_B, entraOid: 'oid-aud-b', email: 'admin-b@aud.test', displayName: 'Admin B', role: 'admin', regionId: regionB, orgUnitId: ob!.id },
    { id: DEV_B, entraOid: 'oid-aud-db', email: 'dev-b@aud.test', displayName: 'Dev B', role: 'developer', regionId: regionB, orgUnitId: ob!.id },
  ])
  await t.db.insert(schema.auditEvent).values([
    {
      eventType: 'teammate-role-changed', actorTeammateId: ADMIN_A, actorSystem: 'read-joiner',
      subjectKind: 'teammate', subjectId: DEV_A,
      payload: { previousRole: 'developer', newRole: 'manager', apiKey: 'sk-should-never-appear' },
    },
    {
      eventType: 'attribution-org-unclassified', actorTeammateId: DEV_A, actorSystem: 'read-joiner',
      subjectKind: 'session', subjectId: '9a1e0000-0000-4000-8000-0000000840c1', payload: { organization_id: 'org-1' },
    },
    {
      eventType: 'teammate-role-changed', actorTeammateId: ADMIN_B, actorSystem: 'admin-ui',
      subjectKind: 'teammate', subjectId: DEV_B, payload: { previousRole: 'developer', newRole: 'manager' },
    },
    {
      eventType: 'attribution-org-unclassified', actorTeammateId: DEV_B, actorSystem: 'read-joiner',
      subjectKind: 'session', subjectId: '9a1e0000-0000-4000-8000-0000000840c2', payload: { organization_id: 'org-2' },
    },
    {
      eventType: 'brand-new-thing-happened', actorTeammateId: ADMIN_A, actorSystem: 'admin-ui',
      subjectKind: 'teammate', subjectId: DEV_A, payload: {},
    },
  ])
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const adminA = (): Session =>
  ({ teammateId: ADMIN_A, email: 'admin-a@aud.test', displayName: 'Admin A', role: 'admin', regionId: regionA, orgPath: 'x' }) as Session
const adminB = (): Session =>
  ({ teammateId: ADMIN_B, email: 'admin-b@aud.test', displayName: 'Admin B', role: 'admin', regionId: regionB, orgPath: 'x' }) as Session

function ev(session: Session, query: string) {
  const url = '/x?' + query
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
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
  return e as never
}

interface Out {
  events: {
    eventType: string
    actorName: string | null
    actorEmail: string | null
    actorTeammateId: string | null
    automatic: boolean
    subjectName: string | null
    payload: Record<string, unknown>
  }[]
  total: number
  totalCapped: boolean
  nextCursor: string | null
}
const read = async (s: Session, q: string) => (await auditHandler(ev(s, q))) as unknown as Out

describe('GET /api/v1/admin/audit (#840)', () => {
  it("People's actions: a person's action stays even with an actor_system tag, automatic work is left out", async () => {
    const out = await read(adminA(), 'mode=people')
    const types = out.events.map((e) => e.eventType).sort()
    expect(types).toEqual(['brand-new-thing-happened', 'teammate-role-changed'])
    const role = out.events.find((e) => e.eventType === 'teammate-role-changed')!
    expect(role.automatic).toBe(false)
    expect(role.actorName).toBe('Admin A')
    expect(role.actorEmail).toBe('admin-a@aud.test')
    expect(role.subjectName).toBe('Dev A')
  })

  it('Automatic: never names a person as the actor, and says who it was about instead', async () => {
    const out = await read(adminA(), 'mode=automatic')
    expect(out.events).toHaveLength(1)
    const e = out.events[0]!
    expect(e.eventType).toBe('attribution-org-unclassified')
    expect(e.automatic).toBe(true)
    expect(e.actorName).toBeNull()
    expect(e.actorEmail).toBeNull()
    expect(e.actorTeammateId).toBeNull()
    expect(e.subjectName).toBe('Dev A')
    expect(JSON.stringify(out)).not.toContain('admin-a@aud.test')
  })

  it("a region admin never sees another region's entries in either mode (second-region admin)", async () => {
    for (const mode of ['people', 'automatic', 'all']) {
      const a = await read(adminA(), `mode=${mode}`)
      const b = await read(adminB(), `mode=${mode}`)
      expect(JSON.stringify(a)).not.toMatch(/Dev B|Admin B|org-2/)
      expect(JSON.stringify(b)).not.toMatch(/Dev A|Admin A|org-1/)
      expect(b.events.length).toBeGreaterThan(0)
    }
    expect((await read(adminB(), 'mode=people')).events.map((e) => e.actorName)).toEqual(['Admin B'])
  })

  it('area filters by the catalog, and "other" finds the types it does not describe yet', async () => {
    const people = await read(adminA(), 'mode=all&area=People')
    expect(people.events.map((e) => e.eventType)).toEqual(['teammate-role-changed'])
    const other = await read(adminA(), 'mode=all&area=other')
    expect(other.events.map((e) => e.eventType)).toEqual(['brand-new-thing-happened'])
  })

  it('never sends a secret-looking value to the browser', async () => {
    const out = await read(adminA(), 'mode=people')
    expect(JSON.stringify(out)).not.toContain('sk-should-never-appear')
    const role = out.events.find((e) => e.eventType === 'teammate-role-changed')!
    expect(role.payload.apiKey).toBe('[hidden]')
    expect(role.payload.newRole).toBe('manager')
  })

  it('countCap bounds the count and says so', async () => {
    const out = await read(adminA(), 'mode=all&countCap=1')
    expect(out.total).toBe(1)
    expect(out.totalCapped).toBe(true)
    const full = await read(adminA(), 'mode=all')
    expect(full.total).toBe(3)
    expect(full.totalCapped).toBe(false)
  })

  it('keyset paging reaches every entry even when the count is capped far below the log', async () => {
    const seen: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const out: Out = await read(adminA(), `mode=all&limit=1&countCap=1${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`)
      expect(out.totalCapped).toBe(true)
      expect(out.events).toHaveLength(1)
      seen.push(out.events[0]!.eventType + ':' + seen.length)
      cursor = out.nextCursor
      if (!cursor) break
    }
    expect(seen).toHaveLength(3)
    expect(cursor).toBeNull()
  })

  it('refuses a cursor that is not a timestamp and an id', async () => {
    await expect(read(adminA(), 'mode=all&before=nonsense')).rejects.toMatchObject({ statusCode: 400 })
    const id = '9a1e0000-0000-4000-8000-000000000001'
    for (const ts of ['2026-02-31 10:00:00+00', '2026-06-01 25:00:00+00', '2026-06-01 10:61:00+00']) {
      await expect(read(adminA(), `mode=all&before=${encodeURIComponent(`${ts}|${id}`)}`)).rejects.toMatchObject({ statusCode: 400 })
    }
  })
})

describe('GET /api/v1/admin/audit/facets (#840)', () => {
  it("lists only people who acted in the admin's own region, by name", async () => {
    const a = (await facetsHandler(ev(adminA(), ''))) as unknown as { actors: { name: string | null }[] }
    expect(a.actors.map((x) => x.name)).toEqual(['Admin A'])
    const b = (await facetsHandler(ev(adminB(), ''))) as unknown as { actors: { name: string | null }[] }
    expect(b.actors.map((x) => x.name)).toEqual(['Admin B'])
  })
})
