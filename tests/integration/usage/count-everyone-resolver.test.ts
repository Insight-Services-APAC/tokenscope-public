import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest'
import postgres from 'postgres'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql, type SQL } from 'drizzle-orm'
import { ladderEndedProjectSql, ladderSharesSql, unplacedMoneyShareSql } from '../../../server/usage/ladder'
import { projectLastDaySql } from '../../../server/projects/end-date'

let t: TestDb
let region = ''
const unit: Record<string, string> = {}
const person: Record<string, string> = {}
const proj: Record<string, string> = {}

function daysAgo(n: number): string {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() - n)
  return d.toISOString().slice(0, 10)
}
const D = [daysAgo(20), daysAgo(19), daysAgo(18)]

async function addUnit(code: string, path: string): Promise<string> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, ${path}::ltree, ${code}, ${code}, 'bu', ${!path.includes('.')})
    RETURNING id::text AS id`
  return r.id
}

async function addPerson(key: string, unitId: string, signedIn: boolean): Promise<string> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active, signed_in_at)
    VALUES (${'oid-' + key}, ${key + '@ce.test'}, ${key}, ${region}::uuid, ${unitId}::uuid, true,
            ${signedIn ? new Date().toISOString() : null}::timestamptz)
    RETURNING id::text AS id`
  return r.id
}

async function addProject(code: string, endedDaysAgo: number | null = null): Promise<string> {
  const end = endedDaysAgo === null ? null : `${daysAgo(endedDaysAgo)}T12:00:00Z`
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
    VALUES (${code}, ${'h-' + code}, ${code}, 'internal', ${region}::uuid, ${unit.fin}::uuid, ${end}::timestamptz)
    RETURNING id::text AS id`
  return r.id
}

async function providerDay(p: string, day: string, usd: number, tokens = 1000): Promise<void> {
  await t.client`INSERT INTO actual_spend
      (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
       region_id, org_unit_id, cost_owning_unit_id, dimension_source)
    SELECT ${p}::uuid, ${day}::date, 'claude-code', ${tokens}, 0, ${usd}, 'anthropic-analytics-api', false,
           tm.region_id, tm.org_unit_id, ${unit.fin}::uuid, 'ingest-snapshot'
      FROM teammate tm WHERE tm.id = ${p}::uuid`
}

async function restOfDay(p: string, day: string, usd: number, project: string | null = null, basis: string | null = null) {
  await t.client`INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, project_basis)
    SELECT ${p}::uuid, tm.region_id, tm.org_unit_id, ${day}::date, 'claude-code', ${usd}, 1000,
           ${project}::uuid, ${basis}
      FROM teammate tm WHERE tm.id = ${p}::uuid`
}

interface AssignOpts {
  shares: Array<[string, number]>
  people?: string[]
  units?: string[]
  from: string
  to?: string | null
  tools?: string[] | null
  status?: string
  changeOf?: string
}

async function assign(o: AssignOpts, client = t.client, pause?: () => Promise<void>): Promise<string> {
  return client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, replaces_id, from_day, to_day, tools)
      VALUES (${o.changeOf ? 'waiting' : (o.status ?? 'active')}, ${person.boss}::uuid, ${o.changeOf ?? null}::uuid,
              ${o.from}::date, ${o.to ?? null}::date, ${o.tools ?? null}::text[])
      RETURNING id::text AS id`
    for (const [p, pct] of o.shares) {
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a.id}::uuid, ${p}::uuid, ${pct})`
    }
    for (const p of o.people ?? []) {
      await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a.id}::uuid, ${p}::uuid)`
    }
    for (const u of o.units ?? []) {
      await tx`INSERT INTO usage_assignment_target (assignment_id, org_unit_id) VALUES (${a.id}::uuid, ${u}::uuid)`
    }
    await tx`SELECT usage_assignment_sync_claims(${a.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a.id}::uuid)`
    if (pause) await pause()
    if (!o.changeOf) await tx`SELECT usage_assignment_resolve(${a.id}::uuid, 'test')`
    return a.id
  }) as Promise<string>
}

async function removeAssignment(id: string): Promise<void> {
  await t.client.begin(async (tx) => {
    await tx`UPDATE usage_assignment SET status = 'deleted' WHERE id = ${id}::uuid`
    await tx`SELECT usage_assignment_sync_claims(${id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${id}::uuid, 'test')`
  })
}

async function endOn(id: string, day: string): Promise<void> {
  await t.client.begin(async (tx) => {
    await tx`UPDATE usage_assignment SET to_day = ${day}::date WHERE id = ${id}::uuid`
    await tx`SELECT usage_assignment_sync_claims(${id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${id}::uuid, 'test')`
  })
}

async function editShares(id: string, shares: Array<[string, number]>): Promise<void> {
  await t.client.begin(async (tx) => {
    await tx`DELETE FROM usage_assignment_share WHERE assignment_id = ${id}::uuid`
    for (const [p, pct] of shares) {
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${id}::uuid, ${p}::uuid, ${pct})`
    }
    await tx`SELECT usage_assignment_resolve(${id}::uuid, 'test')`
  })
}

async function leave(id: string, p: string): Promise<void> {
  await t.client.begin(async (tx) => {
    await tx`INSERT INTO usage_assignment_leave (assignment_id, teammate_id) VALUES (${id}::uuid, ${p}::uuid)`
    await tx`SELECT usage_resolve_person(${p}::uuid, 'leave', 'test')`
  })
}

async function setDefault(p: string, project: string, from: string, tool = '*'): Promise<void> {
  await t.client.begin(async (tx) => {
    const [d] = await tx<{ id: string }[]>`INSERT INTO person_default_project (teammate_id, tool, from_day)
      VALUES (${p}::uuid, ${tool}, ${from}::date) RETURNING id::text AS id`
    await tx`INSERT INTO person_default_share (default_id, project_id, pct) VALUES (${d.id}::uuid, ${project}::uuid, 100)`
    await tx`SELECT usage_resolve_person(${p}::uuid, 'default', 'test')`
  })
}

async function effective(p: string): Promise<Array<{ tool: string; basis: string; shares: string[] }>> {
  const rows = await t.client<{ tool: string; basis: string; shares: string[] }[]>`
    SELECT e.tool, e.basis,
           ARRAY(SELECT pr.code || ' ' || (s->>'pct')
                   FROM jsonb_array_elements(e.shares) s JOIN project pr ON pr.id = (s->>'p')::uuid
                  ORDER BY pr.code) AS shares
      FROM usage_effective e
     WHERE e.teammate_id = ${p}::uuid
     ORDER BY e.tool, lower(e.period) NULLS FIRST`
  return rows.map((r) => ({ tool: r.tool, basis: r.basis, shares: r.shares }))
}

async function resolved(p: string): Promise<Record<string, number>> {
  const rows = await t.client<{ k: string; usd: string }[]>`
    SELECT COALESCE(pr.code, '-') || '/' || u.basis AS k, SUM(u.cost_usd)::text AS usd
      FROM v_resolved_usage u LEFT JOIN project pr ON pr.id = u.project_id
     WHERE u.teammate_id = ${p}::uuid
     GROUP BY 1`
  return Object.fromEntries(rows.map((r) => [r.k, Number(r.usd)]))
}

async function expectCountedOnce(): Promise<void> {
  const [r] = await t.client<{ a_usd: string; b_usd: string; a_tok: string; b_tok: string }[]>`
    SELECT (SELECT COALESCE(SUM(cost_usd), 0) FROM v_resolved_usage)::numeric(20, 6)::text AS a_usd,
           (SELECT COALESCE(SUM(cost_usd), 0) FROM v_complete_usage
             WHERE identity_state IS DISTINCT FROM 'provisional')::numeric(20, 6)::text AS b_usd,
           (SELECT COALESCE(SUM(tokens), 0) FROM v_resolved_usage)::text AS a_tok,
           (SELECT COALESCE(SUM(tokens), 0) FROM v_complete_usage
             WHERE identity_state IS DISTINCT FROM 'provisional')::text AS b_tok`
  expect(r.a_usd).toBe(r.b_usd)
  expect(r.a_tok).toBe(r.b_tok)
  const [k] = await t.client<{ n: number }[]>`
    WITH a AS (
      SELECT teammate_id, tool, ts_event, model, token_type, usage_provenance,
             SUM(cost_usd)::numeric(20, 6) AS usd, COALESCE(SUM(tokens), 0)::bigint AS tok
        FROM v_resolved_usage GROUP BY 1, 2, 3, 4, 5, 6),
    b AS (
      SELECT teammate_id, tool, ts_event, model, token_type, usage_provenance,
             SUM(cost_usd)::numeric(20, 6) AS usd, COALESCE(SUM(tokens), 0)::bigint AS tok
        FROM v_complete_usage WHERE identity_state IS DISTINCT FROM 'provisional' GROUP BY 1, 2, 3, 4, 5, 6)
    SELECT COUNT(*)::int AS n FROM (
      (SELECT * FROM a EXCEPT ALL SELECT * FROM b)
      UNION ALL
      (SELECT * FROM b EXCEPT ALL SELECT * FROM a)
    ) d`
  expect(k.n).toBe(0)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('ce', 'Count Everyone') RETURNING id::text AS id`
  region = r.id
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`
  unit.fin = await addUnit('fin', 'fin')
  unit.ops = await addUnit('ops', 'fin.ops')
  unit.eng = await addUnit('eng', 'eng')
  person.boss = await addPerson('boss', unit.fin, true)
  person.n1 = await addPerson('n1', unit.ops, false)
  person.n2 = await addPerson('n2', unit.ops, false)
  person.s1 = await addPerson('s1', unit.ops, true)
  person.e1 = await addPerson('e1', unit.eng, false)
  proj.A = await addProject('PA')
  proj.B = await addProject('PB')
  proj.C = await addProject('PC')
  for (const day of D) {
    await providerDay(person.n1, day, 10)
    await providerDay(person.n2, day, 10)
    await providerDay(person.e1, day, 10)
  }
  await restOfDay(person.s1, D[0], 10, proj.C, 'person-tag')
  await restOfDay(person.s1, D[1], 10)
  await restOfDay(person.s1, D[2], 10)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(async () => {
  await t.client`DELETE FROM usage_assignment`
  await t.client`DELETE FROM person_default_project`
  await t.client`DELETE FROM usage_effective`
  await t.client`DELETE FROM usage_rollup_rebuild`
})

describe('the ladder', () => {
  it('with nothing assigned, untagged usage is "not broken down yet" and a tag stays the person\'s', async () => {
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    expect(await resolved(person.s1)).toEqual({ 'PC/own-tag': 10, '-/none': 20 })
    await expectCountedOnce()
  })

  it('a unit assignment covers people who never signed in; the person\'s own tag still wins', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    expect(await resolved(person.s1)).toEqual({ 'PC/own-tag': 10, 'PA/assigned': 20 })
    expect(await resolved(person.e1)).toEqual({ '-/none': 30 })
    await expectCountedOnce()
  })

  it('named beats unit, and a nearer unit beats one further up', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await assign({ shares: [[proj.B, 100]], units: [unit.ops], from: D[1] })
    await assign({ shares: [[proj.C, 100]], people: [person.n2], from: D[2] })
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 10, 'PB/assigned': 20 })
    expect(await resolved(person.n2)).toEqual({ 'PA/assigned': 10, 'PB/assigned': 10, 'PC/assigned': 10 })
    await expectCountedOnce()
  })

  it('the person\'s own default beats an assignment, from the day it is saved and only where they may use the project', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES (${proj.B}::uuid, ${person.n1}::uuid, tstzrange(${D[1] + 'T00:00:00Z'}::timestamptz, NULL))`
    await t.client.begin(async (tx) => {
      const [d] = await tx<{ id: string }[]>`INSERT INTO person_default_project (teammate_id, from_day)
        VALUES (${person.n1}::uuid, ${D[0]}::date) RETURNING id::text AS id`
      await tx`INSERT INTO person_default_share (default_id, project_id, pct) VALUES (${d.id}::uuid, ${proj.B}::uuid, 100)`
      await tx`SELECT usage_resolve_person(${person.n1}::uuid, 'default', 'test')`
    })
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 10, 'PB/own-default': 20 })
    await t.client`DELETE FROM project_assignment WHERE teammate_id = ${person.n1}::uuid`
    await expectCountedOnce()
  })

  it('a default stops with the membership: the day the membership ends is not included', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES (${proj.B}::uuid, ${person.n1}::uuid,
              tstzrange(${D[1] + 'T00:00:00Z'}::timestamptz, ${D[2] + 'T00:00:00Z'}::timestamptz, '[)'))`
    try {
      await setDefault(person.n1, proj.B, D[0])
      expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 20, 'PB/own-default': 10 })
      await expectCountedOnce()
    } finally {
      await t.client`DELETE FROM project_assignment WHERE teammate_id = ${person.n1}::uuid`
    }
  })

  it('an assignment for one tool does not make a default eligible for another', async () => {
    await assign({ shares: [[proj.B, 100]], people: [person.n1], from: D[0], tools: ['claude-ai'] })
    await setDefault(person.n1, proj.B, D[0], 'claude-code')
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    expect(await effective(person.n1)).toEqual([{ tool: 'claude-ai', basis: 'assigned', shares: ['PB 100'] }])
    await setDefault(person.n1, proj.B, D[0])
    expect(await effective(person.n1)).toEqual([{ tool: 'claude-ai', basis: 'own-default', shares: ['PB 100'] }])
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    await expectCountedOnce()
  })

  it('a person named in an assignment that also covers their unit is covered both ways', async () => {
    const a = await assign({ shares: [[proj.A, 100]], people: [person.n1], units: [unit.ops], from: D[0] })
    const rows = await t.client<{ via: string | null }[]>`
      SELECT via_unit_id::text AS via FROM usage_assignment_member
       WHERE assignment_id = ${a}::uuid AND teammate_id = ${person.n1}::uuid ORDER BY via_unit_id NULLS FIRST`
    expect(rows.map((r) => r.via)).toEqual([null, unit.ops])
    await t.client.begin(async (tx) => {
      await tx`DELETE FROM usage_assignment_target WHERE assignment_id = ${a}::uuid AND teammate_id = ${person.n1}::uuid`
      await tx`SELECT usage_assignment_sync_claims(${a}::uuid)`
      await tx`SELECT usage_assignment_sync_members(${a}::uuid)`
      await tx`SELECT usage_assignment_resolve(${a}::uuid, 'test')`
    })
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
  })

  it('"not on a project" is the person\'s own choice and beats an assignment', async () => {
    await t.client`UPDATE unaccounted_usage SET project_basis = 'person-none'
      WHERE teammate_id = ${person.s1}::uuid AND day = ${D[1]}::date`
    await assign({ shares: [[proj.A, 100]], people: [person.s1], from: D[0] })
    expect(await resolved(person.s1)).toEqual({ 'PC/own-tag': 10, '-/own-tag': 10, 'PA/assigned': 10 })
    await t.client`UPDATE unaccounted_usage SET project_basis = NULL
      WHERE teammate_id = ${person.s1}::uuid AND day = ${D[1]}::date`
  })

  it('a waiting assignment moves nothing', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0], status: 'waiting' })
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
  })

  it('a change waiting on an assignment moves nothing and covers nobody; the accepted version stays', async () => {
    const a = await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0], to: D[1] })
    const before = await effective(person.n1)
    await t.client`DELETE FROM usage_rollup_rebuild`
    const change = await assign({ shares: [[proj.B, 100]], people: [person.n1, person.n2], from: D[0], to: D[2], changeOf: a })
    expect(await t.client`SELECT 1 FROM usage_assignment_member WHERE assignment_id = ${change}::uuid`).toHaveLength(0)
    expect(await effective(person.n1)).toEqual(before)
    expect(await effective(person.n2)).toEqual([])
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 20, '-/none': 10 })
    expect(await resolved(person.n2)).toEqual({ '-/none': 30 })
    expect(await t.client`SELECT 1 FROM usage_rollup_rebuild`).toHaveLength(0)
    await t.client`SELECT usage_resolve_person(${person.n2}::uuid, 'test', 'test')`
    expect(await resolved(person.n2)).toEqual({ '-/none': 30 })
    await expectCountedOnce()
  })

  it('leaving takes the person off it, past and future', async () => {
    const a = await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client.begin(async (tx) => {
      await tx`INSERT INTO usage_assignment_leave (assignment_id, teammate_id) VALUES (${a}::uuid, ${person.n1}::uuid)`
      await tx`SELECT usage_resolve_person(${person.n1}::uuid, 'leave', 'test')`
    })
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    expect(await resolved(person.n2)).toEqual({ 'PA/assigned': 30 })
  })
})

describe('splits', () => {
  it('shares add back to each row exactly, dollars and tokens', async () => {
    await t.client`INSERT INTO actual_spend
        (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt,
         region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${person.e1}::uuid, ${daysAgo(10)}::date, 'claude-code', 1001, 0, 10.000001,
              'anthropic-analytics-api', false, ${region}::uuid, ${unit.eng}::uuid, ${unit.fin}::uuid, 'ingest-snapshot')`
    await assign({ shares: [[proj.A, 33], [proj.B, 33], [proj.C, 34]], people: [person.e1], from: daysAgo(10) })
    const rows = await t.client<{ code: string; usd: string; tokens: string }[]>`
      SELECT pr.code, u.cost_usd::text AS usd, u.tokens::text AS tokens
        FROM v_resolved_usage u JOIN project pr ON pr.id = u.project_id
       WHERE u.teammate_id = ${person.e1}::uuid AND u.ts_event = ${daysAgo(10) + 'T00:00:00Z'}::timestamptz
       ORDER BY pr.code`
    const usd = rows.reduce((s, r) => s + Math.round(Number(r.usd) * 1e6), 0)
    const tokens = rows.reduce((s, r) => s + Number(r.tokens), 0)
    expect(usd).toBe(10_000_001)
    expect(tokens).toBe(1001)
    expect(rows.map((r) => r.code)).toEqual(['PA', 'PB', 'PC'])
    expect(rows[0].usd).toBe('3.300000')
    expect(rows[2].usd).toBe('3.400001')
    await expectCountedOnce()
    await t.client`DELETE FROM actual_spend WHERE teammate_id = ${person.e1}::uuid AND date = ${daysAgo(10)}::date`
  })
})

describe('the overlap guard', () => {
  it('refuses a second assignment for the same unit, tool and days', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.ops], from: D[0], to: D[2] })
    await expect(assign({ shares: [[proj.B, 100]], units: [unit.ops], from: D[2], tools: ['claude-code'] })).rejects.toMatchObject({
      code: '23P01',
    })
    await expect(assign({ shares: [[proj.B, 100]], units: [unit.fin], from: D[0] })).resolves.toBeTypeOf('string')
  })

  it('a waiting change and its assignment are one group: they never collide, and a third cannot take what the change asks for', async () => {
    const a = await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0], to: D[1] })
    const change = await assign({ shares: [[proj.A, 100]], people: [person.n1, person.n2], from: D[0], to: D[2], changeOf: a })
    const groups = await t.client<{ group_id: string }[]>`
      SELECT DISTINCT group_id::text AS group_id FROM usage_assignment_claim WHERE assignment_id IN (${a}::uuid, ${change}::uuid)`
    expect(groups.map((g) => g.group_id)).toEqual([a])
    await expect(assign({ shares: [[proj.B, 100]], people: [person.n2], from: D[2], to: D[2] })).rejects.toMatchObject({ code: '23P01' })
    await expect(assign({ shares: [[proj.B, 100]], people: [person.n1], from: D[2], to: D[2] })).rejects.toMatchObject({ code: '23P01' })
    await expect(assign({ shares: [[proj.B, 100]], people: [person.n1], from: D[0], to: D[1], changeOf: a })).rejects.toMatchObject({ code: '23505' })
    await t.client.begin(async (tx) => {
      await tx`UPDATE usage_assignment SET status = 'declined' WHERE id = ${change}::uuid`
      await tx`SELECT usage_assignment_sync_claims(${change}::uuid)`
    })
    expect(await t.client`SELECT 1 FROM usage_assignment_claim WHERE assignment_id = ${change}::uuid`).toHaveLength(0)
    await expect(assign({ shares: [[proj.B, 100]], people: [person.n2], from: D[2], to: D[2] })).resolves.toBeTypeOf('string')
    await expect(assign({ shares: [[proj.B, 100]], people: [person.n1], from: D[1], to: D[1] })).rejects.toMatchObject({ code: '23P01' })
  })

  it('refuses the second of two concurrent saves', async () => {
    const c1 = postgres(t.url, { max: 1 })
    const c2 = postgres(t.url, { max: 1 })
    try {
      const results = await Promise.allSettled([
        assign({ shares: [[proj.A, 100]], people: [person.e1], from: D[0] }, c1),
        assign({ shares: [[proj.B, 100]], people: [person.e1], from: D[1] }, c2),
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
      expect(failed.reason).toMatchObject({ code: '23P01' })
    } finally {
      await c1.end()
      await c2.end()
    }
  })

  it('two saves covering the same people through different targets both go through', async () => {
    const c1 = postgres(t.url, { max: 1 })
    const c2 = postgres(t.url, { max: 1 })
    try {
      const results = await Promise.allSettled([
        assign({ shares: [[proj.A, 100]], units: [unit.ops], from: D[0], tools: ['claude-ai'] }, c1),
        assign({ shares: [[proj.B, 100]], people: [person.n2, person.n1], from: D[0], tools: ['claude-office'] }, c2),
      ])
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await effective(person.n1)).toEqual([
        { tool: 'claude-ai', basis: 'assigned', shares: ['PA 100'] },
        { tool: 'claude-office', basis: 'assigned', shares: ['PB 100'] },
      ])
    } finally {
      await c1.end()
      await c2.end()
    }
  })

  it('refuses a tool the product does not know', async () => {
    await expect(
      assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0], tools: ['no-such-tool'] }),
    ).rejects.toMatchObject({ code: '23514' })
  })
})

describe('joiners and leavers', () => {
  it('a person who moves counts for the new unit from today and stops for the old one the day before', async () => {
    const today = daysAgo(0)
    await providerDay(person.e1, daysAgo(1), 5)
    await providerDay(person.e1, today, 5)
    await assign({ shares: [[proj.A, 100]], units: [unit.eng], from: D[0] })
    await assign({ shares: [[proj.B, 100]], units: [unit.ops], from: D[0] })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${person.e1}::uuid`
    const m = await t.client<{ via: string; from_day: string; to_day: string | null }[]>`
      SELECT via_unit_id::text AS via, from_day::text, to_day::text FROM usage_assignment_member
       WHERE teammate_id = ${person.e1}::uuid ORDER BY via_unit_id = ${unit.eng}::uuid DESC`
    expect(m).toEqual([
      { via: unit.eng, from_day: '-infinity', to_day: daysAgo(1) },
      { via: unit.ops, from_day: today, to_day: null },
    ])
    expect(await resolved(person.e1)).toEqual({ 'PA/assigned': 35, 'PB/assigned': 5 })
    await expectCountedOnce()
    await t.client`UPDATE teammate SET org_unit_id = ${unit.eng}::uuid WHERE id = ${person.e1}::uuid`
    await t.client`DELETE FROM actual_spend WHERE teammate_id = ${person.e1}::uuid AND date >= ${daysAgo(1)}::date`
  })

  it('a first placement (from Unplaced) counts from the assignment\'s start', async () => {
    const [h] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, 'ce_unplaced', '__UNPLACED__', 'Unplaced', 'holding', false)
      ON CONFLICT (region_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING id::text AS id`
    const late = await addPerson('late', h.id, false)
    for (const day of D) await providerDay(late, day, 1)
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${late}::uuid`
    expect(await resolved(late)).toEqual({ 'PA/assigned': 3 })
  })

  it('joining a unit whose assignment already ended is not an error and covers nothing', async () => {
    const mover = await addPerson('mover-ended', unit.eng, false)
    await providerDay(mover, D[1], 2)
    await assign({ shares: [[proj.A, 100]], units: [unit.ops], from: D[0], to: D[2] })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${mover}::uuid`
    const rows = await t.client`SELECT 1 FROM usage_assignment_member WHERE teammate_id = ${mover}::uuid`
    expect(rows).toHaveLength(0)
    expect(await resolved(mover)).toEqual({ '-/none': 2 })
  })

  it('leaving a unit whose assignment has not started yet is not an error', async () => {
    const mover = await addPerson('mover-future', unit.ops, false)
    await providerDay(mover, D[1], 2)
    await assign({ shares: [[proj.A, 100]], units: [unit.ops], from: daysAgo(-5) })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.eng}::uuid WHERE id = ${mover}::uuid`
    expect(await resolved(mover)).toEqual({ '-/none': 2 })
    await t.client`UPDATE teammate SET org_unit_id = ${unit.ops}::uuid WHERE id = ${mover}::uuid`
    expect(await resolved(mover)).toEqual({ '-/none': 2 })
  })

  it('a person who moves in while an assignment for the unit is being saved is covered', async () => {
    const mover = await addPerson('mover-race', unit.fin, false)
    await providerDay(mover, daysAgo(0), 2)
    const c1 = postgres(t.url, { max: 1 })
    const c2 = postgres(t.url, { max: 1 })
    let moved = false
    try {
      let move: Promise<unknown> = Promise.resolve()
      const a = await assign({ shares: [[proj.A, 100]], units: [unit.eng], from: D[0] }, c1, async () => {
        move = c2`UPDATE teammate SET org_unit_id = ${unit.eng}::uuid WHERE id = ${mover}::uuid`.then(() => {
          moved = true
        })
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect(moved).toBe(false)
      })
      await move
      expect(moved).toBe(true)
      const rows = await t.client<{ from_day: string }[]>`
        SELECT from_day::text FROM usage_assignment_member
         WHERE assignment_id = ${a}::uuid AND teammate_id = ${mover}::uuid`
      expect(rows.map((r) => r.from_day)).toEqual([daysAgo(0)])
      expect(await resolved(mover)).toEqual({ 'PA/assigned': 2 })
    } finally {
      await c1.end()
      await c2.end()
    }
  })

  it('a unit that moves keeps its own assignment at its new depth from today; a rename moves nobody', async () => {
    const today = daysAgo(0)
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await assign({ shares: [[proj.B, 100]], units: [unit.ops], from: D[0] })
    const rowsOf = async () => {
      const rows = await t.client<{ via: string; rank: number; from_day: string; to_day: string | null }[]>`
        SELECT m.via_unit_id::text AS via, m.rank, m.from_day::text, m.to_day::text FROM usage_assignment_member m
         WHERE m.teammate_id = ${person.n1}::uuid ORDER BY m.rank, m.from_day`
      return rows.map((r) => ({ via: r.via, rank: r.rank, from_day: r.from_day, to_day: r.to_day }))
    }
    const before = await rowsOf()
    expect(before).toEqual([
      { via: unit.fin, rank: 1, from_day: '-infinity', to_day: null },
      { via: unit.ops, rank: 2, from_day: '-infinity', to_day: null },
    ])
    await t.client`DELETE FROM usage_rollup_rebuild`
    try {
      await t.client`UPDATE org_unit SET path = 'fin.opsx' WHERE id = ${unit.ops}::uuid`
      expect(await rowsOf()).toEqual(before)
      expect(await t.client`SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = 'unit-move'`).toHaveLength(0)

      await t.client`UPDATE org_unit SET path = 'opsx' WHERE id = ${unit.ops}::uuid`
      expect(await rowsOf()).toEqual([
        { via: unit.fin, rank: 1, from_day: '-infinity', to_day: daysAgo(1) },
        { via: unit.ops, rank: 1, from_day: today, to_day: null },
        { via: unit.ops, rank: 2, from_day: '-infinity', to_day: daysAgo(1) },
      ])
      expect(await resolved(person.n1)).toEqual({ 'PB/assigned': 30 })
      expect(await t.client`SELECT 1 FROM usage_rollup_rebuild`).toHaveLength(0)
      await expectCountedOnce()
    } finally {
      await t.client`DELETE FROM usage_assignment`
      await t.client`UPDATE org_unit SET path = 'fin.ops' WHERE id = ${unit.ops}::uuid`
    }
  })

  it('a unit moved out from under an assigned parent: its people stop today, with one rebuild request for them all', async () => {
    const today = daysAgo(0)
    await providerDay(person.n1, today, 4)
    await providerDay(person.n2, today, 4)
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client`DELETE FROM usage_rollup_rebuild`
    try {
      await t.client`UPDATE org_unit SET path = 'opsy' WHERE id = ${unit.ops}::uuid`
      expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30, '-/none': 4 })
      expect(await resolved(person.n2)).toEqual({ 'PA/assigned': 30, '-/none': 4 })
      const reqs = await t.client<{ people: string[]; first_day: string; last_day: string }[]>`
        SELECT people::text[] AS people, first_day::text, last_day::text FROM usage_rollup_rebuild`
      expect(reqs).toHaveLength(1)
      expect(reqs[0].people).toEqual(expect.arrayContaining([person.n1, person.n2]))
      expect(reqs[0].first_day).toBe(today)
      expect(reqs[0].last_day).toBe(today)
      await expectCountedOnce()
    } finally {
      await t.client`DELETE FROM usage_assignment`
      await t.client`UPDATE org_unit SET path = 'fin.ops' WHERE id = ${unit.ops}::uuid`
      await t.client`DELETE FROM actual_spend WHERE teammate_id IN (${person.n1}::uuid, ${person.n2}::uuid) AND date = ${today}::date`
    }
  })
})

describe('what never moves', () => {
  it('days on an ended project stay there when the person leaves', async () => {
    const ended = await addProject('PEND', 19)
    const a = await assign({ shares: [[ended, 100]], people: [person.n2], from: D[0] })
    expect(await resolved(person.n2)).toEqual({ 'PEND/assigned': 20, '-/none': 10 })
    await t.client.begin(async (tx) => {
      await tx`INSERT INTO usage_assignment_leave (assignment_id, teammate_id) VALUES (${a}::uuid, ${person.n2}::uuid)`
      await tx`SELECT usage_resolve_person(${person.n2}::uuid, 'leave', 'test')`
    })
    expect(await resolved(person.n2)).toEqual({ 'PEND/assigned': 20, '-/none': 10 })
    await removeAssignment(a)
    expect(await resolved(person.n2)).toEqual({ 'PEND/assigned': 20, '-/none': 10 })
    await expectCountedOnce()
  })

  it('ending an assignment from an earlier day takes back only days that are not frozen', async () => {
    const ended = await addProject('PEND6', 19)
    const live = await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0] })
    const frozen = await assign({ shares: [[ended, 100]], people: [person.n2], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    expect(await resolved(person.n2)).toEqual({ 'PEND6/assigned': 20, '-/none': 10 })
    await endOn(live, D[0])
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 10, '-/none': 20 })
    await endOn(frozen, D[0])
    expect(await resolved(person.n2)).toEqual({ 'PEND6/assigned': 20, '-/none': 10 })
    await expectCountedOnce()
  })

  it('a split keeps only the ended project\'s share frozen', async () => {
    const ended = await addProject('PEND2', 19)
    const a = await assign({ shares: [[ended, 60], [proj.A, 40]], people: [person.n1], from: D[0] })
    await t.client.begin(async (tx) => {
      await tx`INSERT INTO usage_assignment_leave (assignment_id, teammate_id) VALUES (${a}::uuid, ${person.n1}::uuid)`
      await tx`SELECT usage_resolve_person(${person.n1}::uuid, 'leave', 'test')`
    })
    expect(await resolved(person.n1)).toEqual({ 'PEND2/assigned': 12, '-/none': 18 })
    await expectCountedOnce()
  })

  it('editing a split after one of its projects ended leaves that project\'s days where they were', async () => {
    const ended = await addProject('PEND3', 19)
    const a = await assign({ shares: [[ended, 60], [proj.A, 40]], people: [person.n1], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PEND3/assigned': 12, 'PA/assigned': 12, '-/none': 6 })
    await editShares(a, [[proj.A, 50], [proj.B, 50]])
    expect(await resolved(person.n1)).toEqual({ 'PEND3/assigned': 12, 'PA/assigned': 9, 'PB/assigned': 9 })
    await expectCountedOnce()
    await t.client`DELETE FROM usage_rollup_rebuild`
    await t.client`SELECT usage_assignment_resolve(${a}::uuid, 'again')`
    expect(await t.client`SELECT 1 FROM usage_rollup_rebuild`).toHaveLength(0)
    expect(await resolved(person.n1)).toEqual({ 'PEND3/assigned': 12, 'PA/assigned': 9, 'PB/assigned': 9 })
  })

  it('a new winner on frozen days gets only what the ended project leaves', async () => {
    const ended = await addProject('PEND4', 19)
    await assign({ shares: [[ended, 60], [proj.A, 40]], units: [unit.ops], from: D[0] })
    await assign({ shares: [[proj.B, 100]], people: [person.n1], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PEND4/assigned': 12, 'PB/assigned': 18 })
    expect(await resolved(person.n2)).toEqual({ 'PEND4/assigned': 12, 'PA/assigned': 12, '-/none': 6 })
    await expectCountedOnce()
  })

  it('leaving a part-frozen split hands the unfrozen part to the assignment beneath it', async () => {
    const ended = await addProject('PEND5', 19)
    const child = await assign({ shares: [[ended, 60], [proj.A, 40]], units: [unit.ops], from: D[0] })
    await assign({ shares: [[proj.B, 100]], units: [unit.fin], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PEND5/assigned': 12, 'PA/assigned': 12, '-/none': 6 })
    await leave(child, person.n1)
    expect(await resolved(person.n1)).toEqual({ 'PEND5/assigned': 12, 'PB/assigned': 18 })
    await expectCountedOnce()
  })

  it('a backdated assignment stops at the edit floor', async () => {
    const [f] = await t.client<{ d: string }[]>`SELECT usage_edit_floor()::text AS d`
    const before = new Date(`${f.d}T00:00:00Z`)
    before.setUTCDate(before.getUTCDate() - 5)
    await assign({ shares: [[proj.A, 100]], people: [person.e1], from: before.toISOString().slice(0, 10) })
    const [e] = await t.client<{ lo: string }[]>`
      SELECT MIN(lower(period))::text AS lo FROM usage_effective WHERE teammate_id = ${person.e1}::uuid`
    expect(e.lo).toBe(f.d)
  })
})

describe('the rollup is told', () => {
  it('an assignment asks for a rebuild of exactly its people and days', async () => {
    const a = await assign({ shares: [[proj.A, 100]], people: [person.n1, person.n2], from: D[1], to: D[2] })
    const [r] = await t.client<{ people: string[]; first_day: string; last_day: string }[]>`
      SELECT people::text[] AS people, first_day::text, last_day::text
        FROM usage_rollup_rebuild WHERE dedupe_key = ${'assignment:' + a}`
    expect([...r.people].sort()).toEqual([person.n1, person.n2].sort())
    expect(r.first_day).toBe(D[1])
    expect(r.last_day).toBe(D[2])
  })

  it('a save that changes nothing asks for nothing', async () => {
    const a = await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0] })
    await t.client`DELETE FROM usage_rollup_rebuild`
    await t.client`SELECT usage_assignment_resolve(${a}::uuid, 'again')`
    const rows = await t.client`SELECT 1 FROM usage_rollup_rebuild`
    expect(rows).toHaveLength(0)
  })
})

describe('the preview switch: off means assignments and defaults place nothing', () => {
  async function switchTo(on: boolean): Promise<number> {
    return await t.client.begin(async (tx) => {
      await tx`UPDATE preview_feature_setting SET ai_budget = ${on}, updated_at = now() WHERE key = 'policy'`
      const [r] = await tx<{ n: number }[]>`SELECT usage_switch_resolve('test')::int AS n`
      return r.n
    })
  }

  async function totals(): Promise<{ all: string; byUnit: Record<string, string>; byProject: Record<string, string> }> {
    const [all] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::numeric(20, 6)::text AS usd FROM v_resolved_usage`
    const byUnit = await t.client<{ k: string; usd: string }[]>`
      SELECT COALESCE(ou.code, '-') AS k, SUM(u.cost_usd)::numeric(20, 6)::text AS usd
        FROM v_resolved_usage u LEFT JOIN org_unit ou ON ou.id = u.org_unit_id GROUP BY 1`
    const byProject = await t.client<{ k: string; usd: string }[]>`
      SELECT COALESCE(pr.code, '-') AS k, SUM(u.cost_usd)::numeric(20, 6)::text AS usd
        FROM v_resolved_usage u LEFT JOIN project pr ON pr.id = u.project_id GROUP BY 1`
    const map = (rows: Array<{ k: string; usd: string }>) => Object.fromEntries(rows.map((r) => [r.k, r.usd]))
    return { all: all.usd, byUnit: map(byUnit), byProject: map(byProject) }
  }

  afterEach(async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    await t.client`DELETE FROM project_assignment WHERE teammate_id = ${person.e1}::uuid`
  })

  it('off takes placed usage off its projects and on puts it back exactly; the company and every unit total the same throughout', async () => {
    await assign({ shares: [[proj.A, 100]], units: [unit.fin], from: D[0] })
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES (${proj.B}::uuid, ${person.e1}::uuid, tstzrange(${D[0] + 'T00:00:00Z'}::timestamptz, NULL))`
    await setDefault(person.e1, proj.B, D[0])
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    expect(await resolved(person.e1)).toEqual({ 'PB/own-default': 30 })
    const before = await totals()
    const stored = async () => {
      const [r] = await t.client<{ a: number; m: number; d: number }[]>`
        SELECT (SELECT COUNT(*) FROM usage_assignment WHERE status = 'active')::int AS a,
               (SELECT COUNT(*) FROM usage_assignment_member)::int AS m,
               (SELECT COUNT(*) FROM person_default_project)::int AS d`
      return r
    }
    const storedBefore = await stored()
    const [placed] = await t.client<{ n: number }[]>`SELECT COUNT(DISTINCT teammate_id)::int AS n FROM usage_effective`
    expect(placed.n).toBeGreaterThan(0)
    await t.client`DELETE FROM usage_rollup_rebuild`

    expect(await switchTo(false)).toBe(placed.n)
    expect(await t.client`SELECT 1 FROM usage_effective`).toHaveLength(0)
    expect(await stored()).toEqual(storedBefore)
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    expect(await resolved(person.e1)).toEqual({ '-/none': 30 })
    expect(await resolved(person.s1)).toEqual({ 'PC/own-tag': 10, '-/none': 20 })
    const off = await totals()
    expect(off.all).toBe(before.all)
    expect(off.byUnit).toEqual(before.byUnit)
    expect(off.byProject.PA).toBeUndefined()
    expect(off.byProject.PB).toBeUndefined()
    await expectCountedOnce()
    const asked = await t.client<{ k: string; first_day: string }[]>`
      SELECT dedupe_key AS k, first_day::text FROM usage_rollup_rebuild`
    expect(asked).toEqual([{ k: 'preview-switch', first_day: D[0] }])

    expect(await switchTo(true)).toBe(placed.n)
    expect(await totals()).toEqual(before)
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    expect(await resolved(person.e1)).toEqual({ 'PB/own-default': 30 })
    await expectCountedOnce()
  })

  it('while off nothing places anyone and an assignment opens no tag gate; both come back with the switch', async () => {
    await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0] })
    const gateShut = async () => {
      const [r] = await t.client<{ shut: boolean }[]>`
        SELECT isempty(usage_person_assigned_days(${person.n1}::uuid, ${proj.A}::uuid, 'claude-code')) AS shut`
      return r.shut
    }
    expect(await gateShut()).toBe(false)
    await switchTo(false)
    expect(await gateShut()).toBe(true)
    const late = await assign({ shares: [[proj.B, 100]], people: [person.n2], from: D[0] })
    expect(await t.client`SELECT 1 FROM usage_assignment_member WHERE assignment_id = ${late}::uuid`).toHaveLength(1)
    expect(await effective(person.n2)).toEqual([])
    expect(await resolved(person.n2)).toEqual({ '-/none': 30 })
    await t.client`SELECT usage_resolve_person(${person.n1}::uuid, 'test', 'test')`
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    await expectCountedOnce()

    await switchTo(true)
    expect(await gateShut()).toBe(false)
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    expect(await resolved(person.n2)).toEqual({ 'PB/assigned': 30 })
    await expectCountedOnce()
  })

  it('usage on a project that has ended stays where it is, off and on', async () => {
    const ended = await addProject('PENDSW', 19)
    await assign({ shares: [[ended, 100]], people: [person.n2], from: D[0] })
    await assign({ shares: [[proj.A, 100]], people: [person.n1], from: D[0] })
    const frozen = { 'PENDSW/assigned': 20, '-/none': 10 }
    expect(await resolved(person.n2)).toEqual(frozen)
    await switchTo(false)
    expect(await resolved(person.n2)).toEqual(frozen)
    expect(await resolved(person.n1)).toEqual({ '-/none': 30 })
    await switchTo(true)
    expect(await resolved(person.n2)).toEqual(frozen)
    expect(await resolved(person.n1)).toEqual({ 'PA/assigned': 30 })
    await expectCountedOnce()
  })
})

describe("a project's last day: the day before its exclusive end", () => {
  async function addProjectEnding(code: string, endIso: string): Promise<string> {
    const [r] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES (${code}, ${'h-' + code}, ${code}, 'internal', ${region}::uuid, ${unit.fin}::uuid, ${endIso}::timestamptz)
      RETURNING id::text AS id`
    return r.id
  }
  const one = async <T extends Record<string, unknown>>(q: SQL): Promise<T> => [...(await t.db.execute<T>(q))][0]!
  const ladderOn = async (p: string, day: string) => {
    const who = sql`${p}::uuid`
    const tool = sql`'claude-code'::text`
    const d = sql`${day}::date`
    const shares = [...(await t.db.execute<{ code: string; live: boolean; ended: boolean }>(sql`SELECT s.code, s.live, s.ended FROM ${ladderSharesSql(who, tool, d)} s`))]
    const { share } = await one<{ share: string }>(sql`SELECT ${unplacedMoneyShareSql(who, tool, d, sql`NULL::text`)}::text AS share`)
    const { code } = await one<{ code: string | null }>(sql`SELECT ${ladderEndedProjectSql(who, tool, d)} AS code`)
    return { shares, unplaced: Number(share), endedProject: code }
  }

  it('project_last_day: 1 Mar 00:00 UTC is 28 Feb; any later instant of 1 Mar is 1 Mar; an open end is NULL', async () => {
    const cases: [string | null, string | null][] = [
      ['2026-03-01T00:00:00Z', '2026-02-28'],
      ['2028-03-01T00:00:00Z', '2028-02-29'],
      ['2026-03-01T10:00:00+10:00', '2026-02-28'],
      ['2026-03-01T00:00:00.000001Z', '2026-03-01'],
      ['2026-03-01T12:00:00Z', '2026-03-01'],
      ['2026-02-28T23:59:59.999999Z', '2026-02-28'],
      [null, null],
    ]
    for (const [end, last] of cases) {
      const { d } = await one<{ d: string | null }>(sql`SELECT ${projectLastDaySql(sql`${end}::timestamptz`)}::text AS d`)
      expect([end, d]).toEqual([end, last])
    }
  })

  it('an assignment on a project ending at 00:00 keeps the day before and leaves the end day itself; the ladder reads the same', async () => {
    const p = await addProjectEnding('PLD', `${D[1]}T00:00:00Z`)
    await assign({ shares: [[p, 100]], people: [person.n2], from: D[0] })
    expect(await resolved(person.n2)).toEqual({ 'PLD/assigned': 10, '-/none': 20 })
    const before = await ladderOn(person.n2, D[0])
    expect(before).toEqual({ shares: [{ code: 'PLD', live: true, ended: true }], unplaced: 0, endedProject: 'PLD' })
    const endDay = await ladderOn(person.n2, D[1])
    expect(endDay).toEqual({ shares: [{ code: 'PLD', live: false, ended: true }], unplaced: 1, endedProject: null })
    const { frozen } = await one<{ frozen: string }>(sql`SELECT project_ended_day(${p}::uuid)::text AS frozen`)
    expect(frozen).toBe(D[0])
    await expectCountedOnce()
  })

  it('leaving freezes the share through its last day only', async () => {
    const p = await addProjectEnding('PLD2', `${D[1]}T00:00:00Z`)
    const a = await assign({ shares: [[p, 60], [proj.A, 40]], people: [person.n1], from: D[0] })
    expect(await resolved(person.n1)).toEqual({ 'PLD2/assigned': 6, 'PA/assigned': 12, '-/none': 12 })
    await leave(a, person.n1)
    expect(await resolved(person.n1)).toEqual({ 'PLD2/assigned': 6, '-/none': 24 })
    await expectCountedOnce()
  })

  it('the migration gives the end day a frozen share held to what comes next for that person', async () => {
    const p = await addProjectEnding('PLD5', `${D[1]}T00:00:00Z`)
    const a = await assign({ shares: [[p, 100]], units: [unit.ops], from: D[0] })
    await leave(a, person.n2)
    await assign({ shares: [[proj.A, 100]], people: [person.n2], from: D[1] })
    await t.client`UPDATE usage_effective SET period = daterange(${D[2]}::date, upper(period))
      WHERE teammate_id = ${person.n2}::uuid AND shares @> jsonb_build_array(jsonb_build_object('p', ${proj.A}::text))`
    await t.client`UPDATE usage_effective SET period = daterange(${D[0]}::date, ${D[2]}::date)
      WHERE teammate_id = ${person.n2}::uuid AND shares @> jsonb_build_array(jsonb_build_object('p', ${p}::text))`
    expect(await resolved(person.n2)).toEqual({ 'PLD5/assigned': 10, '-/none': 10, 'PA/assigned': 10 })
    const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0265_project_last_day.sql'), 'utf8')
    await t.client.unsafe(file.slice(file.indexOf('SELECT usage_resolve_people(')))
    expect(await resolved(person.n2)).toEqual({ 'PLD5/assigned': 10, 'PA/assigned': 20 })
    await expectCountedOnce()
  })

  it("the migration asks the rollup to rebuild the end day of each project ending at 00:00, for the people its shares name", async () => {
    const p = await addProjectEnding('PLD3', `${D[1]}T00:00:00Z`)
    const q = await addProjectEnding('PLD4', `${D[1]}T12:00:00Z`)
    await assign({ shares: [[p, 50], [q, 50]], people: [person.n2], from: D[0] })
    await t.client`DELETE FROM usage_rollup_rebuild`
    const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../drizzle/migrations/0265_project_last_day.sql'), 'utf8')
    await t.client.unsafe(file.slice(file.indexOf("SELECT request_rollup_rebuild('project-last-day:'")))
    const asked = await t.client<{ k: string; people: string[]; first_day: string; last_day: string }[]>`
      SELECT dedupe_key AS k, people::text[] AS people, first_day::text AS first_day, last_day::text AS last_day FROM usage_rollup_rebuild ORDER BY 1`
    expect(asked).toEqual([{ k: `project-last-day:${p}`, people: [person.n2], first_day: D[1], last_day: D[1] }])
  })
})

describe('the one-resolver-per-person lock', () => {
  const held = `SELECT COUNT(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`

  it('a statement that resolves thousands of people holds at most 256 locks', async () => {
    await t.client.begin(async (tx) => {
      await tx`SELECT usage_resolve_people(ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 5000)), 'test', 'test')`
      const [r] = (await tx.unsafe(held)) as unknown as Array<{ n: number }>
      expect(r!.n).toBeGreaterThan(200)
      expect(r!.n).toBeLessThanOrEqual(256)
    })
  })

  it('still lets one resolver at a time work on a person', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let firstHolds!: () => void
    const holding = new Promise<void>((resolve) => (firstHolds = resolve))
    let secondIs!: (pid: number) => void
    const secondPid = new Promise<number>((resolve) => (secondIs = resolve))
    const first = t.client.begin(async (tx) => {
      await tx`SELECT usage_resolve_person(${person.n1}::uuid, 'test', 'test')`
      firstHolds()
      await gate
    })
    let secondDone = false
    let second: Promise<unknown> = Promise.resolve()
    try {
      await Promise.race([holding, first])
      second = t.client
        .begin(async (tx) => {
          const [me] = await tx`SELECT pg_backend_pid() AS pid`
          secondIs(Number(me!.pid))
          await tx`SELECT usage_resolve_people(ARRAY[${person.n1}::uuid, ${person.n2}::uuid], 'test', 'test')`
        })
        .then(() => (secondDone = true))
      const pid = await Promise.race([secondPid, second.then(() => -1)])
      await expect
        .poll(
          async () =>
            (await t.client`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND pid = ${pid}`).length,
          { timeout: 10_000 },
        )
        .toBe(1)
      expect(secondDone).toBe(false)
    } finally {
      release()
      await Promise.allSettled([first, second])
    }
    await first
    await second
    expect(secondDone).toBe(true)
  })
})
