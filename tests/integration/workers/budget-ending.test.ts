// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runBudgetEnding } from '../../../server/workers/budget-ending'
import { sql } from 'drizzle-orm'
import { acknowledgeBudgetEnd, loadBudgetEndAlert } from '../../../server/projects/budget-end'
import { kindFiltersSql } from '../../../server/inbox/filters'
import handler from '../../../server/api/v1/me/inbox/index.get'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { loadGettingStartedFacts } from '../../../server/projects/getting-started-load'
import { resolveServerClock } from '../../../shared/reports/clock'

let t: TestDb
let managerId: string
let contributorId: string
let regionId: string
let ouId: string
let projectId: string
let openId: string
let seedAudit: string

const NOW = new Date('2026-12-17T10:00:00Z')
const clock = resolveServerClock(NOW)

const budget = (pid: string, from: string, until: string | null, kind = 'baseline') =>
  t.client.unsafe(
    `INSERT INTO allocation (scope_type, scope_id, tool, budget_usd, effective, allocation_kind, audit_event_id)
     VALUES ('project', '${pid}', NULL, 100, tstzrange('${from}T00:00:00Z'::timestamptz, ${until ? `'${until}T00:00:00Z'::timestamptz` : 'NULL'}), '${kind}', '${seedAudit}')`,
  )

const live = async (who: string) => {
  const rows = await t.client<{ n: string }[]>`
    SELECT COUNT(*)::text AS n FROM inbox_item
     WHERE category = 'budget-ending' AND recipient_teammate_id = ${who}::uuid AND ack_state IN ('unread', 'read', 'acknowledged')`
  return Number(rows[0]!.n)
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'be-r', displayName: 'BE R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'be.svc', code: 'be-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const mk = async (oid: string) => {
    const [x] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-${oid}`, email: `${oid}@x.test`, role: 'developer', regionId, orgUnitId: ouId, signedInAt: new Date() })
      .returning()
    return x!.id
  }
  managerId = await mk('be-mgr')
  contributorId = await mk('be-dev')
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'BE-ONE', codeHash: 'h-be-one', displayName: 'Harbour', type: 'billable', regionId, costOwningUnitId: ouId, endDate: new Date('2027-03-31T12:00:00Z') })
    .returning()
  projectId = p!.id
  const [q] = await t.db
    .insert(schema.project)
    .values({ code: 'BE-OPEN', codeHash: 'h-be-open', displayName: 'Open', type: 'billable', regionId, costOwningUnitId: ouId, endDate: new Date('2027-03-31T12:00:00Z') })
    .returning()
  openId = q!.id
  for (const pid of [projectId, openId]) {
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES ('${pid}','${managerId}','[2026-01-01,2099-01-01)'::tstzrange, 'manager')`)
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${pid}','${contributorId}','[2026-01-01,2099-01-01)'::tstzrange)`)
  }
  const [seed] = await t.client<{ id: string }[]>`INSERT INTO audit_event (event_type, actor_system, payload) VALUES ('seed', 'test', '{}'::jsonb) RETURNING id::text AS id`
  seedAudit = seed!.id
  await budget(projectId, '2026-01-01', '2027-01-01')
  await budget(openId, '2026-01-01', null)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const spend = (day: string, usd: number) =>
  t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
    SELECT ${day}::date, tm.id, tm.region_id, tm.org_unit_id, ${ouId}::uuid, ${projectId}::uuid, 'claude-code', 'otel', 'own-tag', ${usd}, 0, 1
      FROM teammate tm WHERE tm.id = ${managerId}::uuid`

describe('the alert the page reads', () => {
  it("renews the last budget's monthly rate to the project end at the stored bounds, with no recent line while nothing has settled", async () => {
    const a = await loadBudgetEndAlert(t.db, projectId, clock)
    expect(a?.renewal).toMatchObject({
      monthly_usd: '8.33',
      total_usd: '25.00',
      from: '2027-01-01T00:00:00.000000Z',
      until: '2027-03-31T12:00:00.000000Z',
      first_day: '2027-01-01',
      last_day: '2027-03-31',
      recent: null,
    })
    expect(a?.project_last_day).toBe('2027-03-31')
  })

  it("averages the project's own last settled months, whole months only, at most three", async () => {
    await spend('2026-08-10', 400)
    await spend('2026-09-10', 600)
    await spend('2026-10-10', 800)
    await spend('2026-11-10', 1000)
    await spend('2026-12-10', 5000)
    const a = await loadBudgetEndAlert(t.db, projectId, clock)
    expect(a?.renewal.recent).toEqual({ months: 3, average_usd: '800.00' })
    await t.client.unsafe(`DELETE FROM usage_rollup_daily WHERE project_id = '${projectId}' AND day < '2026-11-01'`)
    expect((await loadBudgetEndAlert(t.db, projectId, clock))?.renewal.recent).toEqual({ months: 1, average_usd: '1000.00' })
    await t.client.unsafe(`DELETE FROM usage_rollup_daily WHERE project_id = '${projectId}'`)
  })
})

describe('runBudgetEnding', () => {
  it('raises for the manager only, never for a contributor or an open-ended budget, then holds on a rerun', async () => {
    const first = await runBudgetEnding(t.db, { now: NOW })
    expect(first.raised).toBe(1)
    expect(await live(managerId)).toBe(1)
    expect(await live(contributorId)).toBe(0)
    const item = await t.client<{ rel: string }[]>`SELECT related_entity_id::text AS rel FROM inbox_item WHERE category = 'budget-ending'`
    expect(item.map((i) => i.rel)).toEqual([projectId])

    await runBudgetEnding(t.db, { now: NOW })
    const rows = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'budget-ending'`
    expect(Number(rows[0]!.n)).toBe(1)
  })

  it('does not raise before the 14 day window opens', async () => {
    const res = await runBudgetEnding(t.db, { now: new Date('2026-12-16T10:00:00Z') })
    expect(res.cleared).toBe(1)
    expect(await live(managerId)).toBe(0)
  })

  it('clears when a later baseline budget is added', async () => {
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(1)
    await budget(projectId, '2027-01-01', '2027-04-01')
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(0)
    await t.client.unsafe(`DELETE FROM allocation WHERE scope_id = '${projectId}' AND effective @> '2027-01-15T00:00:00Z'::timestamptz`)
  })

  it('a top-up that runs past the baseline is coverage: it clears the alert and moves the last budget day', async () => {
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(1)
    await budget(projectId, '2026-12-01', '2027-04-01', 'top-up')
    const res = await runBudgetEnding(t.db, { now: NOW })
    expect(res.raised).toBe(0)
    expect(await live(managerId)).toBe(0)
    await t.client.unsafe(`DELETE FROM allocation WHERE scope_id = '${projectId}' AND allocation_kind = 'top-up'`)
    await budget(projectId, '2026-12-01', '2027-01-20', 'top-up')
    await runBudgetEnding(t.db, { now: new Date('2027-01-10T10:00:00Z') })
    expect(await live(managerId)).toBe(1)
    const item = await t.client<{ last: string }[]>`SELECT body->>'lastBudgetDay' AS last FROM inbox_item WHERE category = 'budget-ending' AND ack_state IN ('unread', 'read', 'acknowledged')`
    expect(item.map((i) => i.last)).toEqual(['2027-01-19'])
    await t.client.unsafe(`DELETE FROM allocation WHERE scope_id = '${projectId}' AND allocation_kind = 'top-up'`)
  })

  it('a top-up on its own, with no baseline, is not a budget end', async () => {
    const [r] = await t.client<{ id: string }[]>`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES ('BE-TOP', 'h-be-top', 'Top', 'billable', ${regionId}::uuid, ${ouId}::uuid, '2027-03-31T12:00:00Z') RETURNING id::text AS id`
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES ('${r!.id}','${managerId}','[2026-01-01,2099-01-01)'::tstzrange, 'manager')`)
    await budget(r!.id, '2026-12-01', '2026-12-31', 'top-up')
    const res = await runBudgetEnding(t.db, { now: NOW })
    expect(res.projectsScanned).toBe(1)
    const rows = await t.client<{ rel: string }[]>`SELECT related_entity_id::text AS rel FROM inbox_item WHERE category = 'budget-ending'`
    expect(rows.map((x) => x.rel)).not.toContain(r!.id)
  })

  it('clears when the end date moves up to the last budget day', async () => {
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(1)
    await t.client.unsafe(`UPDATE project SET end_date = '2026-12-31T00:00:00Z' WHERE id = '${projectId}'`)
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(0)
    await t.client.unsafe(`UPDATE project SET end_date = '2027-03-31T12:00:00Z' WHERE id = '${projectId}'`)
  })

  it('a project with no end date is never warned about', async () => {
    await t.client.unsafe(`UPDATE project SET end_date = NULL WHERE id = '${projectId}'`)
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(0)
    await t.client.unsafe(`UPDATE project SET end_date = '2027-03-31T12:00:00Z' WHERE id = '${projectId}'`)
  })

  it('stays cleared across reruns once the manager says it is meant to end, and is audited', async () => {
    await runBudgetEnding(t.db, { now: NOW })
    await t.db.transaction(async (tx) => {
      await acknowledgeBudgetEnd(tx as never, { projectId, budgetEndDay: '2026-12-31', actorTeammateId: managerId, clock, ipAddress: null, userAgent: null })
    })
    expect(await live(managerId)).toBe(0)
    await runBudgetEnding(t.db, { now: NOW })
    await runBudgetEnding(t.db, { now: NOW })
    expect(await live(managerId)).toBe(0)
    const audit = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM audit_event WHERE event_type = 'project-budget-end-acknowledged' AND subject_id = ${projectId}::uuid`
    expect(Number(audit[0]!.n)).toBe(1)
  })

  it('a new budget that ends later can raise it again', async () => {
    await budget(projectId, '2027-01-01', '2027-01-31')
    await runBudgetEnding(t.db, { now: new Date('2027-01-20T10:00:00Z') })
    expect(await live(managerId)).toBe(1)
  })
})

// why(invariant): by now this project's last budget day is 12 days after this instant and BE-TWO's 1 day after, so both projects are inside the warning window
const INSIDE_BOTH_WINDOWS = new Date('2027-01-18T10:00:00Z')

describe('who still reads the alert', () => {
  const visibleTo = async (who: string) => {
    const rows = await t.db.execute<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM inbox_item i
       WHERE i.recipient_teammate_id = ${who}::uuid ${kindFiltersSql({})} AND i.category = 'budget-ending'
         AND i.ack_state IN ('unread', 'read', 'acknowledged')`)
    return Number([...rows][0]!.n)
  }

  it('a manager who is demoted stops reading it at once, before any worker run, and sees it again when restored', async () => {
    await runBudgetEnding(t.db, { now: INSIDE_BOTH_WINDOWS })
    expect(await visibleTo(managerId)).toBe(1)
    await t.client.unsafe(`UPDATE project_assignment SET role = 'member' WHERE project_id = '${projectId}' AND teammate_id = '${managerId}'`)
    expect(await visibleTo(managerId)).toBe(0)
    await t.client.unsafe(`UPDATE project_assignment SET role = 'manager' WHERE project_id = '${projectId}' AND teammate_id = '${managerId}'`)
    expect(await visibleTo(managerId)).toBe(1)
  })
})

describe('an item that lists several projects', () => {
  it('stays for a manager of any one of them, and goes only when the reader manages none', async () => {
    const [two] = await t.client<{ id: string }[]>`INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date) VALUES ('BE-TWO', 'h-be-two', 'Two', 'billable', ${regionId}::uuid, ${ouId}::uuid, '2027-03-31T12:00:00Z') RETURNING id::text AS id`
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES ('${two!.id}','${managerId}','[2026-01-01,2099-01-01)'::tstzrange, 'manager')`)
    await budget(two!.id, '2026-01-01', '2027-01-20')
    const [pool] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM allocation WHERE scope_id = ${two!.id}::uuid AND teammate_id IS NULL`
    await t.client.unsafe(`INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id) VALUES ('project', '${two!.id}', '${managerId}', 40, '[2026-06-01,2027-01-20)'::tstzrange, 'baseline', '${seedAudit}')`)
    await runBudgetEnding(t.db, { now: INSIDE_BOTH_WINDOWS })
    const item = await t.client<{ rel: string | null; n: number }[]>`SELECT related_entity_id::text AS rel, jsonb_array_length(body->'lines') AS n FROM inbox_item WHERE category = 'budget-ending' AND recipient_teammate_id = ${managerId}::uuid AND ack_state IN ('unread', 'read', 'acknowledged')`
    expect(item).toEqual([{ rel: null, n: 2 }])
    const visible = async () => {
      const rows = await t.db.execute<{ n: string }>(sql`
        SELECT count(*)::text AS n FROM inbox_item i
         WHERE i.recipient_teammate_id = ${managerId}::uuid ${kindFiltersSql({})} AND i.category = 'budget-ending'
           AND i.ack_state IN ('unread', 'read', 'acknowledged')`)
      return Number([...rows][0]!.n)
    }
    expect(await visible()).toBe(1)
    await t.client.unsafe(`UPDATE project_assignment SET role = 'member' WHERE project_id = '${projectId}' AND teammate_id = '${managerId}'`)
    expect(await visible()).toBe(1)
    process.env.DATABASE_URL = t.url
    const e = {
      method: 'GET', path: '/api/v1/me/inbox', context: { params: {} },
      node: {
        req: { method: 'GET', url: '/api/v1/me/inbox', socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450', origin: 'http://localhost:3450' } } },
        res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
      },
    }
    injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], { teammateId: managerId, email: 'be-mgr@x.test', displayName: 'X', role: 'member', regionId, orgPath: 'be.svc', issuedAt: new Date().toISOString() } as unknown as Session)
    const listed = (await handler(e as unknown as Parameters<typeof handler>[0])) as unknown as { items: { category: string; subject: string; body: unknown; related_entity_id: string | null; target_project_code: string | null; target_allocation_id: string | null }[] }
    const narrowed = listed.items.find((i) => i.category === 'budget-ending')!
    const lines = (narrowed.body as { lines: { facts: { projectId: string } }[] }).lines
    expect(lines.map((l) => l.facts.projectId)).toEqual([two!.id])
    expect(narrowed.subject).toBe("Two's budget ends on 19 Jan 2027 and nothing follows it.")
    expect(narrowed.related_entity_id).toBe(two!.id)
    expect(narrowed.target_project_code).toBe('BE-TWO')
    expect(narrowed.target_allocation_id).toBe(pool!.id)
    expect((narrowed.body as { lastBudgetDay: string }).lastBudgetDay).toBe('2027-01-19')
    expect(JSON.stringify(narrowed)).not.toContain(projectId)
    await t.client.unsafe(`UPDATE project_assignment SET role = 'member' WHERE project_id = '${two!.id}' AND teammate_id = '${managerId}'`)
    expect(await visible()).toBe(0)
    await t.client.unsafe(`UPDATE project_assignment SET role = 'manager' WHERE teammate_id = '${managerId}' AND project_id IN ('${projectId}', '${two!.id}')`)
  })
})

describe('getting started: a tagged repo', () => {
  it('is seen once a session claims the project from its .tokenscope file, and not from other bases', async () => {
    const instanceId = '9a1e0000-0000-4000-8000-0000000000e1'
    await t.client.unsafe(`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, ts_start, last_bearer_at, attestation_state, region_id, org_unit_id, cost_owning_unit_id)
      VALUES ('${instanceId}','oid-be-mgr','be-mgr@x.test','${managerId}','h-be-one','BE-ONE',
         'claude-code', NOW() - INTERVAL '30 days', NOW(), 'attested','${regionId}','${ouId}','${ouId}')`)
    const record = (basis: string) =>
      t.db.insert(schema.attributionRecord).values({
        instanceId, teammateId: managerId, projectId, regionId, orgUnitId: ouId, costOwningUnitId: ouId,
        tool: 'claude-code', model: 'claude-sonnet-4-7', tokenType: basis, tokens: 10n, costUsd: '0.01',
        fidelityTier: 'tier-2', costBasis: 'telemetry-only', tsEvent: new Date('2026-12-05T10:00:00Z'), projectBasis: basis,
      })
    await record('person-tag')
    await record('session-fallback')
    expect((await loadGettingStartedFacts(t.db, projectId, clock))?.repoTagged).toBe(false)
    await record('repo-claim')
    expect((await loadGettingStartedFacts(t.db, projectId, clock))?.repoTagged).toBe(true)
  })
})

describe('getting started: first tagged usage', () => {
  it('counts what a person tagged, never usage an assignment later placed on the project', async () => {
    await t.client.unsafe(`DELETE FROM usage_rollup_daily WHERE project_id = '${projectId}'`)
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-12-02'::date, tm.id, tm.region_id, tm.org_unit_id, ${ouId}::uuid, ${projectId}::uuid, 'claude-code', 'otel', 'assigned', 90, 0, 1
        FROM teammate tm WHERE tm.id = ${managerId}::uuid`
    const none = await loadGettingStartedFacts(t.db, projectId, clock)
    expect(none?.firstUsage).toBeNull()
    await spend('2026-12-05', 12.5)
    const tagged = await loadGettingStartedFacts(t.db, projectId, clock)
    expect(tagged?.firstUsage).toEqual({ day: '2026-12-05', usd: '12.50' })
    await t.client.unsafe(`DELETE FROM usage_rollup_daily WHERE project_id = '${projectId}'`)
  })
})
