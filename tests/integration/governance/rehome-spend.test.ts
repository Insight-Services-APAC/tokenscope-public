// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { planRehome, applyRehome, RehomePlanStale } from '../../../server/governance/rehome-spend'

let t: TestDb
let regionId = ''
let buOld = ''
let buNew = ''
let projectId = ''
let teammateId = ''
let instanceId = ''

const MONTH_NOW = new Date()
const isoDay = (d: Date) => d.toISOString().slice(0, 10)
const dayInMonthsAgo = (n: number, day = 15) =>
  isoDay(new Date(Date.UTC(MONTH_NOW.getUTCFullYear(), MONTH_NOW.getUTCMonth() - n, day)))
const monthFloor = (iso: string) => `${iso.slice(0, 7)}-01`

const RECENT = dayInMonthsAgo(0, 2)
const OLDER = dayInMonthsAgo(2, 10)

async function couOf(): Promise<Record<string, number>> {
  const rows = await t.client<{ cou: string | null; n: string }[]>`
    SELECT cost_owning_unit_id::text AS cou, count(*)::text AS n
      FROM attribution_record GROUP BY 1`
  return Object.fromEntries(rows.map((r) => [r.cou ?? 'null', Number(r.n)]))
}

beforeAll(async () => {
  t = await startTestDb()
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('r1', 'R1') RETURNING id::text AS id`
  ;[{ id: buOld }] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'old'::ltree, 'old', 'Old BU', 'bu', true) RETURNING id::text AS id`
  ;[{ id: buNew }] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'new'::ltree, 'new', 'New BU', 'bu', true) RETURNING id::text AS id`
  ;[{ id: teammateId }] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-1', 'a@b.test', 'A', ${regionId}::uuid, ${buNew}::uuid, true) RETURNING id::text AS id`
  ;[{ id: projectId }] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
    VALUES ('P1', 'h1', 'P1', 'internal', ${regionId}::uuid, ${buNew}::uuid) RETURNING id::text AS id`
  ;[{ id: instanceId }] = await t.client<{ id: string }[]>`
    INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${buNew}::uuid, 'h', 'P')
    RETURNING instance_id::text AS id`
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
})

async function seedRow(day: string, cost: number) {
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
       tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${buNew}::uuid, ${buOld}::uuid,
            ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${cost},
            'tier-1', 'estimated', ${day}::timestamptz, ${'s-' + day + '-' + cost})`
}

async function reset() {
  await t.client`DELETE FROM attribution_record`
  await t.client`DELETE FROM reporting_snapshot`
  await t.client`DELETE FROM usage_rollup_rebuild`
}

describe('Migrate — re-homing recorded usage onto a new Business Unit', () => {
  it('moves the rows, and reports the money it moved', async () => {
    await reset()
    await seedRow(RECENT, 10)
    await seedRow(OLDER, 5)

    const res = await applyRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })

    expect(res.updated).toBe(2)
    expect(res.totalUsd).toBeCloseTo(15, 2)
    expect((await couOf())[buNew]).toBe(2)
    expect((await couOf())[buOld]).toBeUndefined()
  })

  it('a RECORDED month is migrated like any other — nothing is refused for being closed', async () => {
    await reset()
    await seedRow(RECENT, 10)
    await seedRow(OLDER, 5)
    await t.client`
      INSERT INTO reporting_snapshot (period_month, closed_at, closed_by, basis, snapshot_version)
      VALUES (${monthFloor(OLDER)}::date, now(), NULL, 'project-homed', 1)`

    const res = await applyRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })

    expect(res.updated).toBe(2)
    expect(res.refused).toEqual([])
    expect((await couOf())[buNew]).toBe(2)
    expect((await couOf())[buOld]).toBeUndefined()
  })


  it('honours a date floor — earlier months are simply out of range', async () => {
    await reset()
    await seedRow(RECENT, 10)
    await seedRow(OLDER, 5)

    const res = await applyRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: monthFloor(RECENT) },
    })
    expect(res.updated).toBe(1)
    expect(res.refused).toEqual([])
    expect((await couOf())[buOld]).toBe(1)
  })

  it('bumps ts_recorded, so the rollup worker can see the restatement', async () => {
    await reset()
    await seedRow(OLDER, 5)
    await t.client`UPDATE attribution_record SET ts_recorded = now() - interval '30 days'`
    const [before] = await t.client<{ ts: string }[]>`SELECT ts_recorded::text AS ts FROM attribution_record`

    await applyRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })

    const [after] = await t.client<{ ts: string }[]>`SELECT ts_recorded::text AS ts FROM attribution_record`
    expect(new Date(after!.ts).getTime()).toBeGreaterThan(new Date(before!.ts).getTime())
  })

  it('requests a rollup rebuild of the moved people and days in the same transaction (issue 795)', async () => {
    await reset()
    await seedRow(OLDER, 5)
    await seedRow(RECENT, 3)

    await t.db.transaction(async (tx) => {
      await applyRehome(tx as never, { projectId, toCostOwningUnitId: buNew, range: { from: 'all', confirmUnbounded: true } })
      const inTx = await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM usage_rollup_rebuild`)
      expect([...inTx][0]!.n, 'the request commits with the move, or the gate can open over rows the worker never saw').toBe(1)
    })

    const rows = await t.client<{ people: string[]; first_day: string; last_day: string; tool: string | null; reason: string }[]>`
      SELECT people::text[] AS people, first_day::text AS first_day, last_day::text AS last_day, tool, reason
        FROM usage_rollup_rebuild WHERE dedupe_key = ${'rehome:' + projectId}`
    expect(rows).toEqual([{ people: [teammateId], first_day: OLDER.slice(0, 10), last_day: RECENT.slice(0, 10), tool: null, reason: 'rehome' }])
  })

  it('moving nothing requests no rebuild', async () => {
    await reset()
    await applyRehome(t.db, { projectId, toCostOwningUnitId: buNew, range: { from: 'all', confirmUnbounded: true } })
    expect((await t.client`SELECT 1 FROM usage_rollup_rebuild`).length).toBe(0)
  })

  it('a stale preview token refuses rather than writing a set nobody saw', async () => {
    await reset()
    await seedRow(RECENT, 10)
    const plan = await planRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })

    await seedRow(RECENT, 99)

    await expect(
      applyRehome(t.db, {
        projectId,
        toCostOwningUnitId: buNew,
        range: { from: 'all', confirmUnbounded: true },
        expectToken: plan.token,
      }),
    ).rejects.toBeInstanceOf(RehomePlanStale)

    expect((await couOf())[buOld]).toBe(2)
  })

  it('an unchanged plan applies under its own token', async () => {
    await reset()
    await seedRow(RECENT, 10)
    const plan = await planRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })
    const res = await applyRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
      expectToken: plan.token,
    })
    expect(res.updated).toBe(1)
  })

  it('is idempotent — a second run moves nothing and claims nothing', async () => {
    await reset()
    await seedRow(RECENT, 10)
    const opts = {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all' as const, confirmUnbounded: true as const },
    }
    expect((await applyRehome(t.db, opts)).updated).toBe(1)
    const second = await applyRehome(t.db, opts)
    expect(second.updated).toBe(0)
    expect(second.totalUsd).toBe(0)
  })

  it('planRehome writes nothing', async () => {
    await reset()
    await seedRow(RECENT, 10)
    await planRehome(t.db, {
      projectId,
      toCostOwningUnitId: buNew,
      range: { from: 'all', confirmUnbounded: true },
    })
    expect((await couOf())[buOld]).toBe(1)
  })
})
