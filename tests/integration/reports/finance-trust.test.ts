// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import trustHandler from '../../../server/api/v1/reports/finance/trust.get'
import type { FinanceTrust } from '../../../shared/reports/finance-trust'
import { createCapturingDb, type CapturingDb } from '../volume/harness'

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))

vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const REQUEST_STATEMENT_CEILING = 12
const IS_CONTEXT = /set_config\('(app\.user_region_id|work_mem)'/

const REGION = '9a1e0000-0000-4000-8000-0000000000a1'
const UNIT = '9a1e0000-0000-4000-8000-0000000000b1'
const ADMIN = '9a1e0000-0000-4000-8000-0000000000c1'
const FINANCE = '9a1e0000-0000-4000-8000-0000000000c2'
const PLAIN = '9a1e0000-0000-4000-8000-0000000000c3'
const ALICE = '9a1e0000-0000-4000-8000-0000000000c4'
const ENT = '9a1e0000-0000-4000-8000-0000000000e1'

let t: TestDb
let capture: CapturingDb
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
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
  return e as unknown as Parameters<typeof trustHandler>[0]
}
const sess = (role: string, teammateId: string): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId: REGION, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session)

const asAdmin = () => sess('platform-admin', ADMIN)
const asFinance = () => sess('developer', FINANCE)
const asPlain = () => sess('developer', PLAIN)
const countStatements = async (s: Session, query: string) => {
  capture.drain()
  await trustHandler(ev(s, query))
  return capture.drain().filter((x) => !IS_CONTEXT.test(x.text)).length
}
const run = async (s: Session, query: string) => (await trustHandler(ev(s, query))) as unknown as FinanceTrust

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  capture = createCapturingDb(t.url)
  hoisted.db = capture.db
  delete process.env.NUXT_PREVIEW_FEATURES
  const c = t.client

  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'ra', 'Region A')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'a'::ltree, 'a', 'Practice A', 'bu', true)`
  await c`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, is_active) VALUES
    (${ADMIN}::uuid, 'oid-admin', 'admin@a.test', 'Admin', 'platform-admin', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${FINANCE}::uuid, 'oid-fin', 'fin@a.test', 'Fin', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${PLAIN}::uuid, 'oid-plain', 'plain@a.test', 'Plain', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${ALICE}::uuid, 'oid-alice', 'alice@a.test', 'Alice', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true)`
  await grantReportAccess(c, ADMIN)
  await grantReportAccess(c, FINANCE, 'finance')

  for (const [day, cost] of [['2026-05-05', 40], ['2026-04-05', 25]] as const) {
    await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ALICE}::uuid, ${day}::date, 'claude-code', 100, 100, ${cost}, 'anthropic-analytics-api', false)`
  }

  await c`INSERT INTO provider_enterprise (id, provider, external_id, display_name) VALUES (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X')`
  const fact = (login: string, day: string, usd: number) => c`
    INSERT INTO provider_usage_fact (source, provider, provider_enterprise_id, teammate_id, actor_ref, date, tool, cost_type, cost_usd)
    VALUES ('copilot-test', 'github', ${ENT}::uuid, NULL, ${login}, ${day}::date, 'copilot-cli', 'ai-credits', ${usd})`
  await fact('Octo', '2026-05-05', 10)
  await fact('octo', '2026-05-06', 5)
  await fact('cat', '2026-05-06', 6)
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
})

describe('GET /reports/finance/trust', () => {
  it('lets an admin see the unmatched Copilot accounts with the Match them link and the feed setup link', async () => {
    const r = await run(asAdmin(), 'month=2026-05')
    expect(r.headline).toContain('May 2026')
    expect(r.rows.map((x) => x.source)).toEqual(['anthropic', 'github'])
    const gh = r.rows.find((x) => x.source === 'github')!
    expect(gh.missing).toBe('Separately, $21 of Copilot usage from 2 accounts has no person. This is usage, not part of the bill gap.')
    expect(gh.action).toEqual({ label: 'Match them', href: `/admin/reconciliation?tab=providers&unresolved=${ENT}` })
    expect(r.givingBack.systemAccess).toEqual({ label: 'Set up the project cost feed', href: '/admin/system-access' })
    expect(r.givingBack.adminNote).toBeNull()
    expect(r.nothingMissing).toBe(false)
    expect(r.headline).toContain('GitHub Copilot: $21 of usage not matched to a person')
  })

  it('shows a finance report-grant holder the same figures with no admin link', async () => {
    const r = await run(asFinance(), 'month=2026-05')
    const gh = r.rows.find((x) => x.source === 'github')!
    expect(gh.missing).toContain('$21 of Copilot usage from 2 accounts has no person.')
    expect(gh.action).toBeNull()
    expect(r.givingBack.systemAccess).toBeNull()
    expect(JSON.stringify(r)).not.toContain('/admin/')
    expect(r.givingBack.adminNote).toBe('An admin can set up the project cost feed under Admin, System access.')
  })

  it('refuses a teammate with no report grant', async () => {
    await expect(trustHandler(ev(asPlain(), 'month=2026-05'))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('says nothing is missing for a month where every source is explained', async () => {
    const r = await run(asAdmin(), 'month=2026-04')
    expect(r.nothingMissing).toBe(true)
    expect(r.explainedPct).toBe(100)
    expect(r.headline).toBe('TokenScope explains 100% of what the providers billed in April 2026. Nothing is missing.')
    expect(r.rows.every((x) => x.missing === null && x.action === null)).toBe(true)
  })

  it('stays inside the statement ceiling with the preview off', async () => {
    expect(await countStatements(asAdmin(), 'month=2026-05')).toBeLessThanOrEqual(REQUEST_STATEMENT_CEILING)
  })

  it('rejects a malformed month', async () => {
    await expect(trustHandler(ev(asAdmin(), 'month=2026-13'))).rejects.toBeTruthy()
  })

  it.each(['from=2026-05-02&to=2026-05-31', 'from=2026-05-01&to=2026-05-30', 'from=2026-04-15&to=2026-05-15', 'from=2026-05-01'])(
    'rejects a range that is not one whole month: %s',
    async (q) => {
      await expect(trustHandler(ev(asAdmin(), q))).rejects.toMatchObject({ statusCode: 400 })
    },
  )

  it('answers a range that spans exactly one whole month as that month', async () => {
    const r = await run(asAdmin(), 'from=2026-05-01&to=2026-05-31')
    expect(r.headline).toContain('May 2026')
    expect(r).toEqual(await run(asAdmin(), 'month=2026-05'))
  })
})

describe('GET /reports/finance/trust with the Microsoft preview on', () => {
  beforeAll(async () => {
    process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
    const c = t.client
    await c`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
    await c`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-00000000aaaa', 'Contoso')`
    await c`INSERT INTO m365_service_day (day, state) VALUES ('2026-05-29', 'complete'), ('2026-05-30', 'provisional')`
    await c`INSERT INTO m365_user_day (day, state, people, credits, not_ingested, not_ingested_credits)
      VALUES ('2026-05-29', 'complete', 10, 100, 2, 20)`
    await c`INSERT INTO m365_seat_read (read_at, rows, licences_read_at) VALUES ('2026-06-02T08:00:00Z', 5, '2026-06-02T08:00:00Z')`
    await c`INSERT INTO m365_seat_unit (org_unit_id, region_id, seats) VALUES (${UNIT}::uuid, ${REGION}::uuid, 5), (NULL, NULL, 3)`
  })

  afterAll(async () => {
    delete process.env.NUXT_PREVIEW_FEATURES
    const c = t.client
    for (const tbl of ['m365_seat_unit', 'm365_seat_read', 'm365_user_day', 'm365_service_day', 'm365_tenant', 'preview_feature_setting']) {
      await c.unsafe(`DELETE FROM ${tbl}`)
    }
  })

  it('adds the credits and seats rows, each marked preview, with Microsoft delay and people not added yet', async () => {
    const r = await run(asAdmin(), 'month=2026-05')
    expect(r.rows.map((x) => x.source)).toEqual(['anthropic', 'github', 'm365-credits', 'm365-seats'])
    const credits = r.rows.find((x) => x.source === 'm365-credits')!
    expect(credits.preview).toBe(true)
    expect(credits.delayNote).toBe("Microsoft's delay")
    expect(credits.countedUpTo).toBe('2026-05-30')
    expect(credits.missing).toContain('2 people a day not added yet')
    expect(credits.action).toEqual({ label: 'Open Diagnostics', href: '/admin/diagnostics' })
    const seats = r.rows.find((x) => x.source === 'm365-seats')!
    expect(seats.preview).toBe(true)
    expect(seats.explained).toBe('8 seats')
    expect(seats.missing).toBe('3 seats belong to people TokenScope does not have.')
  })

  it('stays inside the statement ceiling with the preview on', async () => {
    expect(await countStatements(asAdmin(), 'month=2026-05')).toBeLessThanOrEqual(REQUEST_STATEMENT_CEILING)
  })

  it('keeps Diagnostics out of a finance reader\'s answer', async () => {
    const r = await run(asFinance(), 'month=2026-05')
    expect(r.rows.some((x) => x.source === 'm365-credits')).toBe(true)
    expect(JSON.stringify(r)).not.toContain('/admin/')
  })
})
