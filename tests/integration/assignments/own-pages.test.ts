// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import usageGet from '../../../server/api/v1/me/usage.get'
import homeGet from '../../../server/api/v1/me/home.get'
import { getMyUsage } from '../../../server/utils/me-queries'

let t: TestDb
let region = ''
let unitId = ''
const who: Record<string, string> = {}
const proj: Record<string, string> = {}
const savedOffer = process.env.NUXT_PREVIEW_FEATURES
const NOW_MS = Date.now()
const MONTH_START_MS = Date.UTC(new Date(NOW_MS).getUTCFullYear(), new Date(NOW_MS).getUTCMonth(), 1)
const AT = new Date(Math.max(NOW_MS - 5000, MONTH_START_MS))

const session = (key: string): Session =>
  ({
    teammateId: who[key],
    email: `${key}@op.test`,
    displayName: key,
    role: 'developer',
    regionId: region,
    orgPath: 'op.eng',
    issuedAt: new Date().toISOString(),
  }) as Session

interface Row {
  code: string
  mine_usd: string
  is_member: boolean
  project_total_usd?: string
  allocation_usd?: string | null
  assigned?: true
}
interface Quota {
  total_usd: string
  base_allowance_usd: string
  allocation_usd: string
  counted?: { usd: string; assigned_usd: string; run_rate: { projected_month_end_usd: string } }
}
interface UsageAnswer {
  headline: { mtd_usd: string; quota: Quota }
  hero_tiles: {
    tiles: { key: string; value_usd?: string; no_budget_usd?: string; assigned_usd?: string }[]
  }
  where_it_went: { rows: Row[] }
}
interface Bucket {
  project_code: string
  cost_usd: string
  allocation_total_usd: string
  assigned_only?: true
}
interface HomeAnswer {
  total_cost_usd: string
  assigned_cost_usd?: string
  total_allocation_usd: string
  total_quota_usd: string
  base_allowance_usd: string
  buckets: Bucket[]
  headline: { mtd_usd: string; quota: Quota }
}

const usage = async (key: string) =>
  (await usageGet(routeEvent({ method: 'GET', session: session(key) }))) as UsageAnswer
const home = async (key: string) =>
  (await homeGet(routeEvent({ method: 'GET', session: session(key) }))) as HomeAnswer
const rowOf = (a: UsageAnswer, code: string) => a.where_it_went.rows.find((r) => r.code === code)
const bucketOf = (a: HomeAnswer, code: string) => a.buckets.find((b) => b.project_code === code)

async function ledgerRow(key: string, usd: string, project: string | null, tool = 'claude-code'): Promise<void> {
  const inst = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${inst}','oid-${inst}','${key}@op.test','${who[key]}','claude-code','tok-${inst}', now(), '${region}','${unitId}','unassigned')`)
  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId: inst,
    claudeSessionId: randomUUID(),
    teammateId: who[key]!,
    projectId: project,
    projectBasis: project === null ? null : 'repo-claim',
    regionId: region,
    orgUnitId: unitId,
    costOwningUnitId: null,
    tool,
    model: 'claude-sonnet-4-6',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: usd,
    rateCardId: rc!.id,
    rateCardVersion: rc!.version,
    fidelityTier: 'tier-2',
    costBasis: 'telemetry-only',
    tsEvent: AT,
  })
}

async function budget(project: string, usd: string): Promise<void> {
  const [evt] = await t.db
    .insert(schema.auditEvent)
    .values({
      eventType: 'allocation-created',
      subjectKind: 'project',
      subjectId: project,
      payload: { initial: true },
    })
    .returning({ id: schema.auditEvent.id })
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: project,
    allocationKind: 'baseline',
    budgetUsd: usd,
    effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    auditEventId: evt!.id,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'own-pages-test-padded-to-thirty-two-chars!'
  process.env.NUXT_HMAC_SESSION_KEY = 'own-pages-test-hmac-key-padded-well-beyond-32-chars'
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`

  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('op', 'Own pages') RETURNING id::text AS id`
  region = r!.id
  const [root] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, NULL, 'op'::ltree, 'op', 'Region', 'region', false) RETURNING id::text AS id`
  const [u] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, ${root!.id}::uuid, 'op.eng'::ltree, 'op-eng', 'Engineering', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const [key, role] of [
    ['dev', 'developer'],
    ['other', 'developer'],
    ['mixed', 'developer'],
    ['admin', 'platform-admin'],
  ] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES (${'oid-op-' + key}, ${key + '@op.test'}, ${key}, ${role}, ${region}::uuid, ${unitId}::uuid, true, now())
      RETURNING id::text AS id`
    who[key] = p!.id
  }
  for (const [code, usd] of [
    ['P', '5000.00'],
    ['M', '1000.00'],
    ['F', '2000.00'],
    ['L', '300.00'],
    ['C', '800.00'],
    ['K', '800.00'],
    ['N', '800.00'],
  ] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, ${'h-op-' + code}, ${'Project ' + code}, 'internal', ${region}::uuid, ${unitId}::uuid)
      RETURNING id::text AS id`
    proj[code] = p!.id
    await budget(p!.id, usd)
  }
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES
    (${proj.M}::uuid, ${who.dev}::uuid, tstzrange(now() - interval '60 days', NULL), 'member'),
    (${proj.F}::uuid, ${who.dev}::uuid, tstzrange(now() - interval '60 days', now() - interval '30 days'), 'member'),
    (${proj.P}::uuid, ${who.other}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`

  await ledgerRow('dev', '40.00', null)
  await ledgerRow('dev', '25.00', proj.M!)
  await ledgerRow('dev', '10.00', proj.F!)
  await ledgerRow('dev', '5.00', proj.L!)
  await ledgerRow('other', '700.00', proj.P!)
  await ledgerRow('mixed', '30.00', proj.K!)
  await ledgerRow('mixed', '20.00', proj.N!)
  await ledgerRow('mixed', '70.00', proj.C!, 'copilot-cli')
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${who.admin}::uuid, (now() AT TIME ZONE 'UTC')::date - 5, NULL)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.K}::uuid, 50), (${a!.id}::uuid, ${proj.C}::uuid, 50)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${who.mixed}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })

  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${who.admin}::uuid, (now() AT TIME ZONE 'UTC')::date - 5, NULL)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj.P}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${who.dev}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('the fixture is what the header says', () => {
  it("the assignment places dev's untagged usage on P, and P's own total is 740.00", async () => {
    const rows = await t.client<{ who: string; usd: number }[]>`
      SELECT CASE WHEN u.teammate_id = ${who.dev}::uuid THEN 'dev' ELSE 'other' END AS who, SUM(u.cost_usd)::float8 AS usd
        FROM v_resolved_usage u WHERE u.project_id = ${proj.P}::uuid GROUP BY 1`
    expect(Object.fromEntries(rows.map((r) => [r.who, Number(r.usd)]))).toEqual({
      dev: 40,
      other: 700,
    })
  })

  it('a MEMBER of P is served its total and its budget, so the figures below are there to withhold', async () => {
    const p = rowOf(await usage('other'), 'P')!
    expect(p).toMatchObject({
      mine_usd: '700.00',
      is_member: true,
      project_total_usd: '740.00',
      allocation_usd: '5000.00',
    })
    expect('assigned' in p).toBe(false)
    expect(bucketOf(await home('other'), 'P')).toMatchObject({
      cost_usd: '700.00',
      allocation_total_usd: '5000.00',
    })
  })
})

describe('My usage: "Where it went"', () => {
  it('the assigned project: their own amount, marked, with no project total and no budget key', async () => {
    const p = rowOf(await usage('dev'), 'P')!
    expect(p).toMatchObject({ mine_usd: '40.00', is_member: false, assigned: true })
    expect('project_total_usd' in p).toBe(false)
    expect('allocation_usd' in p).toBe(false)
  })

  it('the response carries neither figure anywhere', async () => {
    const text = JSON.stringify(await usage('dev'))
    expect(text).not.toContain('740.00')
    expect(text).not.toContain('5000.00')
  })

  it('a member, a former member and a project no assignment names stay as they were', async () => {
    const a = await usage('dev')
    expect(rowOf(a, 'M')).toMatchObject({
      mine_usd: '25.00',
      is_member: true,
      project_total_usd: '25.00',
      allocation_usd: '1000.00',
    })
    expect(rowOf(a, 'F')).toMatchObject({
      mine_usd: '10.00',
      is_member: false,
      project_total_usd: '10.00',
      allocation_usd: '2000.00',
    })
    expect(rowOf(a, 'L')).toMatchObject({
      mine_usd: '5.00',
      is_member: false,
      project_total_usd: '5.00',
      allocation_usd: '300.00',
    })
    for (const code of ['M', 'F', 'L']) expect('assigned' in rowOf(a, code)!, code).toBe(false)
  })

  it("their own total still includes the assigned amount; the quota line leaves it and P's budget out", async () => {
    const { headline, hero_tiles: hero } = await usage('dev')
    expect(headline.mtd_usd).toBe('80.00')
    const q = headline.quota
    expect(q.allocation_usd).toBe('1000.00')
    expect(Number(q.total_usd) - Number(q.base_allowance_usd)).toBeCloseTo(1000, 2)
    expect(q.counted).toMatchObject({ usd: '40.00', assigned_usd: '40.00' })
    const budgeted = hero.tiles.find((x) => x.key === 'budgeted')!
    expect(budgeted).toMatchObject({
      value_usd: '40.00',
      assigned_usd: '40.00',
      no_budget_usd: '0.00',
    })
  })
})

describe('Home', () => {
  it('the assigned bucket: their own amount, marked, and no budget', async () => {
    const a = await home('dev')
    const p = bucketOf(a, 'P')!
    expect(p).toMatchObject({
      cost_usd: '40.00',
      allocation_total_usd: '0.00',
      assigned_only: true,
    })
    expect('allocation_mode' in p).toBe(false)
    expect('allocation_mode' in bucketOf(a, 'M')!).toBe(true)
    expect(JSON.stringify(a)).not.toContain('5000.00')
    expect(JSON.stringify(a)).not.toContain('740.00')
  })

  it('the other buckets keep their budgets and are not marked', async () => {
    const a = await home('dev')
    expect(bucketOf(a, 'M')).toMatchObject({ cost_usd: '25.00', allocation_total_usd: '1000.00' })
    expect(bucketOf(a, 'F')).toMatchObject({ cost_usd: '10.00', allocation_total_usd: '0.00', budget_share: 'unset' })
    expect(bucketOf(a, 'L')).toMatchObject({ cost_usd: '5.00', allocation_total_usd: '0.00', budget_share: 'unset' })
    for (const code of ['M', 'F', 'L'])
      expect('assigned_only' in bucketOf(a, code)!, code).toBe(false)
  })

  it("the month keeps the amount; the quota counts neither it nor P's budget", async () => {
    const a = await home('dev')
    expect(a.total_cost_usd).toBe('80.00')
    expect(a.assigned_cost_usd).toBe('40.00')
    const summary = await getMyUsage(t.db as never, session('dev').teammateId)
    expect(summary.total_allocation_usd).toBe('1000.00')
    expect(Number(summary.total_quota_usd) - Number(summary.base_allowance_usd)).toBeCloseTo(1000, 2)
    expect(a.headline.mtd_usd).toBe('80.00')
    expect(a.headline.quota.counted).toMatchObject({ usd: '40.00', assigned_usd: '40.00' })
  })

  it('the quota is one figure for every tool: assigned usage of each tool is left out of it, on both pages', async () => {
    for (const a of [await usage('mixed'), await home('mixed')]) {
      expect(a.headline.mtd_usd).toBe('120.00')
      expect(a.headline.quota.counted).toMatchObject({ usd: '20.00', assigned_usd: '100.00' })
    }
  })

  it('a person with nothing assigned gets no such keys', async () => {
    const a = await home('other')
    expect('assigned_cost_usd' in a).toBe(false)
    expect('counted' in a.headline.quota).toBe(false)
  })
})
