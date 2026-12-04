// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler from '../../../server/api/v1/admin/org-units/[id].patch'
import { fetchUnitFinanceCodes } from '../../../server/reporting/finance'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitA2 = ''
const ADMIN_ID = '9a1e0000-0000-4000-8000-0000000000b1'

function ev(unitId: string, body: unknown, session: Partial<Session> = {}) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'PATCH', path: '/x', context: { params: { id: unitId } },
    node: {
      req: { method: 'PATCH', url: '/x', body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers, 'content-type': 'application/json' } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  const s = { teammateId: ADMIN_ID, email: 'fc-admin@x.test', displayName: 'Admin', role: 'admin', regionId: regionA, orgPath: 'fca', ...session } as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], s)
  return e as unknown as Parameters<typeof handler>[0]
}

const stored = async (id: string) =>
  (await t.client<{ finance_code: string | null }[]>`SELECT finance_code FROM org_unit WHERE id = ${id}::uuid`)[0]!.finance_code

beforeAll(async () => {
  t = await startTestDb(); process.env.DATABASE_URL = t.url
  const mkRegion = async (code: string) =>
    (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES (${code}, ${code}) RETURNING id::text AS id`)[0]!.id
  regionA = await mkRegion('fca'); regionB = await mkRegion('fcb')
  const mkUnit = async (region: string, path: string, code: string) =>
    (await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', true) RETURNING id::text AS id`)[0]!.id
  unitA = await mkUnit(regionA, 'fca', 'fca-bu')
  unitA2 = await mkUnit(regionA, 'fca2', 'fca-bu2')
  const unitB = await mkUnit(regionB, 'fcb', 'fcb-bu')
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role) VALUES (${ADMIN_ID}::uuid, 'oid-fc-admin', 'fc-admin@x.test', 'Admin', ${regionB}::uuid, ${unitB}::uuid, 'admin')`
}, 180_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)
beforeEach(async () => { await t.client`UPDATE org_unit SET finance_code = NULL` })

describe('org unit finance code (PATCH finance_code)', () => {
  it('stores a valid code, returns it, and audits the change', async () => {
    const res = await handler(ev(unitA, { finance_code: '4410' })) as { finance_code: string | null }
    expect(res.finance_code).toBe('4410')
    expect(await stored(unitA)).toBe('4410')
    const [audit] = await t.client<{ payload: { changes: { finance_code: { from: string | null; to: string } } } }[]>`
      SELECT payload FROM audit_event WHERE event_type = 'org-unit-updated' AND subject_id = ${unitA} ORDER BY ts_recorded DESC, id DESC LIMIT 1`
    expect(audit!.payload.changes.finance_code).toEqual({ from: null, to: '4410' })
  })

  it('trims the code', async () => {
    await handler(ev(unitA, { finance_code: '  4410 ' }))
    expect(await stored(unitA)).toBe('4410')
  })

  it('stores NULL for an empty or null code, never an empty string', async () => {
    await handler(ev(unitA, { finance_code: '4410' }))
    await handler(ev(unitA, { finance_code: '   ' }))
    expect(await stored(unitA)).toBeNull()
    await handler(ev(unitA, { finance_code: '4410' }))
    await handler(ev(unitA, { finance_code: null }))
    expect(await stored(unitA)).toBeNull()
  })

  it('accepts 64 characters and refuses 65', async () => {
    await handler(ev(unitA, { finance_code: 'x'.repeat(64) }))
    expect(await stored(unitA)).toBe('x'.repeat(64))
    await expect(handler(ev(unitA, { finance_code: 'x'.repeat(65) }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('refuses an admin of another region and leaves the unit unchanged', async () => {
    await expect(handler(ev(unitA, { finance_code: '9999' }, { regionId: regionB }))).rejects.toMatchObject({ statusCode: 403 })
    expect(await stored(unitA)).toBeNull()
  })

  it('refuses a developer', async () => {
    await expect(handler(ev(unitA, { finance_code: '9999' }, { role: 'developer' }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('does not require the code to be unique', async () => {
    await handler(ev(unitA, { finance_code: '4410' }))
    await handler(ev(unitA2, { finance_code: '4410' }))
    expect(await stored(unitA2)).toBe('4410')
  })
})

describe('fetchUnitFinanceCodes', () => {
  it('returns only units that have a code, and ignores the unallocated row', async () => {
    await t.client`UPDATE org_unit SET finance_code = '4410' WHERE id = ${unitA}::uuid`
    const codes = await t.db.transaction((tx) => fetchUnitFinanceCodes(tx as never, [unitA, unitA2, null]))
    expect([...codes]).toEqual([[unitA, '4410']])
    expect((await t.db.transaction((tx) => fetchUnitFinanceCodes(tx as never, [null]))).size).toBe(0)
  })
})
