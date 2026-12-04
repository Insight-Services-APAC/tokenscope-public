// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { fetchAcrossDrivers } from '../../../server/reporting/across-regions'
import { resolveRegionalScope, fetchRegionalDrivers } from '../../../server/reporting/regional'
import { fetchCostCentreBurnDrivers } from '../../../server/reporting/cost-centres'
import {
  MODEL_GAP_REASON_LABELS,
  PROVIDER_USAGE_MODEL_KEY,
  PROVIDER_USAGE_MODEL_LABEL,
  UNATTRIBUTED_MODEL_KEY,
  UNATTRIBUTED_MODEL_LABEL,
  modelBucketKind,
} from '../../../shared/reports/model-attribution'

type Tx = PostgresJsDatabase<Record<string, unknown>>

let t: TestDb
let tx: Tx
let regionId: string
let unitId: string
let teammateId: string
let instanceId: string

const WIN = { startIso: '2026-09-01T00:00:00.000Z', endIso: '2026-10-01T00:00:00.000Z' }

beforeAll(async () => {
  t = await startTestDb()
  tx = t.db as unknown as Tx
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('mdl', 'Model Driver Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='mdl'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mdl'::ltree, 'mdl-cc', 'MDL CC', 'practice', true)`
  ;[{ id: unitId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='mdl-cc'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-mdl', 'mdl@x.test', 'MDL', ${regionId}::uuid, ${unitId}::uuid)`
  ;[{ id: teammateId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='mdl@x.test'`
  instanceId = randomUUID()
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, cost_owning_unit_id, project_code_hash, raw_project_code)
    VALUES (${instanceId}::uuid, 'oid-mdl', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'h', 'P')`

  await c`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid,
            'claude-code', 'claude-sonnet-4-6', 'input', 80000, 40, 'tier-1', 'estimated', '2026-09-05T00:00:00Z'::timestamptz, 'conv-mdl-sonnet')`

  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source)
    VALUES (${teammateId}::uuid, ${regionId}::uuid, ${unitId}::uuid, '2026-09-06'::date, 'claude-code', 9, 18000, 'api-reconciled')`
  const [{ id: uuId }] = await c<{ id: string }[]>`
    SELECT id::text AS id FROM unaccounted_usage WHERE teammate_id=${teammateId}::uuid AND day='2026-09-06'::date`
  await c`INSERT INTO unaccounted_usage_model (unaccounted_usage_id, model, cost_usd, tokens) VALUES
    (${uuId}::uuid, 'claude-sonnet-4-6', 6, 12000),
    (${uuId}::uuid, 'claude-opus-4-6',   2,  4000)`

  await c`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
      region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${teammateId}::uuid, '2026-09-07'::date, 'claude-ai', 1000, 1000, 17, 'anthropic-analytics-api',
      ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'ingest-snapshot')`
  await c`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
       region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('anthropic-analytics-api', 'anthropic', ${teammateId}::uuid, 'mdl@x.test',
            '2026-09-07'::date, 'claude-ai', 'claude-haiku-4-6', 'tokens', 10,
            ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`
  await buildUsageRollup(t.db)
}, 120_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('model drivers — named rows from BOTH fanned arms + reason-typed remainders, sum-back holds', () => {
  it('fetchAcrossDrivers (whole company)', async () => {
    const { rows, headlineUsd } = await fetchAcrossDrivers(tx, WIN, 'model')
    expect(headlineUsd).toBeCloseTo(66, 6)

    const sonnetRows = rows.filter((r) => r.key === 'claude-sonnet-4-6')
    expect(sonnetRows).toHaveLength(1)
    expect(sonnetRows[0]!.usd).toBeCloseTo(46, 6)
    expect(rows.find((r) => r.key === 'claude-opus-4-6')!.usd).toBeCloseTo(2, 6)
    expect(rows.find((r) => r.key === 'claude-haiku-4-6')!.usd).toBeCloseTo(10, 6)

    const arm2Rem = rows.find((r) => r.gap_reason === 'unmodelled-provider-cost')!
    expect(arm2Rem.usd).toBeCloseTo(1, 6)
    expect(arm2Rem.key).toBe(`${UNATTRIBUTED_MODEL_KEY}:unmodelled-provider-cost`)
    expect(arm2Rem.label).toBe(MODEL_GAP_REASON_LABELS['unmodelled-provider-cost'])
    const arm3Rem = rows.find((r) => r.gap_reason === 'surface-remainder')!
    expect(arm3Rem.usd).toBeCloseTo(7, 6)
    expect(arm3Rem.key).toBe(`${PROVIDER_USAGE_MODEL_KEY}:surface-remainder`)
    expect(arm3Rem.label).toBe(MODEL_GAP_REASON_LABELS['surface-remainder'])

    for (const r of [arm2Rem, arm3Rem]) expect(modelBucketKind(r.key)).toBe('remainder')

    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(headlineUsd, 6)
  })

  it('fetchRegionalDrivers (region scope)', async () => {
    const scope = await resolveRegionalScope(
      tx,
      { role: 'platform-admin', regionId },
      { region: regionId },
    )
    const { rows, headlineUsd } = await fetchRegionalDrivers(tx, scope, WIN, 'model')
    expect(headlineUsd).toBeCloseTo(66, 6)
    expect(rows.find((r) => r.key === 'claude-sonnet-4-6')!.usd).toBeCloseTo(46, 6)
    expect(rows.find((r) => r.gap_reason === 'unmodelled-provider-cost')!.usd).toBeCloseTo(1, 6)
    expect(rows.find((r) => r.gap_reason === 'surface-remainder')!.usd).toBeCloseTo(7, 6)
    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(headlineUsd, 6)
  })

  it('fetchCostCentreBurnDrivers (cost-centre scope) — arm 2 invisible, remainder REASONS stay distinct rows', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
        region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${teammateId}::uuid, '2026-09-08'::date, 'claude-office', 1000, 1000, 5, 'anthropic-analytics-api',
        ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, 'ingest-snapshot')`
    await t.client`INSERT INTO provider_usage_fact
        (source, provider, teammate_id, actor_ref, date, tool, model, cost_type, cost_usd,
         region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('anthropic-analytics-api', 'anthropic', ${teammateId}::uuid, 'mdl@x.test',
              '2026-09-08'::date, 'claude-office', 'claude-opus-4-6', 'tokens', 8,
              ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid)`

    const { rows, headlineUsd } = await fetchCostCentreBurnDrivers(tx, unitId, WIN, 'model', 62)
    expect(headlineUsd).toBeCloseTo(62, 6)
    expect(rows.find((r) => r.label === UNATTRIBUTED_MODEL_LABEL)).toBeUndefined()
    expect(rows.find((r) => r.key === 'claude-sonnet-4-6')!.usd).toBeCloseTo(40, 6)
    expect(rows.find((r) => r.key === 'claude-haiku-4-6')!.usd).toBeCloseTo(10, 6)

    const surfaceRem = rows.find((r) => r.key === `${PROVIDER_USAGE_MODEL_KEY}:surface-remainder`)!
    expect(surfaceRem).toBeDefined()
    expect(surfaceRem.usd).toBeCloseTo(7, 6)
    expect(surfaceRem.label).toBe(MODEL_GAP_REASON_LABELS['surface-remainder'])
    expect(surfaceRem.label).toBe(PROVIDER_USAGE_MODEL_LABEL)
    expect(surfaceRem.gap_reason).toBe('surface-remainder')
    const driftRem = rows.find((r) => r.key === `${PROVIDER_USAGE_MODEL_KEY}:provider-revision-drift`)!
    expect(driftRem).toBeDefined()
    expect(driftRem.usd).toBeCloseTo(5, 6)
    expect(driftRem.label).toBe(MODEL_GAP_REASON_LABELS['provider-revision-drift'])
    expect(driftRem.gap_reason).toBe('provider-revision-drift')

    expect(rows.find((r) => r.key === PROVIDER_USAGE_MODEL_KEY)).toBeUndefined()
    for (const r of [surfaceRem, driftRem]) expect(modelBucketKind(r.key)).toBe('remainder')

    expect(rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(62, 6)
  })
})
