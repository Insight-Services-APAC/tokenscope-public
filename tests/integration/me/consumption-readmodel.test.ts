// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import {
  fetchProjectAllocation,
  fetchProjectVelocity,
  fetchWindowTotals,
  requireProjectMembership,
} from '../../../server/usage/consumption'
import { exhaustionDate } from '../../../server/usage/projections'
import { fetchUntaggedPressure } from '../../../server/usage/project-detail'
import {
  completeOneProjectSpend,
  completeProjectSpendByMember,
} from '../../../server/usage/complete-spend'
import { monthToDateWindow } from '../../../server/utils/period'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'
import { fetchCatalog, fetchRateLines } from '../../../server/usage/insights'
import { activityKey, activityLabel } from '../../../server/usage/activity-key'
import { projectSpendByActivity } from '../helpers/project-spend'

let t: TestDb
let devId: string
let mateId: string
let outsiderId: string
let regionId: string
let orgUnitId: string
let projectId: string
const INSTANCE = randomUUID()

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'apac-cn', displayName: 'APAC' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'apac.cons', code: 'cons', displayName: 'Cons', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const mk = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  devId = await mk('oid-cn-dev', 'cn.dev@example.com')
  mateId = await mk('oid-cn-mate', 'cn.mate@example.com')
  outsiderId = await mk('oid-cn-out', 'cn.out@example.com')

  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: 'CN-P1',
      codeHash: 'h-cn-p1',
      displayName: 'Consumption P1',
      type: 'billable',
      regionId,
      costOwningUnitId: orgUnitId,
      wbsCode: '1.2.3',
    })
    .returning()
  projectId = proj!.id
  for (const tm of [devId, mateId]) {
    await t.db.insert(schema.projectAssignment).values({
      projectId,
      teammateId: tm,
      effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    })
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-cn-dev',
    teammateId: devId,
    projectCodeHash: 'h-cn-p1',
    rawProjectCode: 'CN-P1',
    tool: 'claude-code',
    sessionTokenHash: 'tok-cn-' + INSTANCE,
    tsStart: new Date(),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })
  const [evt] = await t.db
    .insert(schema.auditEvent)
    .values({
      eventType: 'allocation-created',
      subjectKind: 'project',
      subjectId: projectId,
      payload: { initial: true },
    })
    .returning({ id: schema.auditEvent.id })
  await t.db.insert(schema.allocation).values({
    scopeType: 'project',
    scopeId: projectId,
    budgetUsd: '300.00',
    effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    allocationKind: 'baseline',
    auditEventId: evt!.id,
  })

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  const d = new Date()
  const monthStartMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
  const anchorMs = Math.max(monthStartMs, Date.now() - 60_000)
  const insert = (over: Record<string, unknown>) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: 'conv-cn-' + String(over.run),
      teammateId: devId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'claude-code',
      model: 'claude-fable-5',
      tokenType: 'input',
      tokens: 1_000n,
      costUsd: '1.000000',
      rateCardId: rc!.id,
      rateCardVersion: rc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(Math.max(monthStartMs, anchorMs - 60_000)),
      sourceRunId: String(over.run),
      querySource: 'repl_main_thread',
      ...over,
    } as never)

  await insert({ run: 'a1', tokens: 100_000n, costUsd: '0.300000', activity: 'feature-dev' })
  await insert({ run: 'a2', tokenType: 'output', tokens: 10_000n, costUsd: '0.150000', activity: 'feature-dev' })
  await insert({ run: 'a3', tokens: 50_000n, costUsd: '0.150000', tsEvent: new Date(anchorMs), activity: 'research' })
  await insert({ run: 'a4', teammateId: mateId, tokens: 200_000n, costUsd: '0.600000' })
  await insert({ run: 'a5', projectId: null, costOwningUnitId: null, tokens: 30_000n, costUsd: '0.090000' })
  await insert({ run: 'a6', querySource: 'compact', model: 'claude-haiku-4-5', tokens: 5_000n, costUsd: '0.005000', fidelityTier: 'tier-2', costBasis: 'telemetry-only' })

  await runAggregateRollup(t.db)
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const mtd = () => monthToDateWindow()

describe('consumption read-model (aggregate-backed)', () => {
  it('window totals: pivots, cache lanes, aux split, advisory share', async () => {
    const totals = await fetchWindowTotals(t.db, 'teammate', devId, 30)
    expect(totals.by_model.length).toBeGreaterThanOrEqual(2)
    expect(totals.by_model[0]!.model).toBe('claude-fable-5')
    expect(totals.aux.aux_tokens).toBe(5_000)
    expect(totals.aux.main_tokens).toBe(190_000)
    expect(totals.aux.unknown_tokens).toBe(0)
    expect(totals.aux.aux_share).toBeCloseTo(5_000 / 195_000, 4)
    expect(totals.advisory_cost_usd).toBeCloseTo(0.005, 6)
    const pivotTotal = totals.by_token_type.reduce((a, x) => a + x.tokens, 0)
    expect(pivotTotal).toBe(totals.tokens)
  })

  it('says when a rate-card tool has tokens and no dollars, and never for a tool that is simply free', async () => {
    const someone = '9a1e0000-0000-4000-8000-000000000041'
    const cell = (tool: string, cost: string) => t.client`
      INSERT INTO attribution_aggregate
        (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type,
         total_tokens, total_cost_usd, advisory_cost_usd, record_count, refresh_at)
      VALUES ('teammate', ${someone}::uuid, date_trunc('day', now()), date_trunc('day', now()) + interval '1 day', 'day',
              ${tool}, 'm-' || ${tool}, 'input', 1000, ${cost}::numeric, 0, 1, now())`
    await cell('claude-code', '0')
    expect((await fetchWindowTotals(t.db, 'teammate', someone, 30)).unpriced).toBe(false)
    await cell('codex', '0')
    expect((await fetchWindowTotals(t.db, 'teammate', someone, 30)).unpriced).toBe(true)
    await t.client`DELETE FROM attribution_aggregate WHERE scope_id = ${someone}::uuid`
  })

  it('project MTD spend + allocation + exhaustion wire together', async () => {
    const window = mtd()
    const mtdUsd = (await completeOneProjectSpend(t.db, projectId, window)).costUsd
    const [ledger] = await t.client<{ cost: string }[]>`
      SELECT SUM(cost_usd)::text AS cost FROM attribution_record
      WHERE project_id = ${projectId}::uuid
        AND ts_event >= ${window.startIso}::timestamptz
        AND ts_event <  ${window.endIso}::timestamptz
    `
    expect(mtdUsd).toBeCloseTo(Number(ledger!.cost), 6)
    const allocation = await fetchProjectAllocation(t.db, projectId, window)
    expect(allocation).toBe(300)
    const asOf = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 5))
    expect(exhaustionDate(mtdUsd, allocation, asOf)).toBeNull()
    expect(exhaustionDate(150, allocation, asOf)).not.toBeNull()
  })

  it('after a post-rollup ledger write the project figure is LIVE and the aggregate is stale', async () => {
    const before = (await completeOneProjectSpend(t.db, projectId, mtd())).costUsd
    const [aggBefore] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(total_cost_usd), 0)::text AS total FROM attribution_aggregate
      WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid AND period_kind = 'day'
        AND period_start >= date_trunc('month', now() AT TIME ZONE 'UTC')`

    const [rc] = await t.db
      .select({ id: schema.rateCard.id, version: schema.rateCard.version })
      .from(schema.rateCard)
      .limit(1)
    const d = new Date()
    await t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: 'conv-cn-post-rollup',
      teammateId: devId,
      projectId,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'claude-code',
      model: 'claude-fable-5',
      tokenType: 'input',
      tokens: 40_000n,
      costUsd: '0.250000',
      rateCardId: rc!.id,
      rateCardVersion: rc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(Math.max(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), Date.now() - 60_000)),
      sourceRunId: 'post-rollup',
      querySource: 'main',
    } as never)

    const after = (await completeOneProjectSpend(t.db, projectId, mtd())).costUsd
    expect(after).toBeCloseTo(before + 0.25, 6)

    const [aggAfter] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(total_cost_usd), 0)::text AS total FROM attribution_aggregate
      WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid AND period_kind = 'day'
        AND period_start >= date_trunc('month', now() AT TIME ZONE 'UTC')`
    expect(Number(aggAfter!.total)).toBeCloseTo(Number(aggBefore!.total), 6)
    expect(after).toBeGreaterThan(Number(aggAfter!.total))

    const members = await completeProjectSpendByMember(t.db, projectId, mtd())
    expect(members.reduce((a, m) => a + m.costUsd, 0)).toBeCloseTo(after, 6)

    await t.client`DELETE FROM attribution_record WHERE source_run_id = 'post-rollup'`
  })

  it('velocity: last seven settled days vs trailing mean (no flag without five weeks of history)', async () => {
    const { settledThrough } = resolveServerClock(new Date())
    const [vrc] = await t.db
      .select({ id: schema.rateCard.id, version: schema.rateCard.version })
      .from(schema.rateCard)
      .limit(1)
    const [vTm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: 'oid-cn-vel', email: 'cn.vel@example.com', regionId, orgUnitId })
      .returning()
    const [vProj] = await t.db
      .insert(schema.project)
      .values({ code: 'CN-VEL', codeHash: 'h-cn-vel', displayName: 'Velocity P', type: 'billable', regionId, costOwningUnitId: orgUnitId, wbsCode: '9.9.9' })
      .returning()
    await t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: 'conv-cn-vel',
      teammateId: vTm!.id,
      projectId: vProj!.id,
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
      tool: 'claude-code',
      model: 'claude-fable-5',
      tokenType: 'input',
      tokens: 100_000n,
      costUsd: '0.300000',
      rateCardId: vrc!.id,
      rateCardVersion: vrc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(Date.parse(`${settledThrough}T12:00:00.000Z`)),
      sourceRunId: 'vel1',
      querySource: 'main',
    } as never)
    await runAggregateRollup(t.db)

    const v = await fetchProjectVelocity(t.db, vProj!.id, 0.25, settledThrough)
    expect(Number(v.current_week_usd)).toBeGreaterThan(0)
    expect(v.delta_pct).toBeNull()
    expect(v.is_flagged).toBe(false)
  })

  it('velocity: a project older than the baseline compares even when its first spend falls inside the baseline', async () => {
    const { settledThrough } = resolveServerClock(new Date())
    const [vrc] = await t.db
      .select({ id: schema.rateCard.id, version: schema.rateCard.version })
      .from(schema.rateCard)
      .limit(1)
    const [vTm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: 'oid-cn-vel-old', email: 'cn.vel.old@example.com', regionId, orgUnitId })
      .returning()
    const [vProj] = await t.db
      .insert(schema.project)
      .values({
        code: 'CN-VEL-OLD', codeHash: 'h-cn-vel-old', displayName: 'Velocity Old', type: 'billable', regionId, costOwningUnitId: orgUnitId,
        wbsCode: '9.9.8', createdAt: new Date(Date.parse(`${shiftUtcDay(settledThrough, -60)}T00:00:00.000Z`)),
      })
      .returning()
    const row = (day: string, run: string) => ({
      instanceId: INSTANCE, claudeSessionId: `conv-${run}`, teammateId: vTm!.id, projectId: vProj!.id, regionId, orgUnitId,
      costOwningUnitId: orgUnitId, tool: 'claude-code', model: 'claude-fable-5', tokenType: 'input', tokens: 100_000n,
      costUsd: '1.000000', rateCardId: vrc!.id, rateCardVersion: vrc!.version, fidelityTier: 'tier-1', costBasis: 'estimated',
      tsEvent: new Date(Date.parse(`${day}T12:00:00.000Z`)), sourceRunId: run, querySource: 'main',
    })
    await t.db.insert(schema.attributionRecord).values([
      row(shiftUtcDay(settledThrough, -20), 'vel-old-1'),
      row(settledThrough, 'vel-old-2'),
    ] as never)
    await runAggregateRollup(t.db)

    const v = await fetchProjectVelocity(t.db, vProj!.id, 0.25, settledThrough)
    expect(v.delta_pct).not.toBeNull()
  })

  it('membership gate: member resolves, outsider gets null (the 404 backing)', async () => {
    const member = await requireProjectMembership(t.db, devId, 'CN-P1')
    expect(member?.id).toBe(projectId)
    expect(member?.wbs_code).toBe('1.2.3')
    expect(member?.ended).toBe(false)
    expect(await requireProjectMembership(t.db, outsiderId, 'CN-P1')).toBeNull()
    expect(await requireProjectMembership(t.db, devId, 'NO-SUCH')).toBeNull()
  })

  it('member contribution: per-member MTD with cost-per-active-day, cost desc', async () => {
    const members = await completeProjectSpendByMember(t.db, projectId, mtd())
    expect(members.length).toBe(2)
    expect(members[0]!.email).toBe('cn.dev@example.com')
    expect(members[0]!.costUsd).toBeCloseTo(0.605, 6)
    expect(members[1]!.costUsd).toBeCloseTo(0.6, 6)
    expect(members[0]!.tokens).toBe(165_000)
    expect(members[0]!.activeDays).toBeGreaterThanOrEqual(1)
  })

  it('activity mix: tagged slices + NULL lane, cost desc', async () => {
    const mix = await projectSpendByActivity(t.db, projectId, mtd())
    const labels = mix.map((m) => m.activity)
    expect(labels).toContain('Feature-dev')
    expect(labels).toContain('research')
    expect(labels).toContain(null)
  })

  it('activity mix: one activity in several capitals is one line, named as the vocabulary spells it', async () => {
    await t.client`
      INSERT INTO attribution_record (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
                                      tool, model, token_type, tokens, cost_usd, rate_card_id, rate_card_version, fidelity_tier, cost_basis,
                                      ts_event, source_run_id, query_source, activity)
      SELECT a.instance_id, a.claude_session_id, a.teammate_id, a.project_id, a.region_id, a.org_unit_id, a.cost_owning_unit_id,
             a.tool, a.model, a.token_type, a.tokens, a.cost_usd, a.rate_card_id, a.rate_card_version, a.fidelity_tier, a.cost_basis,
             a.ts_event, 'case-' || v.n, a.query_source, v.label
        FROM attribution_record a, (VALUES ('Review', '1'), ('review', '2'), ('REVIEW ', '3')) v(label, n)
       WHERE a.source_run_id = 'a3'`
    try {
      const mix = await projectSpendByActivity(t.db, projectId, mtd())
      const review = mix.filter((m) => m.activity?.trim().toLowerCase() === 'review')
      expect(review).toEqual([expect.objectContaining({ activity: 'Review' })])
      expect(review[0]!.costUsd).toBeCloseTo(0.45, 6)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE source_run_id LIKE 'case-%'`
    }
  })

  it('activity label: a name outside the vocabulary is spelled the same in every group, so a later fold keeps one line', async () => {
    const rows = await t.db.execute<{ label: string }>(sql`
      SELECT ${activityLabel(sql`g.k`)} AS label
        FROM (SELECT ${activityKey(sql`v.a`)} AS k, v.d FROM (VALUES ('zebra WORK ', 'd1'), ('Zebra work', 'd2'), ('zebra work', 'd3')) v(a, d) GROUP BY 1, v.d) g`)
    expect([...rows].map((r) => r.label)).toEqual(['Zebra work', 'Zebra work', 'Zebra work'])
  })

  it('untagged pressure: members’ unallocated MTD spend, counts only', async () => {
    const up = await fetchUntaggedPressure(t.db, projectId, mtd())
    expect(up.conversations).toBe(1)
    expect(Number(up.cost_usd)).toBeCloseTo(0.09, 6)
  })

  it('untagged pressure STOPS AT NOW — a row dated later is not "pressure" yet', async () => {
    const [rc] = await t.db
      .select({ id: schema.rateCard.id, version: schema.rateCard.version })
      .from(schema.rateCard)
      .limit(1)
    await t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: 'conv-cn-future-untagged',
      teammateId: devId,
      projectId: null,
      regionId,
      orgUnitId,
      costOwningUnitId: null,
      tool: 'claude-code',
      model: 'claude-fable-5',
      tokenType: 'input',
      tokens: 10_000n,
      costUsd: '4.000000',
      rateCardId: rc!.id,
      rateCardVersion: rc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(Date.now() + 86_400_000),
      sourceRunId: 'future-untagged',
      querySource: 'main',
    } as never)

    const up = await fetchUntaggedPressure(t.db, projectId, mtd())
    expect(up.conversations).toBe(1)
    expect(Number(up.cost_usd)).toBeCloseTo(0.09, 6)

    const laterWindow = { startIso: mtd().startIso, endIso: new Date(Date.now() + 172_800_000).toISOString() }
    const ahead = await fetchUntaggedPressure(t.db, projectId, laterWindow)
    expect(ahead.conversations).toBe(2)
    expect(Number(ahead.cost_usd)).toBeCloseTo(4.09, 6)

    await t.client`DELETE FROM attribution_record WHERE source_run_id = 'future-untagged'`
  })

  it('insight fetch helpers: catalog seeded, rate lines active', async () => {
    const catalog = await fetchCatalog(t.db)
    expect(catalog.find((c) => c.model_pattern === 'fable')?.tier).toBe('frontier')
    const lines = await fetchRateLines(t.db, { teammateId: devId })
    expect(lines.some((l) => l.unit === 'cache-read')).toBe(true)
  })

  it('insight_ack contract: idempotent upsert, month-scoped uniqueness', async () => {
    const ins = () => t.client`
      INSERT INTO insight_ack (teammate_id, finding_id, month)
      VALUES (${devId}::uuid, 'cache-hit-starvation', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'))
      ON CONFLICT (teammate_id, finding_id, month) DO NOTHING
    `
    await ins()
    await ins()
    const rows = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM insight_ack WHERE teammate_id = ${devId}::uuid
    `
    expect(Number(rows[0]!.n)).toBe(1)
  })
})
