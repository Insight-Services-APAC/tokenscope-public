// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import {
  clampedFinance,
  clampedUsage,
  wholeCompanyFinance,
  wholeCompanyUsage,
} from '../../../server/reporting/engine/scope'
import { fetchDrivers, type DriversResult } from '../../../server/reporting/engine/drivers'
import { fetchAcrossDrivers } from '../../../server/reporting/across-regions'
import { BILLED_AXES, type BilledAxis } from '../../../server/reporting/engine/billed-axis'
import { VENDOR_LABELS, VENDOR_LANES } from '../../../shared/usage/vendor'
import { BILLED_NO_MODEL_KEY } from '../../../shared/reports/model-attribution'
import {
  UNALLOCATED_BUDGET_KEY,
  UNALLOCATED_BUDGET_LABEL,
} from '../../../shared/reports/vocabulary'
import type { BilledAxisArm, DriverRow } from '../../../shared/reports/types'
import driversHandler from '../../../server/api/v1/reports/region/drivers.get'
import exportHandler from '../../../server/api/v1/reports/export.get'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
let alice = ''
let bob = ''
let projAtlas = ''

const WIN = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-06-05T00:00:00.000Z' }

const OPUS_USD = 411.25
const SONNET_USD = 88.5
const NOMODEL_USD = 17.75
const BOB_OPUS_USD = 260.5
const COPILOT_CREDITS_USD = 913.4
const ANTHROPIC_BILLED_TOTAL = OPUS_USD + SONNET_USD + NOMODEL_USD + BOB_OPUS_USD

const COPILOT_LICENSE_USD = 137.5
const COPILOT_OVERAGE_USD = 64.25
const COPILOT_UNCLASSIFIED_USD = 9.75
const POOLED_CHARGEBACK_USD = COPILOT_LICENSE_USD + COPILOT_OVERAGE_USD
const BOTH_PROVIDERS_TOTAL = ANTHROPIC_BILLED_TOTAL + POOLED_CHARGEBACK_USD

const MONTH_WIN = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }
const WITH_POOL = { financeScope: wholeCompanyFinance, copilotChargeback: true }

const MAY_WIN = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }
const MAY_ANTHROPIC_USD = 55.25
const FUTURE_MONTH_WIN = { startIso: '2027-01-01T00:00:00.000Z', endIso: '2027-02-01T00:00:00.000Z' }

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

const armById = (d: DriversResult, id: string): BilledAxisArm =>
  d.billedLane!.arms.find((a) => a.id === id)!
const arm = (d: DriversResult, provider: string): BilledAxisArm =>
  armById(d, `${provider}:${provider === 'github' ? 'consumption' : 'billed'}`)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('bda', 'Billed A'), ('bdb', 'Billed B')`
  ;[{ id: regionA }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='bda'`
  ;[{ id: regionB }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='bdb'`

  const mkUnit = async (region: string, code: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${code}::ltree, ${code}, ${'Unit ' + code}, 'practice', true)`
    const [u] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return u!.id
  }
  unitA = await mkUnit(regionA, 'bua')
  unitB = await mkUnit(regionB, 'bub')

  const mkTeammate = async (region: string, unit: string, email: string, name: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + email}, ${email}, ${name}, ${region}::uuid, ${unit}::uuid, true)`
    const [m] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return m!.id
  }
  alice = await mkTeammate(regionA, unitA, 'billed-alice@x.test', 'Billed Alice')
  bob = await mkTeammate(regionB, unitB, 'billed-bob@x.test', 'Billed Bob')

  // why(rbac): grants are keyed on teammate id, not role; no other persona in this file uses this id, so the grant widens nothing else.
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-billed-finops', 'billed-finops@x.test', 'Billed Finops', ${regionA}::uuid, ${unitA}::uuid, true)`
  await grantReportAccess(t.client, '00000000-0000-0000-0000-000000000009')

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('BD-ATLAS', 'h-bd-atlas', 'Atlas', 'billable', ${regionA}::uuid, ${unitA}::uuid)`
  ;[{ id: projAtlas }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='BD-ATLAS'`

  await fact({ model: 'claude-opus-5', costUsd: OPUS_USD })
  await fact({ model: 'claude-sonnet-5', costUsd: SONNET_USD })
  await fact({ model: null, costUsd: NOMODEL_USD })
  await fact({ model: 'claude-opus-5', costUsd: BOB_OPUS_USD, teammate: bob, region: regionB, unit: unitB })
  await fact({ model: 'claude-opus-5', input: 5000 })
  await fact({ model: 'claude-opus-5', costUsd: MAY_ANTHROPIC_USD, date: '2026-05-15' })

  await fact({ provider: 'github', model: null, tool: 'copilot-cli', costUsd: COPILOT_CREDITS_USD })
  await fact({ provider: 'github', model: 'gpt-5.6-sol', tool: 'copilot-cli', requests: 42 })

  const mkInstance = async (tm: string, region: string, unit: string, tool: string) => {
    await t.client`INSERT INTO instance_attestation
        (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), ${'p-' + tm + tool}, ${tm}::uuid, ${tool}, ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [i] = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM instance_attestation
       WHERE teammate_id=${tm}::uuid AND tool=${tool} LIMIT 1`
    return i!.id
  }
  const otel = async (tm: string, region: string, unit: string, usd: number, project: string | null) => {
    const inst = await mkInstance(tm, region, unit, 'claude-code')
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type, tokens,
         cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, ${project}::uuid, 'claude-code',
              'claude-sonnet-5', 'input', 1000, ${usd}, 'tier-1', 'estimated',
              '2026-06-02T00:00:00Z'::timestamptz, ${'sess-' + tm})`
  }
  await otel(alice, regionA, unitA, 40, projAtlas)
  await otel(bob, regionB, unitB, 25, null)

  await t.client`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source, tagged_at)
    VALUES (${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, ${projAtlas}::uuid,
            '2026-06-03'::date, 'copilot-cli', 60, 0, 'api-reconciled', now())`
  await t.client`INSERT INTO unaccounted_usage
      (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source)
    VALUES (${alice}::uuid, ${regionA}::uuid, ${unitA}::uuid, NULL,
            '2026-06-04'::date, 'claude-code', 33, 0, 'api-reconciled')`

  await t.client`INSERT INTO provider_enterprise (provider, external_id, display_name)
    VALUES ('github', 'bd-ent', 'Billed Enterprise')`
  const [{ id: entId }] = await t.client<{ id: string }[]>`
    SELECT id::text AS id FROM provider_enterprise WHERE external_id='bd-ent'`
  await t.client`INSERT INTO copilot_pool_bill
      (month, provider_enterprise_id, provider_org_id, cost_owning_unit_id, seats,
       license_net_usd, overage_net_usd, unclassified_net_usd, included_allowance_usd, usage_gross_usd)
    VALUES ('2026-06-01'::date, ${entId}::uuid, NULL, ${unitA}::uuid, 5,
            ${COPILOT_LICENSE_USD}, ${COPILOT_OVERAGE_USD}, ${COPILOT_UNCLASSIFIED_USD}, 80, 90)`
  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('a billed axis sums to the billed total FOR ITS PROVIDER', () => {
  it.each(BILLED_AXES)('axis %s: the Anthropic arm foots to Anthropic money alone', async (axis) => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'chargeback')
    const anthropic = arm(d, 'anthropic')

    expect(anthropic.measure).toBe('billed')
    expect(anthropic.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(anthropic.totalUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
  })

  it.each(BILLED_AXES)('axis %s: the GitHub arm is CONSUMPTION and foots to its own credits', async (axis) => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'chargeback')
    const github = arm(d, 'github')

    expect(github.measure).toBe('consumption')
    expect(github.totalUsd).toBeCloseTo(COPILOT_CREDITS_USD, 6)
    for (const r of github.rows) expect(r.spendClass).toBe('pooled-usage')
  })

  it.each(BILLED_AXES)('axis %s: Copilot consumption is NEVER inside a figure labelled billed', async (axis) => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'chargeback')

    expect(d.headlineUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(d.billedLane!.billedUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)

    const blindSum = ANTHROPIC_BILLED_TOTAL + COPILOT_CREDITS_USD
    expect(d.headlineUsd).not.toBeCloseTo(blindSum, 2)
    expect(d.billedLane!.billedUsd).not.toBeCloseTo(blindSum, 2)

    expect(d.billedLane!.consumptionUsd).toBeCloseTo(COPILOT_CREDITS_USD, 6)
    for (const r of d.rows) expect(r.spendClass).toBe('billed')
    expect(d.rows.some((r) => Math.abs(r.usd - COPILOT_CREDITS_USD) < 0.005)).toBe(false)
  })

  it('a token-only grain is not a $0 driver row', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'model', 'chargeback')
    expect(d.rows.every((r) => r.usd !== 0)).toBe(true)
  })

  it('names the NULL-model bucket with the BILLED lane vocabulary, not the residual’s', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'model', 'chargeback')
    const nullModel = d.rows.find((r) => r.key === BILLED_NO_MODEL_KEY)!
    expect(nullModel.usd).toBeCloseTo(NOMODEL_USD, 6)
    expect(d.rows.some((r) => r.key === '__null_model')).toBe(false)
  })

  it('threads the scope clamp — region B’s billed money is outside region A', async () => {
    const d = await fetchDrivers(
      t.db,
      clampedUsage(sql`u.region_id = ${regionA}::uuid`),
      WIN,
      'teammate',
      'chargeback',
    )
    expect(d.headlineUsd).toBeCloseTo(OPUS_USD + SONNET_USD + NOMODEL_USD, 6)
    expect(d.rows.some((r) => r.label === 'Billed Bob')).toBe(false)
  })

  it('distinguishes “no rows in this scope” from “nothing derived for this window”', async () => {
    const inScope = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'teammate', 'chargeback')
    expect(arm(inScope, 'anthropic').availability).toBe('present')

    const empty = await fetchDrivers(
      t.db,
      clampedUsage(sql`u.teammate_id = '9a1e0000-0000-4000-8000-00000000dead'::uuid`),
      WIN,
      'teammate',
      'chargeback',
    )
    expect(arm(empty, 'anthropic').availability).toBe('none-in-scope')

    const future = await fetchDrivers(
      t.db,
      wholeCompanyUsage,
      { startIso: '2027-01-01T00:00:00.000Z', endIso: '2027-01-05T00:00:00.000Z' },
      'teammate',
      'chargeback',
    )
    expect(arm(future, 'anthropic').availability).toBe('no-data-yet')
    expect(future.billedLane!.availability).toBe('no-data-yet')
  })
})

describe('the cost-centre chargeback figure carries BOTH providers', () => {
  it('folds the pooled Copilot invoice onto the practice axis, on the same key', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'chargeback', WITH_POOL)

    expect(d.headlineUsd).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)
    expect(d.billedLane!.billedUsd).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)

    expect(d.headlineUsd).not.toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 2)

    const rowA = d.rows.find((r) => r.key === unitA)!
    expect(rowA.usd).toBeCloseTo(OPUS_USD + SONNET_USD + NOMODEL_USD + POOLED_CHARGEBACK_USD, 6)
    expect(d.rows.filter((r) => r.key === unitA)).toHaveLength(1)
    expect(rowA.spendClass).toBe('billed')
  })

  it('names the pooled arm as its own measure and its own relation', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'chargeback', WITH_POOL)
    const pooled = armById(d, 'github:pooled-chargeback')

    expect(pooled.measure).toBe('pooled-chargeback')
    expect(pooled.source).toBe('v_finance_copilot_pool_chargeback')
    expect(pooled.totalUsd).toBeCloseTo(POOLED_CHARGEBACK_USD, 6)
    expect(pooled.availability).toBe('present')

    const credits = armById(d, 'github:consumption')
    expect(credits.measure).toBe('consumption')
    expect(credits.source).toBe('provider_usage_fact')
    expect(credits.totalUsd).toBeCloseTo(COPILOT_CREDITS_USD, 6)
    expect(d.billedLane!.consumptionUsd).toBeCloseTo(COPILOT_CREDITS_USD, 6)
    expect(d.headlineUsd).not.toBeCloseTo(BOTH_PROVIDERS_TOTAL + COPILOT_CREDITS_USD, 2)
  })

  it('never charges the `copilot-unclassified` lane', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'chargeback', WITH_POOL)
    expect(d.headlineUsd).not.toBeCloseTo(BOTH_PROVIDERS_TOTAL + COPILOT_UNCLASSIFIED_USD, 2)
    expect(armById(d, 'github:pooled-chargeback').totalUsd).not.toBeCloseTo(
      POOLED_CHARGEBACK_USD + COPILOT_UNCLASSIFIED_USD,
      2,
    )
  })

  it('answers the REGION axis too — the pooled charge homes to the CoU’s region', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'region', 'chargeback', WITH_POOL)
    expect(d.headlineUsd).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)
    const rowA = d.rows.find((r) => r.key === regionA)!
    expect(rowA.usd).toBeCloseTo(OPUS_USD + SONNET_USD + NOMODEL_USD + POOLED_CHARGEBACK_USD, 6)
    expect(d.chargebackCoverage!.gaps).toEqual([])
  })

  it('declares BOTH providers as the scope of a complete figure', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'chargeback', WITH_POOL)
    expect([...d.chargebackCoverage!.providers].sort()).toEqual(['anthropic', 'github'])
    expect(d.chargebackCoverage!.gaps).toEqual([])
  })

  it('threads the FINANCE clamp — region B’s cost centre carries no pooled charge', async () => {
    const d = await fetchDrivers(t.db, clampedUsage(sql`u.region_id = ${regionB}::uuid`), MONTH_WIN, 'practice', 'chargeback', {
      financeScope: clampedFinance(sql`u.region_id = ${regionB}::uuid`),
      copilotChargeback: true,
    })
    expect(d.headlineUsd).toBeCloseTo(BOB_OPUS_USD, 6)
    expect(armById(d, 'github:pooled-chargeback').totalUsd).toBeCloseTo(0, 6)
    expect(armById(d, 'github:pooled-chargeback').availability).toBe('none-in-scope')
  })
})

describe('the surface axis carries the pooled Copilot charge, by the BILL’s own lane', () => {
  it('folds the invoice in at its own lanes, and foots to BOTH providers', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'surface', 'chargeback', WITH_POOL)

    expect(d.headlineUsd).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)
    expect(d.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(BOTH_PROVIDERS_TOTAL, 6)
    expect(d.headlineUsd).not.toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 2)

    const byKey = new Map(d.rows.map((r) => [r.key, r]))
    expect(byKey.get('claude')!.usd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(byKey.get('copilot-license')!.usd).toBeCloseTo(COPILOT_LICENSE_USD, 6)
    expect(byKey.get('copilot-usage')!.usd).toBeCloseTo(COPILOT_OVERAGE_USD, 6)
    expect(byKey.get('copilot-license')!.spendClass).toBe('billed')
    expect(byKey.get('copilot-license')!.label).toBe(VENDOR_LABELS['copilot-license'])
    expect(byKey.get('copilot-usage')!.label).toBe(VENDOR_LABELS['copilot-usage'])
    expect(byKey.get('copilot-license')!.label).not.toBe('copilot-license')

    expect(byKey.has('other')).toBe(false)
    expect(byKey.has('copilot')).toBe(false)
  })

  it('declares BOTH providers and states NO gap at this axis', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'surface', 'chargeback', WITH_POOL)
    expect([...d.chargebackCoverage!.providers].sort()).toEqual(['anthropic', 'github'])
    expect(d.chargebackCoverage!.gaps).toEqual([])
  })

  it('never charges `copilot-unclassified`, at this axis either', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'surface', 'chargeback', WITH_POOL)
    expect(d.rows.some((r) => r.key === 'copilot-unclassified')).toBe(false)
    expect(d.headlineUsd).not.toBeCloseTo(BOTH_PROVIDERS_TOTAL + COPILOT_UNCLASSIFIED_USD, 2)
  })

  it('renders in REGISTRY order, not by money', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'surface', 'chargeback', WITH_POOL)
    const keys = d.rows.map((r) => r.key)
    expect(keys).toEqual([...keys].sort((a, b) => VENDOR_LANES.indexOf(a as never) - VENDOR_LANES.indexOf(b as never)))
  })
})

describe('an axis that cannot carry the Copilot charge SAYS SO, and never invents one', () => {
  it.each(['teammate', 'model'] as const)(
    'axis %s: Anthropic-only headline, with the reason named',
    async (axis) => {
      const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, axis, 'chargeback', WITH_POOL)

      expect(d.headlineUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
      expect(d.billedLane!.arms.some((a) => a.measure === 'pooled-chargeback')).toBe(false)

      expect(d.chargebackCoverage!.providers).toEqual(['anthropic'])
      const gap = d.chargebackCoverage!.gaps.find((g) => g.provider === 'github')!
      expect(gap.reason).toMatch(/pooled per Business Unit/i)
      for (const axisName of ['Practice', 'Region', 'Surface']) {
        expect(gap.reason).toContain(axisName)
      }
      expect(gap.reason).not.toMatch(/not yet|coming soon|pending validation/i)
    },
  )

  it.each(['teammate', 'model'] as const)(
    'axis %s: through the whole-company SCOPE, the sentence names only pivots that exist',
    async (axis) => {
      const d = await fetchAcrossDrivers(t.db, MONTH_WIN, axis, 'chargeback', {
        copilotChargeback: true,
      })
      const gap = d.chargebackCoverage!.gaps.find((g) => g.provider === 'github')!
      expect(gap.reason).toContain('Break down by Practice or Surface')
      expect(gap.reason).not.toContain('Region')
    },
  )

  it('the BUDGET axis says NO provider can answer it', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'project', 'chargeback', WITH_POOL)
    expect(d.chargebackCoverage!.providers).toEqual([])
    expect(d.chargebackCoverage!.gaps).toHaveLength(1)
    expect(d.chargebackCoverage!.gaps[0]!.provider).toBeNull()
    expect(d.chargebackCoverage!.gaps[0]!.reason).toMatch(/project grain/i)
  })

  it('withholds the pooled charge while it is PENDING VALIDATION, and says which reason', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'chargeback', {
      financeScope: wholeCompanyFinance,
      copilotChargeback: false,
    })
    expect(d.headlineUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(d.chargebackCoverage!.providers).toEqual(['anthropic'])
    expect(d.chargebackCoverage!.gaps[0]!.reason).toMatch(/pending validation/i)
  })

  it('withholds the MONTHLY pooled charge over a part-month range, and says which reason', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'practice', 'chargeback', WITH_POOL)
    expect(d.headlineUsd).toBeCloseTo(ANTHROPIC_BILLED_TOTAL, 6)
    expect(d.chargebackCoverage!.gaps[0]!.reason).toMatch(/part-month|whole months/i)
    expect(d.chargebackCoverage!.gaps[0]!.reason).not.toMatch(/pending validation/i)
  })

  it('publishes NO coverage at all in the usage lane', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MONTH_WIN, 'practice', 'usage', WITH_POOL)
    expect(d.chargebackCoverage).toBeUndefined()
  })
})

describe('a provider with NOTHING derived for the window is not in the coverage claim', () => {
  it('gate ON, Anthropic present, Copilot not derived → github is a stated GAP', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, MAY_WIN, 'practice', 'chargeback', WITH_POOL)

    const pooled = armById(d, 'github:pooled-chargeback')
    expect(pooled.availability).toBe('no-data-yet')
    expect(pooled.totalUsd).toBeCloseTo(0, 6)

    expect(d.headlineUsd).toBeCloseTo(MAY_ANTHROPIC_USD, 6)
    expect(d.chargebackCoverage!.providers).toEqual(['anthropic'])

    const gap = d.chargebackCoverage!.gaps.find((g) => g.provider === 'github')!
    expect(gap).toBeDefined()
    expect(gap.reason).toMatch(/derived/i)
    expect(gap.reason).not.toMatch(/pooled per Business Unit/i)
    expect(gap.reason).not.toMatch(/pending validation|part-month/i)
  })

  it('“no rows in THIS scope” is still a measured zero and stays in the claim', async () => {
    const d = await fetchDrivers(t.db, clampedUsage(sql`u.region_id = ${regionB}::uuid`), MONTH_WIN, 'practice', 'chargeback', {
      financeScope: clampedFinance(sql`u.region_id = ${regionB}::uuid`),
      copilotChargeback: true,
    })
    expect(armById(d, 'github:pooled-chargeback').availability).toBe('none-in-scope')
    expect([...d.chargebackCoverage!.providers].sort()).toEqual(['anthropic', 'github'])
    expect(d.chargebackCoverage!.gaps).toEqual([])
  })

  it('a window with NOTHING derived at all claims NO provider, and says so twice', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, FUTURE_MONTH_WIN, 'practice', 'chargeback', WITH_POOL)
    expect(d.headlineUsd).toBeCloseTo(0, 6)
    expect(d.chargebackCoverage!.providers).toEqual([])
    expect([...d.chargebackCoverage!.gaps].map((g) => g.provider).sort()).toEqual([
      'anthropic',
      'github',
    ])
    for (const g of d.chargebackCoverage!.gaps) expect(g.reason).toMatch(/derived/i)
  })
})

describe('the budget axis sums to the scope total, from the SHIPPED attribution', () => {
  it('Σ(budget rows) + unallocated === the scope total', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
    const tagged = d.rows
      .filter((r) => r.key !== UNALLOCATED_BUDGET_KEY)
      .reduce((a, r) => a + r.usd, 0)
    expect(tagged + d.unallocatedUsd!).toBeCloseTo(d.headlineUsd, 6)

    const [{ total }] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total FROM v_complete_usage
       WHERE ts_event >= ${WIN.startIso}::timestamptz AND ts_event < ${WIN.endIso}::timestamptz`
    expect(d.headlineUsd).toBeCloseTo(Number(total), 6)
  })

  it('a teammate-day with no tag lands WHOLLY in unallocated', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
    const unallocated = d.rows.find((r) => r.key === UNALLOCATED_BUDGET_KEY)!
    expect(unallocated.label).toBe(UNALLOCATED_BUDGET_LABEL)
    expect(unallocated.usd).toBeCloseTo(25 + 33, 6)
    expect(d.unallocatedUsd!).toBeCloseTo(25 + 33, 6)
  })

  it('a Copilot provider-recorded day TAGGED to a budget appears in that budget', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
    const atlas = d.rows.find((r) => r.key === projAtlas)!
    expect(atlas.usd).toBeCloseTo(100, 6)
  })

  it('answers ATTRIBUTED in the chargeback lane, and says so', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
    expect(d.lane).toBe('attributed')
    expect(d.billedLane).toBeUndefined()
    for (const r of d.rows) expect(r.spendClass).toBe('indicative')
  })

  it('keeps the usage lane’s own vocabulary under `usage`', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'usage')
    expect(d.rows.some((r) => r.key === '__null_project' && r.label === 'Untagged')).toBe(true)
    expect(d.rows.some((r) => r.key === UNALLOCATED_BUDGET_KEY)).toBe(false)
  })
})

describe('switching lane changes the rows AND the declared lane', () => {
  it.each(BILLED_AXES)('axis %s moves between relations, and declares which', async (axis) => {
    const usage = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'usage')
    const billed = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'chargeback')

    expect(usage.lane).toBe('attributed')
    expect(billed.lane).toBe('billed')
    expect(usage.billedLane).toBeUndefined()
    expect(billed.billedLane).toBeDefined()
    expect(billed.headlineUsd).not.toBeCloseTo(usage.headlineUsd, 2)
  })

  it('the budget axis changes its unallocated ROW between lanes', async () => {
    const usage = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'usage')
    const billed = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
    expect(usage.rows.map((r) => r.key)).not.toEqual(billed.rows.map((r) => r.key))
    expect(usage.headlineUsd).toBeCloseTo(billed.headlineUsd, 6)
  })
})

describe('no billed axis exposes a dimension derived from a RATIO', () => {
  it('every billed figure is INVARIANT under an arbitrary change to the attributed lane', async () => {
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          BILLED_AXES.map(async (axis: BilledAxis) => {
            const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, axis, 'chargeback')
            return {
              axis,
              headlineUsd: d.headlineUsd,
              rows: d.rows,
              billedLane: d.billedLane,
            }
          }),
        ),
      )

    const before = await snapshot()

    await t.client`UPDATE attribution_record SET cost_usd = cost_usd * 7
                    WHERE ts_event >= ${WIN.startIso}::timestamptz
                      AND ts_event <  ${WIN.endIso}::timestamptz`
    await t.client`INSERT INTO unaccounted_usage
        (teammate_id, region_id, org_unit_id, project_id, day, tool, cost_usd, tokens, source, tagged_at)
      VALUES (${bob}::uuid, ${regionB}::uuid, ${unitB}::uuid, ${projAtlas}::uuid,
              '2026-06-02'::date, 'copilot-cli', 999, 0, 'api-reconciled', now())`
    await rebuildUsageRollup(t.db)

    try {
      const after = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'project', 'chargeback')
      expect(after.headlineUsd).toBeGreaterThan(500)

      expect(await snapshot()).toBe(before)
    } finally {
      await t.client`DELETE FROM unaccounted_usage WHERE cost_usd = 999`
      await t.client`UPDATE attribution_record SET cost_usd = cost_usd / 7
                      WHERE ts_event >= ${WIN.startIso}::timestamptz
                        AND ts_event <  ${WIN.endIso}::timestamptz`
      await rebuildUsageRollup(t.db)
    }
  })

  it('no billed row’s share is a coverage factor — shares are of the arm’s OWN total', async () => {
    const d = await fetchDrivers(t.db, wholeCompanyUsage, WIN, 'model', 'chargeback')
    expect(d.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 6)
    for (const r of d.rows) expect(r.sharePct).toBeCloseTo(r.usd / d.headlineUsd, 9)
  })
})

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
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
          return { ...headers }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof driversHandler>[0]
}
const finops = (): Session =>
  ({
    teammateId: '00000000-0000-0000-0000-000000000009',
    email: 'x@x.test',
    displayName: 'X',
    role: 'platform-admin',
    regionId: regionA,
    orgPath: 'bua',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

const RANGE = 'region=all&from=2026-06-01&to=2026-06-04'

interface DriversResp {
  lane: string
  rows: DriverRow[]
  headlineUsd: number
  measureLanes: Record<string, string>
  billedLane?: { billedUsd: number; consumptionUsd: number }
  unallocatedUsd?: number
}

describe('GET /reports/region/drivers — no response mixes lanes without naming each field', () => {
  it('names the lane of EVERY money measure, including the ones that did not move', async () => {
    const r = (await driversHandler(
      ev(finops(), RANGE + '&axis=model&lane=chargeback'),
    )) as unknown as DriversResp
    expect(r.lane).toBe('chargeback')
    expect(r.measureLanes.rows).toBe('billed')
    expect(r.measureLanes.headlineUsd).toBe('billed')
    expect(r.measureLanes.concentration).toBe('attributed')
    expect(r.measureLanes['billedLane.billedUsd']).toBe('billed')
    expect(r.measureLanes['billedLane.consumptionUsd']).toBe('billed')
  })

  it('the BUDGET axis declares `attributed` even under `?lane=chargeback`', async () => {
    const r = (await driversHandler(
      ev(finops(), RANGE + '&axis=project&lane=chargeback'),
    )) as unknown as DriversResp
    expect(r.measureLanes.rows).toBe('attributed')
    expect(r.measureLanes.unallocatedUsd).toBe('attributed')
    expect(r.billedLane).toBeUndefined()
  })

  it('switching `?lane=` changes the rows AND the declared lanes', async () => {
    const usage = (await driversHandler(
      ev(finops(), RANGE + '&axis=model'),
    )) as unknown as DriversResp
    const billed = (await driversHandler(
      ev(finops(), RANGE + '&axis=model&lane=chargeback'),
    )) as unknown as DriversResp
    expect(usage.measureLanes.rows).toBe('attributed')
    expect(billed.measureLanes.rows).toBe('billed')
    expect(billed.rows.map((r) => r.key)).not.toEqual(usage.rows.map((r) => r.key))
    expect(billed.headlineUsd).not.toBeCloseTo(usage.headlineUsd, 2)
  })

  it('an unrecognised `?lane=` falls back to usage rather than 500-ing a dashboard', async () => {
    const r = (await driversHandler(
      ev(finops(), RANGE + '&axis=model&lane=nonsense'),
    )) as unknown as DriversResp
    expect(r.lane).toBe('usage')
    expect(r.measureLanes.rows).toBe('attributed')
  })
})

describe('GET /reports/export — the CSV carries the lane it was taken in', () => {
  it('exports the BILLED rows when the screen was billed, and stamps the lane', async () => {
    const json = (await driversHandler(
      ev(finops(), RANGE + '&axis=model&lane=chargeback'),
    )) as unknown as DriversResp
    const csv = (await exportHandler(
      ev(finops(), 'scope=region&report=drivers&axis=model&lane=chargeback&' + RANGE),
    )) as unknown as string

    const lines = csv.trim().split('\n')
    expect(lines[0]).toContain('lane=billed')
    const labels = lines.slice(2).map((l) => l.split(',')[0])
    for (const r of json.rows) expect(labels).toContain(r.label)
    expect(lines.some((l) => l.startsWith('claude-opus-5,'))).toBe(true)
  })

  it('stamps `lane=attributed` on a usage-lane export', async () => {
    const csv = (await exportHandler(
      ev(finops(), 'scope=region&report=drivers&axis=model&' + RANGE),
    )) as unknown as string
    expect(csv.trim().split('\n')[0]).toContain('lane=attributed')
  })
})

const MONTH_RANGE = 'region=all&month=2026-06'

interface ArmJson {
  id: string
  provider: string
  measure: string
  source: string
  availability: string
  totalUsd: number
  rows: DriverRow[]
}
interface CoverageJson {
  providers: string[]
  gaps: { provider: string | null; reason: string }[]
}
interface FullDriversResp extends DriversResp {
  billedLane?: { billedUsd: number; consumptionUsd: number; arms: ArmJson[] }
  chargebackCoverage?: CoverageJson
}

describe('GET /reports/export — the CSV carries every figure the screen renders', () => {
  const prev = process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
  beforeAll(() => {
    process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = 'true'
  })
  afterAll(() => {
    if (prev === undefined) delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED
    else process.env.NUXT_COPILOT_CHARGEBACK_ENABLED = prev
  })

  it('every JSON figure appears as an exact CSV line, with its measure named', async () => {
    const json = (await driversHandler(
      ev(finops(), `${MONTH_RANGE}&axis=practice&lane=chargeback`),
    )) as unknown as FullDriversResp
    const csv = (await exportHandler(
      ev(finops(), `scope=region&report=drivers&axis=practice&lane=chargeback&${MONTH_RANGE}`),
    )) as unknown as string
    const lines = csv.trim().split('\n')

    const measures = new Set(json.billedLane!.arms.map((a) => a.measure))
    expect(measures).toEqual(new Set(['billed', 'consumption', 'pooled-chargeback']))

    const missing: string[] = []
    for (const r of json.rows) {
      const want = `${r.label},${r.usd.toFixed(2)},`
      if (!lines.some((l) => l.startsWith(want))) missing.push(`rows → ${want}`)
    }
    for (const a of json.billedLane!.arms) {
      const stem = `${a.provider},${a.measure},${a.source},${a.availability},${a.totalUsd.toFixed(2)}`
      if (a.rows.length === 0) {
        if (!lines.includes(`${stem},,`)) missing.push(`arm (empty) → ${stem}`)
        continue
      }
      for (const r of a.rows) {
        const want = `${stem},${r.label},${r.usd.toFixed(2)}`
        if (!lines.includes(want)) missing.push(`arm row → ${want}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('carries the GitHub CONSUMPTION money, which lives in NO `rows` entry', async () => {
    const json = (await driversHandler(
      ev(finops(), `${MONTH_RANGE}&axis=practice&lane=chargeback`),
    )) as unknown as FullDriversResp
    const csv = (await exportHandler(
      ev(finops(), `scope=region&report=drivers&axis=practice&lane=chargeback&${MONTH_RANGE}`),
    )) as unknown as string

    expect(json.rows.some((r) => Math.abs(r.usd - COPILOT_CREDITS_USD) < 0.005)).toBe(false)
    expect(
      csv
        .split('\n')
        .some((l) => l.includes('github,consumption') && l.endsWith(`,${COPILOT_CREDITS_USD.toFixed(2)}`)),
    ).toBe(true)
  })

  it('stamps WHOSE charge the file is, so the qualifier outlives the page', async () => {
    const csv = (await exportHandler(
      ev(finops(), `scope=region&report=drivers&axis=model&lane=chargeback&${MONTH_RANGE}`),
    )) as unknown as string
    expect(csv).toContain('# chargeback_providers=anthropic')
    expect(csv).toMatch(/# gap · github · .*pooled per Business Unit/i)
  })

  it('adds NO arm block to an attributed export', async () => {
    const csv = (await exportHandler(
      ev(finops(), `scope=region&report=drivers&axis=model&${MONTH_RANGE}`),
    )) as unknown as string
    expect(csv).not.toContain('provider,measure,source,availability')
    expect(csv).not.toContain('# chargeback_providers=')
  })
})
