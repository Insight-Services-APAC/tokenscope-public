// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import readinessGet from '../../../server/api/v1/admin/reporting-readiness/[month].get'
import type { RecordingReadiness } from '../../../shared/reports/recording-readiness'

const REGION = '9a1e0000-0000-4000-8000-0000000000a1'
const UNIT = '9a1e0000-0000-4000-8000-0000000000b1'
const ADMIN = '9a1e0000-0000-4000-8000-0000000000c1'
const PLAIN = '9a1e0000-0000-4000-8000-0000000000c3'
const ALICE = '9a1e0000-0000-4000-8000-0000000000c4'
const ENT = '9a1e0000-0000-4000-8000-0000000000e1'

let t: TestDb

const ev = (session: Session, month: string) => {
  const url = `/api/v1/admin/reporting-readiness/${month}`
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: { month } },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof readinessGet>[0]
}
const sess = (role: string, teammateId: string): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId: REGION, orgPath: 'a', issuedAt: new Date().toISOString() } as unknown as Session)

const run = async (month: string) => (await readinessGet(ev(sess('platform-admin', ADMIN), month))) as unknown as RecordingReadiness
const ENT2 = '9a1e0000-0000-4000-8000-0000000000e2'
const cover = (from: string, to: string) =>
  t.client`INSERT INTO billed_day_coverage (provider, day, covered_at)
    SELECT 'anthropic', d::date, now() FROM generate_series(${from}::date, ${to}::date, interval '1 day') d`
const check = (r: RecordingReadiness, id: string) => r.checks.find((c) => c.id === id)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const c = t.client
  await c`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'ra', 'Region A')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'a'::ltree, 'a', 'Practice A', 'bu', true)`
  await c`INSERT INTO teammate (id, entra_oid, email, display_name, role, region_id, org_unit_id, is_active) VALUES
    (${ADMIN}::uuid, 'oid-admin', 'admin@a.test', 'Admin', 'platform-admin', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${PLAIN}::uuid, 'oid-plain', 'plain@a.test', 'Plain', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true),
    (${ALICE}::uuid, 'oid-alice', 'alice@a.test', 'Alice', 'developer', ${REGION}::uuid, ${UNIT}::uuid, true)`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM copilot_pool_bill`
  await t.client`DELETE FROM billed_day_coverage`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM provider_org`
  await t.client`DELETE FROM provider_enterprise`
})

describe('GET /admin/reporting-readiness/:month', () => {
  it('refuses anyone who is not a platform admin', async () => {
    await expect(readinessGet(ev(sess('developer', PLAIN), '2026-04'))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('rejects a malformed month', async () => {
    await expect(readinessGet(ev(sess('platform-admin', ADMIN), '2026-13'))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('reads an empty install: past month settled, no Anthropic bill, no Copilot check, nothing unmatched', async () => {
    const r = await run('2026-04')
    expect(check(r, 'days-settled')!.ok).toBe(true)
    expect(check(r, 'anthropic-bill')!.ok).toBe(false)
    expect(check(r, 'copilot-bill')).toBeUndefined()
    expect(check(r, 'unmatched-spend')!.ok).toBe(true)
  })

  it('a month that has not ended is not settled', async () => {
    const r = await run('2999-01')
    expect(check(r, 'days-settled')!.ok).toBe(false)
  })

  it('sees the Anthropic bill once spend for the month has landed, and only for that month', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ALICE}::uuid, '2026-04-05'::date, 'claude-code', 100, 100, 25, 'anthropic-analytics-api', false)`
    await cover('2026-04-01', '2026-04-30')
    expect(check(await run('2026-04'), 'anthropic-bill')!.ok).toBe(true)
    expect(check(await run('2026-03'), 'anthropic-bill')!.ok).toBe(false)
  })

  it('calls a fully covered month with no spend a bill that has arrived, since a month can bill $0', async () => {
    await cover('2026-04-01', '2026-04-30')
    expect(check(await run('2026-04'), 'anthropic-bill')!.ok).toBe(true)
  })

  it('does not call a month with spend but incomplete coverage a bill that has arrived', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ALICE}::uuid, '2026-04-05'::date, 'claude-code', 100, 100, 25, 'anthropic-analytics-api', false)`
    await cover('2026-04-01', '2026-04-20')
    expect(check(await run('2026-04'), 'anthropic-bill')!.ok).toBe(false)
  })

  it('passes the Copilot bill only when every connected enterprise has its bill', async () => {
    await t.client`INSERT INTO provider_enterprise (id, provider, external_id, display_name, reconciliation_mode) VALUES
      (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X', 'reconciled'), (${ENT2}::uuid, 'github', 'ent-y', 'Enterprise Y', 'reconciled')`
    await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-04-01'::date, ${ENT}::uuid, NULL, NULL, 2, 40, 0, 100, 15)`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(false)
    await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-04-01'::date, ${ENT2}::uuid, NULL, NULL, 2, 40, 0, 100, 15)`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(true)
  })

  it('leaves the Copilot check out when the only enterprise is indicative, since the bill worker collects reconciled enterprises only', async () => {
    await t.client`INSERT INTO provider_enterprise (id, provider, external_id, display_name) VALUES (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X')`
    expect(check(await run('2026-04'), 'copilot-bill')).toBeUndefined()
  })

  it('ignores a pending bill row left by an enterprise that is now indicative', async () => {
    await t.client`INSERT INTO provider_enterprise (id, provider, external_id, display_name, reconciliation_mode) VALUES
      (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X', 'reconciled'), (${ENT2}::uuid, 'github', 'ent-y', 'Enterprise Y', 'indicative')`
    await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-04-01'::date, ${ENT}::uuid, NULL, NULL, 2, 40, 0, 100, 15), ('2026-04-01'::date, ${ENT2}::uuid, NULL, NULL, 2, NULL, NULL, 100, 15)`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(true)
  })

  it('passes the Copilot bill when a reconciled enterprise has a bill row whose amounts are $0', async () => {
    await t.client`INSERT INTO provider_enterprise (id, provider, external_id, display_name, reconciliation_mode) VALUES (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X', 'reconciled')`
    await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-04-01'::date, ${ENT}::uuid, NULL, NULL, 0, 0, 0, 0, 0)`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(true)
  })

  it('shows the Copilot check once Copilot is connected, failing until a bill row lands', async () => {
    await t.client`INSERT INTO provider_enterprise (id, provider, external_id, display_name, reconciliation_mode) VALUES (${ENT}::uuid, 'github', 'ent-x', 'Enterprise X', 'reconciled')`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(false)
    await t.client`INSERT INTO copilot_pool_bill (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats, license_net_usd, overage_net_usd, included_allowance_usd, usage_gross_usd)
      VALUES ('2026-04-01'::date, ${ENT}::uuid, NULL, NULL, 2, 40, 0, 100, 15)`
    expect(check(await run('2026-04'), 'copilot-bill')!.ok).toBe(true)
    expect(check(await run('2026-03'), 'copilot-bill')!.ok).toBe(false)
  })

  it('leaves the placement check out when no top of the organisation is set', async () => {
    const r = await run('2026-04')
    expect(check(r, 'placement')).toBeUndefined()
  })
})
