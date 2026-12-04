// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  clampedFinance,
  clampedUsage,
  wholeCompanyFinance,
  wholeCompanyUsage,
} from '../../../server/reporting/engine/scope'
import { fetchDrivers } from '../../../server/reporting/engine/drivers'

const GOLDEN_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'fixtures',
  'billed-lane-drivers.golden.json',
)

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
let alice = ''
let bob = ''
let projAtlas = ''

const WIN = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-06-05T00:00:00.000Z' }
const MONTH_WIN = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }

const OPUS_USD = 411.25
const SONNET_USD = 88.5
const NOMODEL_USD = 17.75
const BOB_OPUS_USD = 260.5
const COPILOT_CREDITS_USD = 913.4
const COPILOT_LICENSE_USD = 137.5
const COPILOT_OVERAGE_USD = 64.25
const COPILOT_UNCLASSIFIED_USD = 9.75

async function fact(over: {
  provider?: string
  model?: string | null
  date?: string
  tool?: string
  costUsd?: number | null
  input?: number | null
  requests?: number | null
  teammate?: string
  region?: string
  unit?: string
}): Promise<void> {
  const isCost = over.costUsd != null
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
       input_tokens, requests, region_id, org_unit_id, cost_owning_unit_id)
    VALUES (
      ${'src-' + (over.provider ?? 'anthropic')},
      ${over.provider ?? 'anthropic'},
      ${over.teammate ?? alice}::uuid,
      'actor@x.test',
      ${over.date ?? '2026-06-02'}::date,
      ${over.tool ?? 'claude-code'},
      ${over.model === undefined ? 'claude-opus-5' : over.model},
      ${isCost ? 'tokens' : null},
      ${isCost ? over.costUsd : null},
      ${isCost ? null : (over.input ?? null)},
      ${isCost ? null : (over.requests ?? null)},
      ${over.region ?? regionA}::uuid,
      ${over.unit ?? unitA}::uuid,
      ${over.unit ?? unitA}::uuid)`
}

beforeAll(async () => {
  t = await startTestDb()

  await t.client`INSERT INTO region (code, display_name) VALUES ('gia', 'Golden A'), ('gib', 'Golden B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='gia'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='gib'`

  const mkUnit = async (region: string, code: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${code}::ltree, ${code}, ${'Unit ' + code}, 'practice', true)`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return u!.id
  }
  unitA = await mkUnit(regionA, 'giua')
  unitB = await mkUnit(regionB, 'giub')

  const mkTeammate = async (region: string, unit: string, email: string, name: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + email}, ${email}, ${name}, ${region}::uuid, ${unit}::uuid, true)`
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return m!.id
  }
  alice = await mkTeammate(regionA, unitA, 'golden-alice@x.test', 'Golden Alice')
  bob = await mkTeammate(regionB, unitB, 'golden-bob@x.test', 'Golden Bob')

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('GI-ATLAS', 'h-gi-atlas', 'Atlas', 'billable', ${regionA}::uuid, ${unitA}::uuid)`
  ;[{ id: projAtlas }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='GI-ATLAS'`

  await fact({ model: 'claude-opus-5', costUsd: OPUS_USD })
  await fact({ model: 'claude-sonnet-5', costUsd: SONNET_USD })
  await fact({ model: null, costUsd: NOMODEL_USD })
  await fact({ model: 'claude-opus-5', costUsd: BOB_OPUS_USD, teammate: bob, region: regionB, unit: unitB })
  await fact({ model: 'claude-opus-5', input: 5000 })
  await fact({ provider: 'github', model: null, tool: 'copilot-cli', costUsd: COPILOT_CREDITS_USD })
  await fact({ provider: 'github', model: 'gpt-5.6-sol', tool: 'copilot-cli', requests: 42 })

  const mkInstance = async (tm: string, region: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${'p-' + tm}, ${tm}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [i] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${tm}::uuid LIMIT 1`
    return i!.id
  }
  const instA = await mkInstance(alice, regionA, unitA)
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens,
       cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instA}::uuid, ${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, ${projAtlas}::uuid, 'claude-code',
            'claude-sonnet-5', 'input', 1000, 40, 'tier-1', 'estimated',
            '2026-06-02T00:00:00Z'::timestamptz, 'sess-golden-alice')`
  await t.client`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source, tagged_at)
    VALUES (${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, ${projAtlas}::uuid,
            '2026-06-03'::date, 'copilot-cli', 60, 0, 'api-reconciled', now())`
  await t.client`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source)
    VALUES (${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, NULL,
            '2026-06-04'::date, 'claude-code', 33, 0, 'api-reconciled')`

  await t.client`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'gi-ent', 'Golden Enterprise')`
  const [{ id: entId }] = await t.client<{ id: string }[]>`
    SELECT id::text AS id FROM provider_enterprise WHERE external_id='gi-ent'`
  await t.client`INSERT INTO copilot_pool_bill
      (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
       license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-06-01'::date, ${entId}::uuid, NULL, ${unitA}::uuid, 5,
            ${COPILOT_LICENSE_USD}, ${COPILOT_OVERAGE_USD}, ${COPILOT_UNCLASSIFIED_USD}, 80, 90)`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

async function snapshot(): Promise<unknown> {
  const shapes = {
    'across:model:WIN': await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'model', 'chargeback'),
    'regional:model:WIN': await fetchDrivers(
      t.db,
      clampedUsage(sql`u.region_id = ${regionA}::uuid`),
      WIN,
      'model',
      'chargeback',
    ),
    'across:model:MONTH_WIN:pool': await fetchDrivers(
      t.db,
      wholeCompanyUsage,
      MONTH_WIN,
      'model',
      'chargeback',
      { financeScope: wholeCompanyFinance, copilotChargeback: true },
    ),
    'regional:model:MONTH_WIN:pool': await fetchDrivers(
      t.db,
      clampedUsage(sql`u.region_id = ${regionA}::uuid`),
      MONTH_WIN,
      'model',
      'chargeback',
      { financeScope: clampedFinance(sql`u.region_id = ${regionA}::uuid`), copilotChargeback: true },
    ),
  }
  return JSON.parse(JSON.stringify(shapes))
}

describe('the billed-lane drivers response is byte-identical to the committed golden', () => {
  it('matches tests/fixtures/billed-lane-drivers.golden.json in full', async () => {
    const live = await snapshot()
    const liveText = JSON.stringify(live, null, 2) + '\n'

    if (process.env.WRITE_GOLDEN) {
      mkdirSync(dirname(GOLDEN_PATH), { recursive: true })
      writeFileSync(GOLDEN_PATH, liveText)
      expect(existsSync(GOLDEN_PATH)).toBe(true)
      return
    }

    expect(
      existsSync(GOLDEN_PATH),
      'golden fixture missing — capture it on the PRE-CHANGE tree with WRITE_GOLDEN=1',
    ).toBe(true)
    const goldenText = readFileSync(GOLDEN_PATH, 'utf8')
    expect(live).toEqual(JSON.parse(goldenText))
    expect(liveText).toBe(goldenText)
  })

  it('the golden actually holds billed money — the comparison is not vacuous', async () => {
    const golden = process.env.WRITE_GOLDEN
      ? (await snapshot() as Record<string, { headlineUsd: number }>)
      : (JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as Record<string, { headlineUsd: number }>)
    expect(golden['across:model:WIN']!.headlineUsd).toBeCloseTo(
      OPUS_USD + SONNET_USD + NOMODEL_USD + BOB_OPUS_USD,
      6,
    )
    expect(golden['regional:model:WIN']!.headlineUsd).toBeCloseTo(
      OPUS_USD + SONNET_USD + NOMODEL_USD,
      6,
    )
  })
})
