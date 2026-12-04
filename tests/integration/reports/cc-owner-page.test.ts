// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import {
  fetchCostCentreBurnDrill,
  fetchCostCentreHeroes,
  fetchCostCentreProjectShare,
  fetchCostCentreTeammateTierMix,
  fetchVisibleCostCentres,
  NO_PROJECT_ROW_KEY,
  NO_PROJECT_ROW_LABEL,
} from '../../../server/reporting/cost-centres'
import { BU_LABEL_LOWER, NOT_BROKEN_DOWN_ROW_KEY } from '../../../shared/reports/vocabulary'
import { UNTAGGED_KEY, UNTAGGED_LABEL } from '../../../server/reporting/engine/budget-axis'

let t: TestDb
let regionId = ''
let ccId = ''
let otherCcId = ''
let ownProjectId = ''

const WINDOW = { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' }

const OURS = 100
const THEIRS = 40
const NO_PROJECT = 25
const INGEST_ONLY = 15
const NO_PROJECT_TOTAL = NO_PROJECT + INGEST_ONLY
const PROVISIONAL = 55

const M_FRONTIER = 'claude-opus-5'
const M_CHEAP = 'claude-haiku-4-5'
const M_UNKNOWN = 'totally-unknown-model-x'

let ourTeammateId = ''

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  await t.client`INSERT INTO region (code, display_name) VALUES ('f5', 'Region F5')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='f5'`

  for (const [path, code, name] of [
    ['own', 'f5own', 'Own Centre'],
    ['oth', 'f5oth', 'Other Centre'],
  ] as const) {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, ${path}::ltree, ${code}, ${name}, 'bu', true)`
  }
  ;[{ id: ccId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='f5own'`
  ;[{ id: otherCcId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='f5oth'`

  const mk = async (name: string, ouId: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES (${'oid-' + name}, ${name + '@f5.test'}, ${name}, ${regionId}::uuid, ${ouId}::uuid, true)`
    const [tm] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${name + '@f5.test'}`
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${tm!.id}::uuid, 'claude-code', ${regionId}::uuid, ${ouId}::uuid, ${'h-' + name}, ${'P-' + name})`
    const [inst] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${tm!.id}::uuid LIMIT 1`
    return { teammateId: tm!.id, instanceId: inst!.id }
  }
  const ours = await mk('ada', ccId)
  const theirs = await mk('grace', otherCcId)
  ourTeammateId = ours.teammateId

  await t.client`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('F5-P1', 'hash-F5-P1', 'Atlas', 'billable', ${regionId}::uuid, ${ccId}::uuid)`
  ;[{ id: ownProjectId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='F5-P1'`

  const emit = async (
    who: { teammateId: string; instanceId: string },
    homeCcId: string,
    projectId: string | null,
    model: string,
    usd: number,
    seq: number,
  ) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${who.instanceId}::uuid, ${who.teammateId}::uuid, ${regionId}::uuid, ${homeCcId}::uuid,
              ${homeCcId}::uuid, ${projectId}::uuid, 'claude-code', ${model},
              'input', 100, ${usd}, 'tier-1', 'estimated', '2026-07-02T00:00:00Z'::timestamptz, ${'conv-' + seq})`
  }

  await emit(ours, ccId, ownProjectId, M_FRONTIER, 60, 1)
  await emit(ours, ccId, ownProjectId, M_CHEAP, 10, 2)
  await emit(ours, ccId, ownProjectId, M_UNKNOWN, 30, 3)
  await emit(theirs, otherCcId, ownProjectId, M_FRONTIER, THEIRS, 4)
  await emit(ours, ccId, null, M_FRONTIER, NO_PROJECT, 5)
  const shadow = await mk('mallory', ccId)
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
       token_type, tokens, cost_usd, fidelity_tier, cost_basis, identity_state, ts_event, claude_session_id)
    VALUES (${shadow.instanceId}::uuid, ${shadow.teammateId}::uuid, ${regionId}::uuid, ${ccId}::uuid,
            ${ccId}::uuid, ${ownProjectId}::uuid, 'claude-code', ${M_FRONTIER},
            'input', 100, ${PROVISIONAL}, 'tier-1', 'estimated', 'provisional',
            '2026-07-02T00:00:00Z'::timestamptz, 'conv-provisional')`

  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    VALUES (${ourTeammateId}::uuid, '2026-07-02'::date, 'claude-ai', 500, 500, ${INGEST_ONLY},
            'anthropic-analytics-api', ${regionId}::uuid, ${ccId}::uuid, ${ccId}::uuid,
            'ingest-snapshot')`

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

const heroes = async () => {
  const burn = await fetchCostCentreBurnDrill(t.db, ccId, WINDOW)
  return fetchCostCentreHeroes(t.db, ccId, WINDOW, burn.burnUsd)
}

describe('D30 — the money on NO project is a row, not a silent omission', () => {
  it('the Projects hero carries the money on no project as rows, with the right money', async () => {
    const { budgets } = await heroes()
    const row = budgets.rows.find((r) => r.key === NO_PROJECT_ROW_KEY)
    expect(row, 'a `p`-only clamp cannot produce this row — the second arm must exist').toBeDefined()
    expect(row!.label).toBe(NO_PROJECT_ROW_LABEL)
    expect(row!.usd).toBeCloseTo(INGEST_ONLY, 6)
    const untagged = budgets.rows.find((r) => r.key === UNTAGGED_KEY)
    expect(untagged, 'taggable usage on no project must not be folded into a row that says it cannot be tagged').toBeDefined()
    expect(untagged!.label).toBe(UNTAGGED_LABEL)
    expect(untagged!.usd).toBeCloseTo(NO_PROJECT, 6)
    expect(row!.usd + untagged!.usd).toBeCloseTo(NO_PROJECT_TOTAL, 6)
    expect(budgets.rows.some((r) => r.key === NOT_BROKEN_DOWN_ROW_KEY)).toBe(false)
  })

  it('the row carries the INGEST-ONLY arm, which is the half production writes', async () => {
    const { budgets } = await heroes()
    const row = budgets.rows.find((r) => r.key === NO_PROJECT_ROW_KEY)!
    expect(row.usd).toBeCloseTo(INGEST_ONLY, 6)

    const [{ usd }] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
      WHERE cost_owning_unit_id = ${ccId}::uuid AND project_id IS NULL
        AND usage_provenance = 'provider-usage'
        AND ts_event >= ${WINDOW.startIso}::timestamptz AND ts_event < ${WINDOW.endIso}::timestamptz`
    expect(Number(usd)).toBeCloseTo(INGEST_ONLY, 6)
  })

  it('the row has NO budget concept at all — "—", never "no budget set"', () => {
    return heroes().then(({ budgets }) => {
      const row = budgets.rows.find((r) => r.key === NO_PROJECT_ROW_KEY)!
      expect('budgetUsd' in row).toBe(false)
    })
  })

  it('the two arms are DISJOINT — nothing is counted in both', async () => {
    const { budgets } = await heroes()
    expect(budgets.rows.reduce((a, r) => a + r.usd, 0)).toBeCloseTo(budgets.headlineUsd, 6)
    expect(budgets.headlineUsd).toBeCloseTo(OURS + THEIRS + NO_PROJECT_TOTAL, 6)
    expect(budgets.rows.reduce((a, r) => a + r.sharePct, 0)).toBeCloseTo(1, 6)
  })

  it('the denominator NAMES the second arm, or the rows read as failing to add up', async () => {
    const { budgets } = await heroes()
    expect(budgets.denominatorLabel).toContain('burn on none')
  })
})

describe('D25 — the project row carries BOTH operands, and they differ', () => {
  it("the row's own total is the PROJECT's, across every centre that worked on it", async () => {
    const { budgets } = await heroes()
    const atlas = budgets.rows.find((r) => r.label === 'Atlas')!
    expect(atlas.usd).toBeCloseTo(OURS + THEIRS, 6)
  })

  it("the second operand is THIS centre's share, and it is a smaller, different number", async () => {
    const { budgets } = await heroes()
    const atlas = budgets.rows.find((r) => r.label === 'Atlas')!
    expect(atlas.scopeShareUsd).toBeCloseTo(OURS, 6)
    expect(atlas.scopeShareLabel).toBe(`this ${BU_LABEL_LOWER}`)
    expect(atlas.scopeShareUsd).toBeLessThan(atlas.usd)
    expect(atlas.usd - atlas.scopeShareUsd!).toBeCloseTo(THEIRS, 6)
  })

  it('the share never exceeds the row — both operands drop provisional identities', async () => {
    const { budgets } = await heroes()
    const atlas = budgets.rows.find((r) => r.label === 'Atlas')!
    expect(atlas.scopeShareUsd).toBeLessThanOrEqual(atlas.usd)
    expect(atlas.scopeShareUsd).toBeCloseTo(OURS, 6)

    const [{ usd }] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS usd FROM v_complete_usage
      WHERE cost_owning_unit_id = ${ccId}::uuid AND project_id = ${ownProjectId}::uuid
        AND identity_state = 'provisional'
        AND ts_event >= ${WINDOW.startIso}::timestamptz AND ts_event < ${WINDOW.endIso}::timestamptz`
    expect(Number(usd)).toBeCloseTo(PROVISIONAL, 6)
  })

  it('the share primitive agrees with the row, on its own', async () => {
    const share = await fetchCostCentreProjectShare(t.db, ccId, WINDOW)
    expect(share.get(ownProjectId)).toBeCloseTo(OURS, 6)
    const theirShare = await fetchCostCentreProjectShare(t.db, otherCcId, WINDOW)
    expect(theirShare.get(ownProjectId)).toBeCloseTo(THEIRS, 6)
  })

  it('the "Not on a project" row carries NO second operand — the two are one number there', async () => {
    const { budgets } = await heroes()
    const row = budgets.rows.find((r) => r.key === NO_PROJECT_ROW_KEY)!
    expect(row.scopeShareUsd).toBeUndefined()
  })
})

describe('F5 — the model-tier measure, against the SEEDED catalogue', () => {
  it('bands a person by `model_catalog.tier`, with an unknown model in `unclassified`', async () => {
    const mix = await fetchCostCentreTeammateTierMix(t.db, ccId, WINDOW)
    const bands = mix.get(ourTeammateId)
    expect(bands, 'the drill measure must produce a mix from primitives that exist').toBeDefined()
    const byBand = new Map(bands!.map((b) => [b.band, b.usd]))
    expect(byBand.get('frontier')).toBeCloseTo(60 + NO_PROJECT, 6)
    expect(byBand.get('lightweight')).toBeCloseTo(10, 6)
    expect(byBand.get('unclassified')).toBeCloseTo(30, 6)
    expect(byBand.get('lightweight')).not.toBeCloseTo(10 + 30, 6)
  })

  it('the catalogue really does classify these models — the fixture is not asserting its own guess', async () => {
    const [{ n }] = [
      ...(await t.db.execute<{ n: string }>(
        sql`SELECT COUNT(*)::text AS n FROM model_catalog
            WHERE is_active = true AND ${sql.raw(`'${M_FRONTIER}'`)} LIKE '%' || model_pattern || '%'`,
      )),
    ]
    expect(Number(n)).toBeGreaterThan(0)
    const [{ n: unknown_n }] = [
      ...(await t.db.execute<{ n: string }>(
        sql`SELECT COUNT(*)::text AS n FROM model_catalog
            WHERE is_active = true AND ${sql.raw(`'${M_UNKNOWN}'`)} LIKE '%' || model_pattern || '%'`,
      )),
    ]
    expect(Number(unknown_n)).toBe(0)
  })

  it('the mix rides the PEOPLE hero rows, and only where there is banded spend', async () => {
    const { people } = await heroes()
    const ada = people.rows.find((r) => r.label === 'ada')!
    expect(ada.tierBreakdown).toBeDefined()
    expect(ada.tierBreakdown!.map((b) => b.band)).toEqual(['frontier', 'lightweight', 'unclassified'])
    expect(ada.tierBreakdown!.map((b) => b.label)).toEqual(['Frontier', 'Economy', 'Unclassified'])
  })
})

describe('D23 — the visibility resolver reports WHY a centre is visible', () => {
  it('carries an `owned` flag per centre, so the scope block can land on the reader’s own', async () => {
    const ccs = await fetchVisibleCostCentres(t.db, { unbounded: true })
    expect(ccs.length).toBeGreaterThanOrEqual(2)
    for (const c of ccs) expect(c.owned).toBe(false)
  })
})
