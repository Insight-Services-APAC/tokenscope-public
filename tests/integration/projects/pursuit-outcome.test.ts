// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { fetchCostOfPursuit } from '../../../server/reporting/cost-of-pursuit'

let t: TestDb
let regionOne = ''
let regionTwo = ''
let unitOne = ''
let unitTwo = ''
let person = ''
const p: Record<string, string> = {}

const FRAME = { yearLabel: 'FY27', from: '2026-07-01', to: '2026-12-02', settledThrough: '2026-12-02' }

async function project(key: string, type: string, region: string, unit: string, outcome: string | null = null) {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, pursuit_outcome)
    VALUES (${'PO-' + key}, ${'h-po-' + key}, ${'PO ' + key}, ${type}, ${region}::uuid, ${unit}::uuid, ${outcome})
    RETURNING id::text AS id`
  p[key] = row!.id
}

async function spend(key: string, day: string, usd: number) {
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${day}::date, tm.id, tm.region_id, tm.org_unit_id, ${p[key]}::uuid, 'claude-code', 'provider-usage', 'own-tag', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${person}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  regionOne = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('po-r1', 'PO R1') RETURNING id::text AS id`)[0]!.id
  regionTwo = (await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('po-r2', 'PO R2') RETURNING id::text AS id`)[0]!.id
  unitOne = (await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionOne}::uuid, 'po.one'::ltree, 'po1', 'Unit 1', 'bu', true) RETURNING id::text AS id`)[0]!.id
  unitTwo = (await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionTwo}::uuid, 'po.two'::ltree, 'po2', 'Unit 2', 'bu', true) RETURNING id::text AS id`)[0]!.id
  person = (await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active)
    VALUES ('oid-po', 'po@po.test', 'Po', 'developer', ${regionOne}::uuid, ${unitOne}::uuid, true) RETURNING id::text AS id`)[0]!.id

  await project('won', 'pursuit', regionOne, unitOne, 'won')
  await project('lost', 'pursuit', regionOne, unitOne, 'lost')
  await project('withdrawn', 'pursuit', regionOne, unitOne, 'withdrawn')
  await project('undecided', 'pursuit', regionOne, unitOne, 'not-decided')
  await project('unset', 'pursuit', regionOne, unitOne)
  await project('other-region', 'pursuit', regionTwo, unitTwo, 'won')
  await project('billable', 'billable', regionOne, unitOne)
  await project('idle', 'pursuit', regionOne, unitOne, 'lost')
  await project('converted', 'billable', regionOne, unitOne, 'won')
  await project('converted-unrecorded', 'billable', regionOne, unitOne, 'lost')
  await project('repursued', 'billable', regionOne, unitOne, 'won')
  await t.client`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload, ts_recorded)
    VALUES ('project-updated', 'project', ${p.converted}::uuid, '{"changed":{"type":"billable"}}'::jsonb, '2026-10-01T09:00:00Z'),
           ('project-updated', 'project', ${p.converted}::uuid, '{"changed":{"type":"internal"}}'::jsonb, '2026-11-01T09:00:00Z'),
           ('project-created', 'project', ${p.repursued}::uuid, '{"type":"billable"}'::jsonb, '2026-06-01T09:00:00Z'),
           ('project-updated', 'project', ${p.repursued}::uuid, '{"changed":{"type":"internal"}}'::jsonb, '2026-07-15T09:00:00Z'),
           ('project-updated', 'project', ${p.repursued}::uuid, '{"changed":{"type":"pursuit"}}'::jsonb, '2026-08-15T09:00:00Z'),
           ('project-updated', 'project', ${p.repursued}::uuid, '{"changed":{"type":"billable"}}'::jsonb, '2026-10-01T09:00:00Z')`

  await spend('won', '2026-07-01', 100)
  await spend('won', '2026-12-02', 50)
  await spend('won', '2026-12-03', 999)
  await spend('won', '2026-06-30', 999)
  await spend('lost', '2026-09-15', 30)
  await spend('undecided', '2026-10-01', 20)
  await spend('unset', '2026-10-02', 10)
  await spend('other-region', '2026-10-03', 7)
  await spend('billable', '2026-10-04', 5000)
  await spend('withdrawn', '2026-08-01', 12)
  await spend('converted', '2026-08-10', 500)
  await spend('converted', '2026-09-30', 0)
  await spend('converted', '2026-10-01', 4000)
  await spend('converted', '2026-11-10', 1000)
  await spend('converted-unrecorded', '2026-10-05', 40)
  await spend('repursued', '2026-07-20', 3000)
  await spend('repursued', '2026-09-10', 200)
  await spend('repursued', '2026-10-10', 6000)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('project.pursuit_outcome', () => {
  it('is empty until someone says, and takes the four outcomes on a pursuit', async () => {
    const [row] = await t.client<{ o: string | null }[]>`SELECT pursuit_outcome AS o FROM project WHERE id = ${p.unset}::uuid`
    expect(row!.o).toBeNull()
    for (const o of ['won', 'lost', 'withdrawn', 'not-decided']) {
      await t.client`UPDATE project SET pursuit_outcome = ${o} WHERE id = ${p.unset}::uuid`
    }
    await t.client`UPDATE project SET pursuit_outcome = NULL WHERE id = ${p.unset}::uuid`
  })

  it('keeps an outcome when a pursuit becomes billable, and refuses a value that is not one of the four', async () => {
    await t.client`UPDATE project SET type = 'billable' WHERE id = ${p.undecided}::uuid`
    await t.client`UPDATE project SET type = 'pursuit' WHERE id = ${p.undecided}::uuid`
    await t.client`UPDATE project SET pursuit_outcome = 'won' WHERE id = ${p.billable}::uuid`
    await t.client`UPDATE project SET pursuit_outcome = NULL WHERE id = ${p.billable}::uuid`
    await expect(t.client`UPDATE project SET pursuit_outcome = 'open' WHERE id = ${p.unset}::uuid`).rejects.toThrow(/project_pursuit_outcome_check/)
  })
})

describe('fetchCostOfPursuit', () => {
  it('counts every pursuit with usage in the window once, by outcome, with unset and not-decided in the open row, and no billable project without an outcome', async () => {
    const res = await fetchCostOfPursuit(t.db as never, FRAME, null)
    expect(res.rows.map((r) => [r.outcome, r.pursuits, r.usageUsd])).toEqual([
      ['won', 4, 857],
      ['lost', 2, 30],
      ['withdrawn', 1, 12],
      ['open', 2, 30],
    ])
  })

  it('counts usage only from the year start to the last settled day', async () => {
    const res = await fetchCostOfPursuit(t.db as never, { ...FRAME, to: '2026-12-01' }, null)
    expect(res.rows[0]!.usageUsd).toBe(807)
  })

  it('counts a converted project only up to the day before its first change away from pursuit, and none when no change was recorded', async () => {
    const res = await fetchCostOfPursuit(t.db as never, FRAME, regionOne)
    expect(res.rows[0]).toMatchObject({ outcome: 'won', pursuits: 3, usageUsd: 850 })
    expect(res.rows[1]).toMatchObject({ outcome: 'lost', pursuits: 2, usageUsd: 30 })
  })

  it('counts a project that became a pursuit later only for its pursuit days, between its change to pursuit and its change away', async () => {
    const res = await fetchCostOfPursuit(t.db as never, FRAME, regionOne)
    const won = res.rows.find((r) => r.outcome === 'won')!
    expect(won.usageUsd - 650).toBe(200)
  })

  it('narrows to one region in SQL', async () => {
    const res = await fetchCostOfPursuit(t.db as never, FRAME, regionOne)
    expect(res.rows[0]).toMatchObject({ outcome: 'won', pursuits: 3, usageUsd: 850 })
    const two = await fetchCostOfPursuit(t.db as never, FRAME, regionTwo)
    expect(two.rows.map((r) => r.pursuits)).toEqual([1, 0, 0, 0])
  })
})
