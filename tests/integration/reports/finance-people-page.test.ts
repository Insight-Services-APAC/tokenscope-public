import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import drillHandler from '../../../server/api/v1/reports/finance/[couId].get'
import peopleHandler from '../../../server/api/v1/reports/finance/[couId]/people.get'
import { fetchOverageDrivers } from '../../../server/reporting/finance'
import { EVERY_PERSON, decodePeopleCursor, type PeoplePageRequest } from '../../../server/reporting/engine/people-page'

let t: TestDb
let regionA = ''
let ccA = ''
const GFO = '9a1e0000-0000-4000-8000-0000000000f9'
const DEV = '9a1e0000-0000-4000-8000-0000000000d1'
const N = 40
const MONTH = 'month=2026-05'
const chargeById = new Map<string, number>()
const copilotById = new Map<string, number>()

interface Meta {
  total: number
  totalUsd: number
  matched: number
  restUsd: number | null
  nextCursor: string | null
}
interface Charge {
  teammateId: string
  label: string
  chargeUsd: number
  lanes: { lane: string; usd: number }[]
}

const ev = (session: Session, query: string, params: Record<string, string>) => {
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
  return e as unknown as Parameters<typeof drillHandler>[0]
}
const gfo = (): Session =>
  ({ teammateId: GFO, email: 'gfo@fp.test', displayName: 'GFO', role: 'platform-admin', regionId: regionA, orgPath: 'fp', issuedAt: new Date().toISOString() }) as unknown as Session
const dev = (): Session =>
  ({ teammateId: DEV, email: 'dev@fp.test', displayName: 'Dev', role: 'developer', regionId: regionA, orgPath: 'fp', issuedAt: new Date().toISOString() }) as unknown as Session

const page = async (query: string, session = gfo()) =>
  (await peopleHandler(ev(session, `${MONTH}&list=anthropic&${query}`, { couId: ccA }))) as unknown as { rows: Charge[]; people: Meta }

function expectedOrder(): string[] {
  return [...chargeById.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id)
}
const allUsd = () => [...chargeById.values()].reduce((a, b) => a + b, 0)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await t.client`INSERT INTO region (code, display_name) VALUES ('fp', 'FP Region')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='fp'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionA}::uuid, 'fp'::ltree, 'fp', 'FP Practice', 'bu', true)`
  ;[{ id: ccA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='fp'`

  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES (${GFO}::uuid, 'oid-fp-gfo', 'gfo@fp.test', 'GFO', ${regionA}::uuid, ${ccA}::uuid, 'platform-admin', true)`
  await grantReportAccess(t.client, GFO)
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES (${DEV}::uuid, 'oid-fp-dev', 'dev@fp.test', 'Dev', ${regionA}::uuid, ${ccA}::uuid, 'developer', true)`

  for (let i = 0; i < N; i++) {
    const email = `p${String(i).padStart(2, '0')}@fp.test`
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + email}, ${email}, ${'Payer ' + String(i).padStart(2, '0')}, ${regionA}::uuid, ${ccA}::uuid, true)`
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    const code = Math.round((100 - i + (i + 1) / 100) * 100) / 100
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${id}::uuid, '2026-05-05'::date, 'claude-code', 100, 100, ${code}, 'anthropic-analytics-api', false)`
    let total = code
    if (i % 3 === 0) {
      await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
        VALUES (${id}::uuid, '2026-05-06'::date, 'claude-ai', 100, 100, 0.37, 'anthropic-analytics-api', false)`
      total = Math.round((total + 0.37) * 100) / 100
    }
    chargeById.set(id, total)
    const usage = Math.round((30 + i * 1.1) * 100) / 100
    await t.client`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, actual_usd, otel_attributed_usd, delta_usd, spend_class, disposition, status)
      VALUES (${id}::uuid, 'github', 'ent-fp', '2026-05-15'::date, 'copilot_interactive', 'teammate', ${usage}, 0, ${usage}, 'indicative', 'ingest_only', 'proposed')`
    copilotById.set(id, usage)
  }
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('the Finance drill\'s Anthropic charges are paged', () => {
  it('the drill: top 25, everyone counted, the total is everyone\'s', async () => {
    const d = (await drillHandler(ev(gfo(), MONTH, { couId: ccA }))) as unknown as {
      anthropicCharges: Charge[]
      anthropicPeople: Meta
      anthropicChargeableUsd: number
    }
    expect(d.anthropicCharges.map((c) => c.teammateId)).toEqual(expectedOrder().slice(0, 25))
    expect(d.anthropicPeople).toMatchObject({ total: N, matched: N })
    expect(d.anthropicChargeableUsd).toBeCloseTo(allUsd(), 6)
    const loaded = d.anthropicCharges.reduce((a, c) => a + c.chargeUsd, 0)
    expect(loaded + d.anthropicPeople.restUsd!).toBeCloseTo(d.anthropicChargeableUsd, 6)
  })

  it('each page row\'s lanes add up to its charge, cent-exact', async () => {
    const p = await page('limit=25')
    for (const c of p.rows) {
      expect(Math.round(c.lanes.reduce((a, l) => a + l.usd, 0) * 100)).toBe(Math.round(c.chargeUsd * 100))
      expect(c.chargeUsd).toBeCloseTo(chargeById.get(c.teammateId)!, 6)
    }
    expect(p.rows.some((c) => c.lanes.length === 2)).toBe(true)
  })

  it('"Show 50 more" walks everyone once and ends', async () => {
    const first = await page('limit=25')
    const next = await page(`limit=50&after=${encodeURIComponent(first.people.nextCursor!)}`)
    expect([...first.rows, ...next.rows].map((c) => c.teammateId)).toEqual(expectedOrder())
    expect(next.people).toMatchObject({ restUsd: 0, nextCursor: null })
  })

  it('"Find a person" searches on the server and does not foot', async () => {
    const p = await page(`q=${encodeURIComponent('Payer 07')}`)
    expect(p.rows.map((c) => c.label)).toEqual(['Payer 07'])
    expect(p.people).toMatchObject({ total: N, matched: 1, restUsd: null, nextCursor: null })
  })

  it('the overage list is empty when the drill shows none, and the list name is required', async () => {
    const o = (await peopleHandler(ev(gfo(), `${MONTH}&list=overage`, { couId: ccA }))) as unknown as { rows: unknown[] }
    expect(o.rows).toEqual([])
    await expect(peopleHandler(ev(gfo(), MONTH, { couId: ccA }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(page('limit=51')).rejects.toMatchObject({ statusCode: 400 })
    await expect(page('after=bm90LWEtY3Vyc29y')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('refuses whoever the drill refuses', async () => {
    await expect(page('limit=25', dev())).rejects.toMatchObject({ statusCode: 403 })
    await expect(drillHandler(ev(dev(), MONTH, { couId: ccA }))).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('overage drivers: shares over everyone, paged', () => {
  const OVERAGE = 1_234.56
  const WIN = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }
  const run = (poolUsd: number, req: PeoplePageRequest) =>
    fetchOverageDrivers(t.db, ccA, WIN, { overageNetUsd: OVERAGE, poolUsd, seats: N }, req)

  for (const [name, poolUsd] of [['by excess over the per-seat share', 40 * N], ['by usage when nobody is over', 1_000 * N]] as const) {
    it(name, async () => {
      const perSeat = poolUsd / N
      const excess = new Map([...copilotById].map(([id, u]) => [id, Math.max(0, u - perSeat)]))
      const sumExcess = [...excess.values()].reduce((a, b) => a + b, 0)
      const weight = sumExcess > 0 ? excess : copilotById
      const sumWeight = [...weight.values()].reduce((a, b) => a + b, 0)
      const want = new Map([...weight].map(([id, w]) => [id, (w / sumWeight) * OVERAGE]).filter(([, v]) => (v as number) > 0) as [string, number][])

      const seen: string[] = []
      let after: string | null = null
      for (let i = 0; i < 4; i++) {
        const req: PeoplePageRequest = { limit: i === 0 ? 25 : 50, after: after ? decodePeopleCursor(after) : null, q: null }
        if (after) expect(req.after).not.toBeNull()
        const page = await run(poolUsd, req)
        for (const r of page.rows) {
          expect(r.usd).toBeCloseTo(want.get(r.key)!, 6)
          seen.push(r.key)
        }
        const loaded = seen.reduce((a, id) => a + want.get(id)!, 0)
        expect(loaded + page.people.restUsd!).toBeCloseTo(OVERAGE, 4)
        after = page.people.nextCursor
        if (!after) break
      }
      expect(new Set(seen).size).toBe(want.size)
      expect(seen.length).toBe(want.size)
      const all = await run(poolUsd, EVERY_PERSON)
      expect(all.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(OVERAGE, 4)
    })
  }

})
