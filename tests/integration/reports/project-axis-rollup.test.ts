// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import {
  completeProjectAxisSpend,
  completeProjectAxisPopulation,
} from '../../../server/usage/complete-spend'

let t: TestDb
let regionId = ''
let ccId = ''
let tmId = ''
let instId = ''
let projId = ''

const WINDOW = { startIso: '2026-09-10T00:00:00.000Z', endIso: '2026-09-12T00:00:00.000Z' }

beforeAll(async () => {
  t = await startTestDb()
  const c = t.client

  await c`INSERT INTO region (code, display_name) VALUES ('rax', 'Rollup Axis Region')`
  ;[{ id: regionId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='rax'`
  await c`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'rax'::ltree, 'rax-cc', 'RAX CC', 'practice', true)`
  ;[{ id: ccId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='rax-cc'`
  await c`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-x@rax.test', 'x@rax.test', 'x@rax.test', ${regionId}::uuid, ${ccId}::uuid)`
  ;[{ id: tmId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email='x@rax.test'`
  await c`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'oid-x@rax.test', ${tmId}::uuid, 'claude-code', ${regionId}::uuid, ${ccId}::uuid, 'h', 'AX')`
  ;[{ id: instId }] = await c<{ id: string }[]>`
    SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${tmId}::uuid`
  await c`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('PROJ-AX1', 'hash-PROJ-AX1', 'PROJ-AX1', 'billable', ${regionId}::uuid, ${ccId}::uuid)`
  ;[{ id: projId }] = await c<{ id: string }[]>`SELECT id::text AS id FROM project WHERE code='PROJ-AX1'`

  const ar = async (
    day: string,
    usd: number,
    conv: string,
    identity: string | null,
    project: string | null,
    cou: string | null,
  ) => {
    await c`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
      VALUES (${instId}::uuid, ${tmId}::uuid, ${regionId}::uuid, ${ccId}::uuid, ${cou}::uuid, ${project}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${usd}, 'tier-1', 'estimated',
              (${day}::date::timestamp AT TIME ZONE 'UTC') + interval '9 hours', ${conv}, ${identity})`
  }
  await ar('2026-09-10', 10, 'conv-ax-null', null, projId, ccId)
  await ar('2026-09-10', 5, 'conv-ax-prov', 'provisional', projId, ccId)
  await ar('2026-09-11', 2, 'conv-ax-edge', 'confirmed', projId, ccId)
  await ar('2026-09-10', 1.25, 'conv-ax-untag', 'confirmed', null, null)
  await ar('2026-09-12', 100, 'conv-ax-out', 'confirmed', projId, ccId)
  await c`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, source, project_id)
    VALUES (${tmId}::uuid, ${regionId}::uuid, ${ccId}::uuid, '2026-09-10'::date, 'claude-code', 3, 6000, 'api-reconciled', ${projId}::uuid)`

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('projectAxisRows: view ≡ rollup (R5b.2)', () => {
  it('neither source holds the provisional row, with no option, and the two return the same rows', async () => {
    const view = await completeProjectAxisSpend(t.db, WINDOW, { scope: sql`TRUE` })
    const rollup = await completeProjectAxisSpend(t.db, WINDOW, {
      scope: sql`TRUE`,
      source: 'rollup',
    })
    expect(rollup).toEqual(view)
    const p1 = rollup.find((r) => r.projectId === projId)!
    expect(p1.costUsd).toBe(15)
    expect(view.find((r) => r.projectId === projId)!.costUsd).toBe(15)
    const untagged = rollup.find((r) => r.projectId === null)!
    expect(untagged.costUsd).toBe(1.25)
    expect(p1.assignedUsd).toBe(0)
    expect(p1.assignedPeople).toBe(0)
    expect(p1.assignedOtherUnitPeople).toBe(0)
  })

  it('the base lane still holds the provisional row: it is left out by the resolved lane, not deleted', async () => {
    const [base] = await t.client<{ usd: string }[]>`
      SELECT SUM(cost_usd)::text AS usd FROM v_complete_usage
       WHERE project_id = ${projId}::uuid
         AND ts_event >= ${WINDOW.startIso}::timestamptz AND ts_event < ${WINDOW.endIso}::timestamptz`
    expect(Number(base!.usd)).toBe(20)
  })

  it('the population variant agrees under the Business-Unit clamp (the cost-centres.ts shape)', async () => {
    const scope = sql`( p.cost_owning_unit_id = ${ccId}::uuid
                        OR (u.project_id IS NULL AND u.cost_owning_unit_id = ${ccId}::uuid) )`
    const view = await completeProjectAxisPopulation(t.db, WINDOW, { scope })
    const rollup = await completeProjectAxisPopulation(t.db, WINDOW, { scope, source: 'rollup' })
    expect(rollup).toEqual(view)
    expect(rollup.find((r) => r.projectId === projId)!.costUsd).toBe(15)
  })

  it("source: 'rollup' really reads the rollup — a lane write is invisible until the next refresh (R5b.4)", async () => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id, identity_state)
      VALUES (${instId}::uuid, ${tmId}::uuid, ${regionId}::uuid, ${ccId}::uuid, ${ccId}::uuid, ${projId}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, 50, 'tier-1', 'estimated',
              '2026-09-10T12:00:00Z'::timestamptz, 'conv-ax-late', 'confirmed')`
    const view = await completeProjectAxisSpend(t.db, WINDOW, { scope: sql`TRUE` })
    const rollup = await completeProjectAxisSpend(t.db, WINDOW, {
      scope: sql`TRUE`,
      source: 'rollup',
    })
    expect(view.find((r) => r.projectId === projId)!.costUsd).toBe(65)
    expect(rollup.find((r) => r.projectId === projId)!.costUsd).toBe(15)

    await rebuildUsageRollup(t.db)
    const healed = await completeProjectAxisSpend(t.db, WINDOW, {
      scope: sql`TRUE`,
      source: 'rollup',
    })
    expect(healed).toEqual(view)
    expect(healed.find((r) => r.projectId === projId)!.costUsd).toBe(65)
  })

  it('non-midnight window bounds THROW on the rollup path and pass on the view path', async () => {
    const skewed = { startIso: WINDOW.startIso, endIso: '2026-09-11T17:30:00.000Z' }
    await expect(
      completeProjectAxisSpend(t.db, skewed, { scope: sql`TRUE`, source: 'rollup' }),
    ).rejects.toThrow(/UTC-midnight/)
    await expect(
      completeProjectAxisSpend(t.db, skewed, { scope: sql`TRUE` }),
    ).resolves.toBeDefined()
  })
})
