import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import driversHandler from '../../../server/api/v1/reports/region/drivers.get'
import { fetchConcentrationSql } from '../../../server/reporting/engine/concentration-sql'
import { computeConcentration } from '../../../shared/reports/concentration'
import { fetchAcrossDrivers } from '../../../server/reporting/across-regions'
import { EVERY_PERSON } from '../../../server/reporting/engine/people-page'
import { fetchPerPerson } from '../../../server/reporting/engine/per-person'
import { wholeCompanyUsage } from '../../../server/reporting/engine/scope'
import { monthRangeUtc } from '../../../server/utils/period'

let t: TestDb
let regionId = ''
let adminId = ''
const usdById = new Map<string, number>()
const JULY = 'month=2026-07'

interface PeopleMeta {
  total: number
  totalUsd: number
  matched: number
  restUsd: number | null
  nextCursor: string | null
}
interface DriversResp {
  width: string
  headlineUsd: number
  rows: { key: string; label: string; usd: number; sharePct: number; dims?: Record<string, string | null> }[]
  people?: PeopleMeta
  concentration?: ReturnType<typeof computeConcentration>
  billedLane?: { arms: { provider: string; totalUsd: number; rows: unknown[] }[] }
}

function ev(session: Session, query: string) {
  const url = `/x?${query}`
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof driversHandler>[0]
}

const admin = (): Session =>
  ({ teammateId: adminId, email: 'admin@p.test', displayName: 'Admin', role: 'platform-admin', regionId, orgPath: 'p', issuedAt: new Date().toISOString() }) as unknown as Session

async function drivers(query: string): Promise<DriversResp> {
  return (await driversHandler(ev(admin(), query))) as unknown as DriversResp
}

function expectedOrder(): string[] {
  return [...usdById.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([id]) => id)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('pp', 'People Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='pp'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'p'::ltree, 'p', 'P', 'bu', true)`
  const [{ id: unitId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='p'`

  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('oid-admin', 'admin@p.test', 'Admin', ${regionId}::uuid, ${unitId}::uuid, 'platform-admin', true)`
  ;[{ id: adminId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='admin@p.test'`
  await grantReportAccess(t.client, adminId)

  const people: { email: string; name: string; usd: number }[] = []
  for (let i = 0; i < 60; i++) {
    people.push({ email: `p${String(i).padStart(2, '0')}@p.test`, name: `Person ${String(i).padStart(2, '0')}`, usd: 100 - Math.floor(i / 2) })
  }
  people.push({ email: 'pct@p.test', name: 'Ann 100%_off', usd: 5 })
  people.push({ email: 'plain@p.test', name: 'Ann 100x0ff', usd: 4 })

  for (const p of people) {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + p.email}, ${p.email}, ${p.name}, ${regionId}::uuid, ${unitId}::uuid, true)`
    const [{ id }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${p.email}`
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${id}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, 'h', 'P')`
    const [{ inst }] = await t.client<{ inst: string }[]>`SELECT instance_id::text AS inst FROM instance_attestation WHERE teammate_id=${id}::uuid`
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${id}::uuid, ${regionId}::uuid, ${unitId}::uuid, NULL::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${p.usd}, 'tier-1', 'estimated', '2026-07-02T00:00:00Z'::timestamptz, ${'conv-' + id})`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('src-anthropic', 'anthropic', ${id}::uuid, ${p.email}, '2026-07-02'::date, 'claude-code', 'claude-opus-5', 'tokens', ${p.usd},
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('src-github', 'github', ${id}::uuid, ${p.email}, '2026-07-02'::date, 'copilot-cli', NULL, 'tokens', 1000,
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
    usdById.set(id, p.usd)
  }
  await t.client`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('src-anthropic', 'anthropic', NULL, 'ghost@p.test', '2026-07-02'::date, 'claude-code', 'claude-opus-5', 'tokens', 1000,
            ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

const allUsd = () => [...usdById.values()].reduce((a, b) => a + b, 0)

for (const width of ['region', 'all-regions'] as const) {
  const scope = () => (width === 'region' ? `region=${regionId}` : 'region=all')

  describe(`drivers by person, ${width} width: one page at a time`, () => {
    it('the first load is the top 25, with the whole list stated beside it', async () => {
      const d = await drivers(`${JULY}&${scope()}&axis=teammate`)
      expect(d.rows).toHaveLength(25)
      expect(d.rows.map((r) => r.key)).toEqual(expectedOrder().slice(0, 25))
      expect(d.people).toMatchObject({ total: 62, matched: 62 })
      expect(d.people!.totalUsd).toBeCloseTo(allUsd(), 6)
      expect(d.headlineUsd).toBeCloseTo(allUsd(), 6)
      const loaded = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(loaded + d.people!.restUsd!).toBeCloseTo(d.headlineUsd, 6)
      expect(d.rows[0]!.sharePct).toBeCloseTo(100 / allUsd(), 9)
      expect(d.people!.nextCursor).toEqual(expect.any(String))
    })

    it('"Show 50 more" walks everyone exactly once, through the ties, and ends', async () => {
      const seen: string[] = []
      let cursor: string | null = null
      let last: DriversResp | null = null
      for (let page = 0; page < 5; page++) {
        const q = `${JULY}&${scope()}&axis=teammate&limit=${page === 0 ? 25 : 50}` + (cursor ? `&after=${encodeURIComponent(cursor)}` : '')
        last = await drivers(q)
        seen.push(...last.rows.map((r) => r.key))
        const loaded = seen.reduce((a, id) => a + usdById.get(id)!, 0)
        expect(loaded + last.people!.restUsd!).toBeCloseTo(allUsd(), 6)
        cursor = last.people!.nextCursor
        if (!cursor) break
      }
      expect(seen).toEqual(expectedOrder())
      expect(last!.people!.restUsd).toBe(0)
      expect(last!.people!.nextCursor).toBeNull()
    })

    it('"Find a person" filters in SQL, escapes LIKE characters, and does not foot', async () => {
      const d = await drivers(`${JULY}&${scope()}&axis=teammate&q=${encodeURIComponent('100%')}`)
      expect(d.rows.map((r) => r.label)).toEqual(['Ann 100%_off'])
      expect(d.people).toMatchObject({ total: 62, matched: 1, restUsd: null, nextCursor: null })
      expect(d.headlineUsd).toBeCloseTo(allUsd(), 6)

      const byEmail = await drivers(`${JULY}&${scope()}&axis=teammate&q=P0`)
      expect(byEmail.people!.matched).toBe(10)
      expect(byEmail.rows.map((r) => r.key)).toEqual(expectedOrder().filter((id) => byEmail.rows.some((r) => r.key === id)))
    })

    it('a malformed cursor is a 400, and a page is never over 50', async () => {
      await expect(drivers(`${JULY}&${scope()}&axis=teammate&after=bm90LWEtY3Vyc29y`)).rejects.toMatchObject({ statusCode: 400 })
      await expect(drivers(`${JULY}&${scope()}&axis=teammate&limit=51`)).rejects.toMatchObject({ statusCode: 400 })
    })

    it('the billed lane pages the same way; the meter and the unnamed charge stay where they belong', async () => {
      const d = await drivers(`${JULY}&${scope()}&axis=teammate&lane=chargeback`)
      expect(d.rows).toHaveLength(25)
      const ghost = width === 'all-regions' ? 1000 : 0
      expect(d.people!.total).toBe(width === 'all-regions' ? 63 : 62)
      expect(d.headlineUsd).toBeCloseTo(allUsd() + ghost, 6)
      if (ghost) expect(d.rows[0]!.label).toBe('Not yet attributed to a person')
      const loaded = d.rows.reduce((a, r) => a + r.usd, 0)
      expect(loaded + d.people!.restUsd!).toBeCloseTo(d.headlineUsd, 6)
      const pageKeys = new Set(d.rows.map((r) => r.key))
      const github = d.billedLane!.arms.find((a) => a.provider === 'github')!
      expect(github.totalUsd).toBeCloseTo(62 * 1000, 6)
      expect(github.rows.length).toBeGreaterThan(0)
      for (const r of github.rows as { key: string }[]) expect(pageKeys.has(r.key)).toBe(true)

      const searchedResp = await drivers(`${JULY}&${scope()}&axis=teammate&lane=chargeback&q=${encodeURIComponent('100%')}`)
      expect(searchedResp.rows.map((r) => r.label)).toEqual(['Ann 100%_off'])
      for (const arm of searchedResp.billedLane!.arms) {
        expect((arm.rows as { key: string }[]).map((r) => r.key)).toEqual(searchedResp.rows.map((r) => r.key))
      }
      expect(searchedResp.billedLane!.arms.find((a) => a.provider === 'github')!.totalUsd).toBeCloseTo(62 * 1000, 6)
      const anthropic = d.billedLane!.arms.find((a) => a.provider === 'anthropic')!
      expect(anthropic.totalUsd).toBeCloseTo(allUsd() + ghost, 6)
    })

    it('a search that matches more than a page continues with its own cursor', async () => {
      const first = await drivers(`${JULY}&${scope()}&axis=teammate&q=Person&limit=25`)
      expect(first.people).toMatchObject({ matched: 60, restUsd: null })
      const next = await drivers(
        `${JULY}&${scope()}&axis=teammate&q=Person&limit=50&after=${encodeURIComponent(first.people!.nextCursor!)}`,
      )
      const walked = [...first.rows, ...next.rows].map((r) => r.key)
      const persons = expectedOrder().filter((id) => usdById.get(id)! >= 71)
      expect(walked).toEqual(persons)
      expect(next.people!.nextCursor).toBeNull()
    })

    it('concentration is computed in SQL and equals the shared definition over everyone', async () => {
      const d = await drivers(`${JULY}&${scope()}&axis=teammate`)
      const expected = computeConcentration([...usdById.values()].sort((a, b) => b - a))
      expect(d.concentration).toBeDefined()
      expectSameConcentration(d.concentration!, expected)
    })
  })
}

describe('what rides the first page only, and exports', () => {
  it('at the region width a later page and a search carry no concentration', async () => {
    const first = await drivers(`${JULY}&region=${regionId}&axis=teammate`)
    expect(first.concentration).toBeDefined()
    const later = await drivers(`${JULY}&region=${regionId}&axis=teammate&limit=50&after=${encodeURIComponent(first.people!.nextCursor!)}`)
    expect(later.concentration).toBeUndefined()
    const searched = await drivers(`${JULY}&region=${regionId}&axis=teammate&q=Ann`)
    expect(searched.concentration).toBeUndefined()
  })

  it('an export of the billed list is every person and every arm row', async () => {
    const all = await fetchAcrossDrivers(t.db, { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' }, 'teammate', 'chargeback', { people: EVERY_PERSON })
    expect(all.rows).toHaveLength(63)
    expect(all.people!.nextCursor).toBeNull()
    expect(all.billedLane!.arms.find((a) => a.provider === 'github')!.rows).toHaveLength(62)
  })
})

describe('drivers on other axes are not paged', () => {
  it('the project axis carries no people block and no concentration at the region width', async () => {
    const d = await drivers(`${JULY}&region=${regionId}&axis=project`)
    expect(d.people).toBeUndefined()
    expect(d.concentration).toBeUndefined()
  })
})

function expectSameConcentration(got: ReturnType<typeof computeConcentration>, want: ReturnType<typeof computeConcentration>) {
  expect(got.activeUsers).toBe(want.activeUsers)
  expect(got.totalUsd).toBeCloseTo(want.totalUsd, 6)
  for (const k of ['top1', 'top5', 'top10', 'medianUsd'] as const) expect(got[k]).toBeCloseTo(want[k], 9)
  expect(got.cohorts.map((c) => [c.key, c.count])).toEqual(want.cohorts.map((c) => [c.key, c.count]))
  got.cohorts.forEach((c, i) => {
    expect(c.label).toBe(want.cohorts[i]!.label)
    expect(c.totalUsd).toBeCloseTo(want.cohorts[i]!.totalUsd, 6)
    expect(c.sharePct).toBeCloseTo(want.cohorts[i]!.sharePct, 9)
  })
  expect(got.segments.map((s) => [s.key, s.label, s.count])).toEqual(want.segments.map((s) => [s.key, s.label, s.count]))
  got.segments.forEach((s, i) => {
    const w = want.segments[i]!
    expect(s.totalUsd).toBeCloseTo(w.totalUsd, 6)
    expect(s.sharePct).toBeCloseTo(w.sharePct, 9)
    expect(s.avgUsd).toBeCloseTo(w.avgUsd, 6)
    expect(s.medianUsd).toBeCloseTo(w.medianUsd, 6)
  })
}

describe('fetchConcentrationSql matches computeConcentration', () => {
  const sizes = [...Array.from({ length: 40 }, (_, i) => i + 1), 99, 100, 101, 207, 1000]
  let seed = 42
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)

  for (const n of sizes) {
    it(`n = ${n}`, async () => {
      const costs = Array.from({ length: n }, () => Math.round(rand() ** 3 * 50_000) / 100)
      costs.push(0)
      const got = await fetchConcentrationSql(t.db, sql`SELECT unnest(${sql.param(costs.map(String))}::text[])::numeric AS cost`)
      const want = computeConcentration(costs.filter((c) => c > 0).sort((a, b) => b - a))
      expectSameConcentration(got, want)
    })
  }

  it('no people with money is the empty statistic', async () => {
    const got = await fetchConcentrationSql(t.db, sql`SELECT unnest(${sql.param(['0', '0'])}::text[])::numeric AS cost`)
    expect(got).toEqual(computeConcentration([]))
  })
})

describe('the per-person KPI is computed in SQL (step 2)', () => {
  it('equals the shared definition over the per-person totals the old query read', async () => {
    const window = { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' }
    const old = await t.client<{ cost: string; emitting: boolean }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS cost, bool_or(usage_provenance = 'otel-emitted') AS emitting
      FROM v_usage_rollup_current
      WHERE day >= '2026-07-01'::date AND day < '2026-08-01'::date
      GROUP BY teammate_id
      HAVING COALESCE(SUM(cost_usd), 0) > 0`
    expect(old.length).toBeGreaterThan(50)
    const want = computeConcentration(old.map((r) => Number(r.cost)).sort((a, b) => b - a))

    const got = await fetchPerPerson(t.db, wholeCompanyUsage, window)
    expect(got.medianUsd).toBeCloseTo(want.medianUsd, 6)
    expect(got.top1).toBeCloseTo(want.top1, 9)
    expect(got.top5).toBeCloseTo(want.top5, 9)
    expect(got.top10).toBeCloseTo(want.top10, 9)
    expect(got.emittingPeople).toBe(old.filter((r) => r.emitting).length)
  })

  it('the month-over-month operands come from the same count: everyone active in July, no one in August', async () => {
    const old = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM (
        SELECT 1 FROM v_usage_rollup_current
        WHERE day >= '2026-07-01'::date AND day < '2026-07-06'::date
        GROUP BY teammate_id HAVING COALESCE(SUM(cost_usd), 0) > 0) p`
    const july = Number(old[0]!.n)
    expect(july).toBeGreaterThan(50)
    const got = await fetchPerPerson(t.db, wholeCompanyUsage, { startIso: '2026-08-01T00:00:00.000Z', endIso: '2026-08-06T00:00:00.000Z' }, {
      momMonthRange: monthRangeUtc('2026-08'),
      asOfDate: '2026-08-05',
    })
    expect(got.peopleMomDelta).toBe(-july)
    expect(got.medianMomDeltaPct).toBe(-1)
  })

  it('an empty window is a zero median and no one emitting', async () => {
    const got = await fetchPerPerson(t.db, wholeCompanyUsage, { startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-02-01T00:00:00.000Z' })
    expect(got).toMatchObject({ medianUsd: 0, top1: 0, top5: 0, top10: 0, emittingPeople: 0 })
  })
})
