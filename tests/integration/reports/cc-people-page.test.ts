import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import drillHandler from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import peopleHandler from '../../../server/api/v1/reports/cost-centres/[ccId]/people.get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import oscPageHandler from '../../../server/api/v1/reports/cost-centres/[ccId]/over-soft-cap.get'
import { ccRollupClamp, ccLensClamp, ccProviderFactClamp, ccRollupHalves } from '../../../server/reporting/cost-centres'

let t: TestDb
let regionId = ''
let buA = ''
let buB = ''
let adminId = ''
let devId = ''
let ownerBId = ''
const usdOnA = new Map<string, number>()
const JULY = 'month=2026-07'
const IN_A = 30

interface PeopleMeta {
  checksum?: string
  total: number
  totalUsd: number
  matched: number
  restUsd: number | null
  nextCursor: string | null
}
interface PeopleResp {
  rows: { key: string; label: string; usd: number; sharePct: number; tierBreakdown?: unknown[]; dims?: Record<string, unknown> }[]
  headlineUsd: number
  people?: PeopleMeta
}
interface DrillResp {
  burnUsd: number
  rows: PeopleResp['rows']
  people: PeopleResp
}

function ev(session: Session, query: string, params: Record<string, string>) {
  const url = `/x?${query}`
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof peopleHandler>[0]
}

const admin = (): Session =>
  ({ teammateId: adminId, email: 'admin@cp.test', displayName: 'Admin', role: 'platform-admin', regionId, orgPath: 'cp', issuedAt: new Date().toISOString() }) as unknown as Session
const dev = (): Session =>
  ({ teammateId: devId, email: 'dev@cp.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'cp', issuedAt: new Date().toISOString() }) as unknown as Session
const ownerB = (): Session =>
  ({ teammateId: ownerBId, email: 'ownerb@cp.test', displayName: 'Owner B', role: 'developer', regionId, orgPath: 'cp', issuedAt: new Date().toISOString() }) as unknown as Session

const page = async (query: string, session = admin()): Promise<PeopleResp> =>
  (await peopleHandler(ev(session, `${JULY}&${query}`, { ccId: buA }))) as unknown as PeopleResp

function expectedOrder(): string[] {
  return [...usdOnA.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id)
}
const allUsd = () => [...usdOnA.values()].reduce((a, b) => a + b, 0)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('cp', 'CP Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='cp'`
  const mkUnit = async (path: string, code: string, costOwning: boolean, parentId: string | null) => {
    await t.client`INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${parentId}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', ${costOwning})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return r!.id
  }
  const root = await mkUnit('cp', 'cp-root', false, null)
  buA = await mkUnit('cp.a', 'cp-a', true, root)
  const teamA = await mkUnit('cp.a.team', 'cp-a-team', false, buA)
  buB = await mkUnit('cp.b', 'cp-b', true, root)

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-cp-admin', 'admin@cp.test', 'Admin', ${regionId}::uuid, ${root}::uuid, 'platform-admin', true)`
  ;[{ id: adminId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='admin@cp.test'`
  await grantReportAccess(t.client, adminId)
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-cp-dev', 'dev@cp.test', 'Dev', ${regionId}::uuid, ${buB}::uuid, 'developer', true)`
  ;[{ id: devId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='dev@cp.test'`
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-cp-ownerb', 'ownerb@cp.test', 'Owner B', ${regionId}::uuid, ${buB}::uuid, 'developer', true)`
  ;[{ id: ownerBId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='ownerb@cp.test'`
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${buB}::uuid, ${ownerBId}::uuid)`

  const person = async (email: string, name: string, unit: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + email}, ${email}, ${name}, ${regionId}::uuid, ${unit}::uuid, true)`
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return id
  }
  const rollup = async (id: string, provenance: string, stampedUnit: string | null, usd: number, model: string | null = 'claude-sonnet-4-6', day = '2026-07-03') => {
    await t.client`INSERT INTO usage_rollup_daily
        (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance, cost_usd, tokens, record_count)
      VALUES (${day}::date, ${id}::uuid, ${regionId}::uuid, ${stampedUnit}::uuid, ${stampedUnit}::uuid, 'claude-code', ${model},
              ${provenance}, ${usd}, 1000, 1)`
  }

  for (let i = 0; i < IN_A; i++) {
    const usd = 60 - Math.floor(i / 2)
    const id = await person(`a${String(i).padStart(2, '0')}@cp.test`, `Person ${String(i).padStart(2, '0')}`, teamA)
    await rollup(id, 'otel-emitted', buA, usd - 1)
    await rollup(id, 'provider-usage', buB, 1, 'claude-opus-5')
    usdOnA.set(id, usd)
  }
  const mover = await person('mover@cp.test', 'Mover 100%_x', buB)
  await rollup(mover, 'provider-usage', buA, 500)
  await rollup(mover, 'otel-emitted', buA, 7)
  usdOnA.set(mover, 7)
  await rollup(mover, 'otel-emitted', buA, 9999, null, '2026-08-01')
  const unhomed = await person('unhomed@cp.test', 'Unhomed', root)
  await rollup(unhomed, 'api-reconciled', null, 300)
  await rollup(unhomed, 'provider-usage', buA, 400)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('ccRollupClamp and ccLensClamp select exactly what the current-lens view assigns to the unit', () => {
  for (const unit of ['A', 'B'] as const) {
    it(`Business Unit ${unit}`, async () => {
      const cc = unit === 'A' ? buA : buB
      const viaClamp = await t.db.execute<{ id: string }>(sql`
        SELECT u.id::text AS id FROM usage_rollup_daily u WHERE ${ccRollupClamp(cc)} ORDER BY 1`)
      const viaView = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_usage_rollup_current WHERE cost_owning_unit_id = ${cc}::uuid ORDER BY 1`)
      expect([...viaClamp].map((r) => r.id)).toEqual([...viaView].map((r) => r.id))
      expect([...viaClamp].length).toBeGreaterThan(0)
    })

    it(`Business Unit ${unit}: ccLensClamp on the view, aliased and bare`, async () => {
      const cc = unit === 'A' ? buA : buB
      const viaView = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_usage_rollup_current WHERE cost_owning_unit_id = ${cc}::uuid ORDER BY 1`)
      const aliased = await t.db.execute<{ id: string }>(sql`
        SELECT u.id::text AS id FROM v_usage_rollup_current u WHERE ${ccLensClamp(cc, 'u')} ORDER BY 1`)
      const bare = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_usage_rollup_current WHERE ${ccLensClamp(cc, null)} ORDER BY 1`)
      const want = [...viaView].map((r) => r.id)
      expect(want.length).toBeGreaterThan(0)
      expect([...aliased].map((r) => r.id)).toEqual(want)
      expect([...bare].map((r) => r.id)).toEqual(want)
    })
  }

  for (const unit of ['A', 'B'] as const) {
    it(`Business Unit ${unit}: ccRollupHalves is exactly the unit's rows, each once`, async () => {
      const cc = unit === 'A' ? buA : buB
      const viaView = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_usage_rollup_current WHERE cost_owning_unit_id = ${cc}::uuid ORDER BY 1`)
      const want = [...viaView].map((r) => r.id)
      expect(want.length).toBeGreaterThan(0)
      const onTable = await t.db.execute<{ id: string }>(sql`
        SELECT h.id::text AS id FROM (${ccRollupHalves(cc, 'usage_rollup_daily', 'cost_owning_unit_id')}) h ORDER BY 1`)
      const onView = await t.db.execute<{ id: string }>(sql`
        SELECT h.id::text AS id FROM (${ccRollupHalves(cc, 'v_usage_rollup_current', 'stamped_cost_owning_unit_id')}) h ORDER BY 1`)
      expect([...onTable].map((r) => r.id)).toEqual(want)
      expect([...onView].map((r) => r.id)).toEqual(want)
    })
  }

  it('ccProviderFactClamp selects exactly what v_provider_usage_fact_current assigns to each unit', async () => {
    const id = async (email: string) =>
      (await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = ${email}`)[0]!.id
    const fact = async (teammate: string | null, actor: string | null, stamped: string | null, usd: number) => {
      await t.client`INSERT INTO provider_usage_fact
          (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, cost_owning_unit_id)
        VALUES ('test', 'anthropic', ${teammate}::uuid, ${actor}, '2026-07-03'::date, 'claude-code',
                'claude-sonnet-4-6', 'tokens', ${usd}, ${stamped}::uuid)`
    }
    await fact(await id('a00@cp.test'), null, buB, 11)
    await fact(await id('mover@cp.test'), null, buA, 12)
    await fact(await id('unhomed@cp.test'), null, buA, 13)
    await fact(null, 'actor-a@ext', buA, 14)
    await fact(null, 'actor-b@ext', buB, 15)
    await fact(null, 'actor-none@ext', null, 16)
    for (const cc of [buA, buB]) {
      const viaView = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_provider_usage_fact_current WHERE cost_owning_unit_id = ${cc}::uuid ORDER BY 1`)
      const viaClamp = await t.db.execute<{ id: string }>(sql`
        SELECT id::text AS id FROM v_provider_usage_fact_current WHERE ${ccProviderFactClamp(cc)} ORDER BY 1`)
      const want = [...viaView].map((r) => r.id)
      expect(want.length).toBe(2)
      expect([...viaClamp].map((r) => r.id)).toEqual(want)
    }
  })

  it('the two rows of the person outside every unit are in neither', async () => {
    const ids = await t.db.execute<{ id: string }>(sql`
      SELECT u.id::text AS id FROM usage_rollup_daily u JOIN teammate t ON t.id = u.teammate_id
      WHERE t.email = 'unhomed@cp.test' AND (${ccRollupClamp(buA)} OR ${ccRollupClamp(buB)})`)
    expect([...ids]).toHaveLength(0)
  })
})

describe('the drill brings the first page; ./people the rest', () => {
  it('the drill: top 25 of everyone, footed by the server, on both the hero and ?axis=teammate', async () => {
    const d = (await drillHandler(ev(admin(), `${JULY}&axis=teammate`, { ccId: buA }))) as unknown as DrillResp
    expect(d.people.rows.map((r) => r.key)).toEqual(expectedOrder().slice(0, 25))
    expect(d.rows.map((r) => r.key)).toEqual(d.people.rows.map((r) => r.key))
    expect(d.people.people).toMatchObject({ total: IN_A + 1, matched: IN_A + 1 })
    expect(d.people.headlineUsd).toBeCloseTo(allUsd(), 6)
    const loaded = d.people.rows.reduce((a, r) => a + r.usd, 0)
    expect(loaded + d.people.people!.restUsd!).toBeCloseTo(allUsd(), 6)
    expect(d.burnUsd).toBeCloseTo(d.people.headlineUsd, 6)
    expect(d.people.rows[0]!.tierBreakdown?.length).toBeGreaterThan(0)
    expect(d.people.rows[0]!.dims).toBeDefined()
  })

  it('"Show 50 more" walks everyone exactly once, through the ties, and ends', async () => {
    const first = await page('limit=25')
    const next = await page(`limit=50&after=${encodeURIComponent(first.people!.nextCursor!)}`)
    expect([...first.rows, ...next.rows].map((r) => r.key)).toEqual(expectedOrder())
    expect(next.people!.checksum).toEqual(expect.any(String))
    expect(next.people!.checksum).toBe(first.people!.checksum)
    expect(next.people).toMatchObject({ restUsd: 0, nextCursor: null })
    const mover = next.rows.find((r) => r.label.startsWith('Mover'))!
    expect(mover.usd).toBeCloseTo(7, 6)
  })

  it('"Find a person" searches in SQL, escapes LIKE characters, and does not foot', async () => {
    const d = await page(`q=${encodeURIComponent('100%')}`)
    expect(d.rows.map((r) => r.label)).toEqual(['Mover 100%_x'])
    expect(d.people).toMatchObject({ total: IN_A + 1, matched: 1, restUsd: null, nextCursor: null })
    expect(d.headlineUsd).toBeCloseTo(allUsd(), 6)
  })

  it('a malformed cursor and a page over 50 are 400s', async () => {
    await expect(page('after=bm90LWEtY3Vyc29y')).rejects.toMatchObject({ statusCode: 400 })
    await expect(page('limit=51')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('refuses whoever the drill refuses: no scope at all, and another unit\'s owner', async () => {
    await expect(page('limit=25', dev())).rejects.toMatchObject({ statusCode: 403 })
    await expect(drillHandler(ev(dev(), JULY, { ccId: buA }))).rejects.toMatchObject({ statusCode: 403 })
    const own = (await peopleHandler(ev(ownerB(), `${JULY}&limit=25`, { ccId: buB }))) as unknown as PeopleResp
    expect(own.people).toBeDefined()
    await expect(page('limit=25', ownerB())).rejects.toMatchObject({ statusCode: 403 })
    await expect(drillHandler(ev(ownerB(), JULY, { ccId: buA }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(oscPageHandler(ev(dev(), `${JULY}&group=on-projects`, { ccId: buA }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(oscPageHandler(ev(ownerB(), `${JULY}&group=on-projects`, { ccId: buA }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(oscPageHandler(ev(ownerB(), `${JULY}&group=on-projects`, { ccId: buB }))).resolves.toBeDefined()
  })

  it('the export is still every person, footing to the same money', async () => {
    const csv = (await exportHandler(
      ev(admin(), `scope=cost-centre&report=drivers&cc=${buA}&axis=teammate&${JULY}`, {}) as unknown as Parameters<typeof exportHandler>[0],
    )) as unknown as string
    const dataRows = csv.trim().split('\n').slice(2)
    expect(dataRows).toHaveLength(IN_A + 1)
    expect(dataRows.reduce((a, line) => a + Number(line.split(',')[1]), 0)).toBeCloseTo(allUsd(), 2)
  })
})
