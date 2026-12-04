// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import * as company from '../../../tools/perf-run/provider-stub/company.mjs'
import { runM365SeatsRead } from '../../../server/workers/m365-seats-read'
import { isIdle } from '../../../server/m365/seats'

vi.mock('../../../server/azure/m365-cost', async (orig) => {
  const real = await orig<typeof import('../../../server/azure/m365-cost')>()
  return { ...real, seatReport: vi.fn(real.seatReport) }
})
const m365cost = await import('../../../server/azure/m365-cost')

let t: TestDb
let close: () => Promise<void>
const saved = { ...process.env }
const SKU = '639dec6b-bb19-468b-871c-c5c441c4b0cb'
const OTHER_SKU = '9a1e0000-0000-4000-8000-00000000beef'
const PEOPLE = Array.from({ length: 12 }, (_, i) => i + 1)
let unitId = ''

const count = async (table: string) => Number((await t.client.unsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM ${table}`))[0]!.n)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.STUB_COMPANY = 'demo'
  delete process.env.STUB_ROSTER
  process.env.STUB_PEOPLE = '500'
  const { server } = await import('../../../tools/perf-run/provider-stub/server.mjs')
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise((r) => server.close(() => r()))
  process.env.NUXT_GRAPH_DIRECTORY_MODE = 'graph'
  process.env.NUXT_GRAPH_BASE_URL = `${base}/graph/v1.0`
  delete process.env.NUXT_GRAPH_BETA_BASE_URL
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_ID = 'stand-in-client'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_CLIENT_SECRET = 'stand-in-secret'
  process.env.NUXT_OIDC_PROVIDERS_ENTRA_TOKEN_URL = `${base}/oauth2/v2.0/token`
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const dir = await import('../../../server/azure/directory')
  dir._resetGraphTokenCache()

  const [r] = await t.db.insert(schema.region).values({ code: 'sr-a', displayName: 'SR A' }).returning()
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'sra.svc', code: 'sra-svc', displayName: 'Seats Unit', unitType: 'bu' }).returning()
  unitId = o!.id
  for (const n of PEOPLE.slice(0, 6)) {
    await t.db.insert(schema.teammate).values({ entraOid: `oid-sr-${n}`, email: company.emailOf(n).toLowerCase(), role: 'developer', regionId: r!.id, orgUnitId: o!.id })
  }
}, 120_000)

afterAll(async () => {
  await close()
  process.env = saved
  await stopTestDb(t)
}, 30_000)

async function roster(upn: (n: number) => string, opts: { licences?: boolean; readHoursAgo?: number } = {}) {
  await t.client`DELETE FROM directory_roster`
  for (const n of PEOPLE) {
    const seat = company.m365Of(n).seat
    const skus = opts.licences === false ? null : seat ? [SKU, OTHER_SKU] : [OTHER_SKU]
    await t.client`INSERT INTO directory_roster (oid, mail, upn, display_name, assigned_sku_ids)
      VALUES (${`oid-sr-${n}`}, ${upn(n)}, ${upn(n)}, ${company.displayNameOf(n)}, ${skus})`
  }
  const at = new Date(Date.now() - (opts.readHoursAgo ?? 1) * 3_600_000).toISOString()
  await t.client`INSERT INTO directory_roster_read (singleton, read_at, users, pages) VALUES (true, ${at}::timestamptz, ${PEOPLE.length}, 1)
    ON CONFLICT (singleton) DO UPDATE SET read_at = EXCLUDED.read_at`
}

beforeEach(async () => {
  for (const tbl of ['alert_condition', 'm365_read_status', 'm365_seat_unit', 'm365_seat_activity', 'm365_seat_read', 'm365_tenant', 'preview_feature_setting', 'directory_roster_read']) {
    await t.client.unsafe(`DELETE FROM ${tbl}`)
  }
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await t.client`INSERT INTO m365_tenant (tenant_id) VALUES ('9a1e0000-0000-4000-8000-0000000000c1')`
})

describe('the seats read against the stand-in', () => {
  it('counts seats and idle seats per Business Unit from the roster licences', async () => {
    await roster((n) => company.emailOf(n).toLowerCase())
    const r = await runM365SeatsRead(t.db as never)
    expect(r).toMatchObject({ read: 'ok', namesHidden: false })
    const [read] = [...(await t.client`SELECT report_refresh_date::text AS d, names_hidden FROM m365_seat_read`)]
    expect(read?.names_hidden).toBe(false)
    const refresh = read!.d as string

    const seat = (n: number) => company.m365Of(n).seat
    const idle = (n: number) => {
      const m = company.m365Of(n)
      const last = m.lastActiveDaysAgo === null ? null : new Date(Date.now() - m.lastActiveDaysAgo * 86_400_000).toISOString().slice(0, 10)
      return isIdle(last, refresh)
    }
    const inTs = PEOPLE.slice(0, 6).filter(seat)
    const outside = PEOPLE.slice(6).filter(seat)
    const units = [...(await t.client`SELECT org_unit_id::text AS u, seats, idle FROM m365_seat_unit ORDER BY org_unit_id NULLS LAST`)]
    expect(units).toEqual([
      { u: unitId, seats: inTs.length, idle: inTs.filter(idle).length },
      { u: null, seats: outside.length, idle: outside.filter(idle).length },
    ])
    expect(await count('m365_seat_activity')).toBeGreaterThan(0)
    expect(PEOPLE.filter(seat).some(idle)).toBe(true)
  }, 60_000)

  it('a tenant that hides names: nothing per person, no per-unit idle', async () => {
    await roster((n) => `hidden-${n}@x.test`)
    const r = await runM365SeatsRead(t.db as never)
    expect(r).toMatchObject({ read: 'ok', namesHidden: true })
    expect(await count('m365_seat_activity')).toBe(0)
    const units = [...(await t.client`SELECT idle FROM m365_seat_unit`)]
    expect(units.length).toBeGreaterThan(0)
    expect(units.every((u) => u.idle === null)).toBe(true)
    const [read] = [...(await t.client`SELECT names_hidden, active_28d FROM m365_seat_read`)]
    expect(read).toMatchObject({ names_hidden: true })
    expect(Number(read!.active_28d)).toBeGreaterThan(0)
  }, 60_000)

  it('no directory read with licences yet: the report is read, no seat count is made', async () => {
    await roster((n) => company.emailOf(n).toLowerCase(), { licences: false })
    const r = await runM365SeatsRead(t.db as never)
    expect(r).toMatchObject({ read: 'ok', licences: 'unavailable' })
    expect(await count('m365_seat_unit')).toBe(0)
    const [read] = [...(await t.client`SELECT licences_read_at FROM m365_seat_read`)]
    expect(read?.licences_read_at).toBeNull()
  }, 60_000)

  it('a directory read too old to use keeps the last seat counts and the read they came from', async () => {
    await roster((n) => company.emailOf(n).toLowerCase())
    expect(await runM365SeatsRead(t.db as never)).toMatchObject({ licences: 'current' })
    const before = [...(await t.client`SELECT org_unit_id::text AS u, seats, idle FROM m365_seat_unit ORDER BY 1 NULLS LAST`)]
    const [{ at: basis }] = [...(await t.client`SELECT licences_read_at::text AS at FROM m365_seat_read`)] as [{ at: string }]
    await t.client`UPDATE directory_roster SET assigned_sku_ids = ${[OTHER_SKU]}`
    await t.client`UPDATE directory_roster_read SET read_at = now() - interval '100 hours'`
    expect(await runM365SeatsRead(t.db as never)).toMatchObject({ read: 'ok', licences: 'unavailable' })
    expect([...(await t.client`SELECT org_unit_id::text AS u, seats, idle FROM m365_seat_unit ORDER BY 1 NULLS LAST`)]).toEqual(before)
    expect([...(await t.client`SELECT licences_read_at::text AS at FROM m365_seat_read`)]).toEqual([{ at: basis }])
  }, 60_000)

  it('a disconnect during the run writes nothing', async () => {
    await roster((n) => company.emailOf(n).toLowerCase())
    const real = (await vi.importActual<typeof import('../../../server/azure/m365-cost')>('../../../server/azure/m365-cost')).seatReport
    vi.mocked(m365cost.seatReport).mockImplementationOnce(async (call) => {
      const out = await real(call)
      await t.client`UPDATE m365_tenant SET disconnected_at = now()`
      return out
    })
    expect((await runM365SeatsRead(t.db as never)).skipped).toBe('not-connected')
    expect(await count('m365_seat_read')).toBe(0)
  }, 60_000)

  it('a disconnect and reconnect during the run writes nothing either', async () => {
    await roster((n) => company.emailOf(n).toLowerCase())
    const real = (await vi.importActual<typeof import('../../../server/azure/m365-cost')>('../../../server/azure/m365-cost')).seatReport
    vi.mocked(m365cost.seatReport).mockImplementationOnce(async (call) => {
      const out = await real(call)
      await t.client`UPDATE m365_tenant SET connected_at = now() + interval '1 second'`
      return out
    })
    expect((await runM365SeatsRead(t.db as never)).skipped).toBe('not-connected')
    expect(await count('m365_seat_read')).toBe(0)
  }, 60_000)

  it('reads nothing while off or disconnected', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    expect((await runM365SeatsRead(t.db as never)).skipped).toBe('switch-off')
    await t.client`UPDATE preview_feature_setting SET m365_copilot = true`
    await t.client`UPDATE m365_tenant SET disconnected_at = now()`
    expect((await runM365SeatsRead(t.db as never)).skipped).toBe('not-connected')
    expect(await count('m365_seat_read')).toBe(0)
  }, 60_000)
})
