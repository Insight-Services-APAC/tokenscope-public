// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomBytes } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'
import { personalRemovalStatus, runPersonalFieldRemoval } from '../../../server/identity/personal-removal'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'

let t: TestDb
let regionId = ''
let unitA = ''
let unitB = ''
let previousKey: string | undefined

const OLD_JOIN = '2024-01-15T00:00:00Z'
const DAY_ONE = '2024-02-10'
const DAY_TWO = '2024-03-12'
const SHARED_EMAIL = 'shared-device@totals.test'

interface Totals {
  company: Record<string, number>
  unit: Record<string, number>
}

async function totals(): Promise<Totals> {
  const company = await t.client<{ month: string; usd: string }[]>`
    SELECT to_char(ts_event AT TIME ZONE 'UTC', 'YYYY-MM') AS month, SUM(cost_usd)::text AS usd
      FROM v_complete_usage GROUP BY 1 ORDER BY 1`
  const unit = await t.client<{ month: string; unit: string; usd: string }[]>`
    SELECT to_char(ts_event AT TIME ZONE 'UTC', 'YYYY-MM') AS month, org_unit_id::text AS unit, SUM(cost_usd)::text AS usd
      FROM v_complete_usage GROUP BY 1, 2 ORDER BY 1, 2`
  return {
    company: Object.fromEntries(company.map((r) => [r.month, Number(r.usd)])),
    unit: Object.fromEntries(unit.map((r) => [`${r.month}/${r.unit}`, Number(r.usd)])),
  }
}

beforeAll(async () => {
  previousKey = process.env.NUXT_HMAC_SESSION_KEY
  process.env.NUXT_HMAC_SESSION_KEY = randomBytes(48).toString('base64')
  resetHmacKeyForTests()
  t = await startTestDb()

  await t.client`INSERT INTO region (code, display_name) VALUES ('tot', 'Totals Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='tot'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'tot.a'::ltree, 'tot-a', 'Unit A', 'practice', true),
           (${regionId}::uuid, 'tot.b'::ltree, 'tot-b', 'Unit B', 'practice', true)`
  ;[{ id: unitA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='tot-a'`
  ;[{ id: unitB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='tot-b'`

  const [real] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, joined_at, signed_in_at)
    VALUES ('oid-tot-real', ${SHARED_EMAIL}, 'Device Person', ${regionId}::uuid, ${unitA}::uuid, ${OLD_JOIN}::timestamptz, NULL)
    RETURNING id::text AS id`
  const [shadow] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, provisional)
    VALUES ('provisional:tot-shadow', ${SHARED_EMAIL}, ${SHARED_EMAIL}, 'developer', ${regionId}::uuid, ${unitA}::uuid, true)
    RETURNING id::text AS id`
  const [plain] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, joined_at, signed_in_at)
    VALUES ('oid-tot-plain', 'plain@totals.test', 'Plain Person', ${regionId}::uuid, ${unitB}::uuid, ${OLD_JOIN}::timestamptz, NULL)
    RETURNING id::text AS id`
  const [inst] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, attestation_state, identity_state, claimed_email)
    VALUES (gen_random_uuid(), 'provisional:tot-shadow', ${shadow!.id}::uuid, 'claude-code',
            ${regionId}::uuid, ${unitA}::uuid, 'unassigned', 'provisional', ${SHARED_EMAIL})
    RETURNING instance_id::text AS id`

  const session = async (day: string, cost: number) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state, billing_lane)
      VALUES (${inst!.id}::uuid, ${shadow!.id}::uuid, ${regionId}::uuid, ${unitA}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
              (${day}::date + time '12:00') AT TIME ZONE 'UTC', ${'conv-' + day}, 'provisional', 'provider-billed')`
  }
  await session(DAY_ONE, 4)
  await session(DAY_TWO, 3)

  const providerDay = async (id: string, day: string, cost: number) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source)
      VALUES (${id}::uuid, ${day}::date, 'claude-code', 1000, 1000, ${cost}, 'anthropic-analytics-api')`
  }
  await providerDay(real!.id, DAY_ONE, 10)
  await providerDay(real!.id, DAY_TWO, 10)
  await providerDay(plain!.id, DAY_ONE, 5)
  await providerDay(plain!.id, DAY_TWO, 6)

  await reconcileUnaccountedUsage(t.db, { startDate: DAY_ONE, endDate: DAY_TWO })
  await t.client`DELETE FROM directory_roster_read`
  await t.client`INSERT INTO directory_roster_read (singleton, read_at, users) VALUES (true, now() - interval '1 hour', 1)`
}, 180_000)

afterAll(async () => {
  if (previousKey === undefined) delete process.env.NUXT_HMAC_SESSION_KEY
  else process.env.NUXT_HMAC_SESSION_KEY = previousKey
  resetHmacKeyForTests()
  await stopTestDb(t)
}, 30_000)

describe('removing personal fields never moves a total', () => {
  it('leaves every month, company and Business Unit total of the usage view as it was', async () => {
    const before = await totals()
    expect(Object.keys(before.company).length).toBe(2)
    expect(before.company['2024-02']).toBeGreaterThan(0)
    expect(before.company['2024-03']).toBeGreaterThan(0)

    const res = await runPersonalFieldRemoval(t.db, { enabled: true, retentionMonths: 13 })
    expect(res.removed, JSON.stringify((await personalRemovalStatus(t.db, { enabled: true, retentionMonths: 13 })).kept)).toBe(1)

    const [plain] = await t.client<{ removed: boolean }[]>`
      SELECT personal_removed_at IS NOT NULL AS removed FROM teammate WHERE entra_oid = 'oid-tot-plain'`
    const [real] = await t.client<{ removed: boolean }[]>`
      SELECT personal_removed_at IS NOT NULL AS removed FROM teammate WHERE entra_oid = 'oid-tot-real'`
    expect(plain!.removed).toBe(true)
    expect(real!.removed).toBe(false)

    expect(await totals()).toEqual(before)
  })

  it('keeps the person whose unconfirmed install shares their email, and says why', async () => {
    const status = await personalRemovalStatus(t.db, { enabled: true, retentionMonths: 13 })
    expect(status.kept.find((k) => k.key === 'stand-in')?.count).toBe(1)
  })
})
