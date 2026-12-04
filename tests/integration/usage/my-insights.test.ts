// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { fetchInsightCellsFromWindow } from '../../../server/usage/consumption'
import { detectFindings, fetchCatalog, fetchOutputCohort, fetchRateLines, fetchSignalCells } from '../../../server/usage/insights'
import { insightWindow, loadMyInsights } from '../../../server/usage/my-insights'
import { resolveServerClock } from '../../../shared/reports/clock'

let t: TestDb
let regionId = ''
let unitId = ''
let rateCardId = ''
let rateCardVersion = 0
const ME = '9a1e0000-0000-4000-8000-0000000e1a01'
const tx = () => t.db as never

async function cell(scopeId: string, day: string, model: string, tokenType: string, usd: string, querySource: string | null = 'main') {
  const start = new Date(`${day}T00:00:00Z`)
  await t.db.insert(schema.attributionAggregate).values({
    scopeType: 'teammate', scopeId, periodStart: start, periodEnd: new Date(start.getTime() + 86_400_000), periodKind: 'day',
    tool: 'claude-code', model, tokenType, querySource, totalTokens: 1000n, totalCostUsd: usd, recordCount: 1,
  })
}

async function disownedSession(at: Date, usd: string, querySource: string | null, keyed: 'session' | 'instance' = 'session') {
  const instanceId = randomUUID()
  const sessionId = keyed === 'session' ? `sess-${instanceId}` : null
  await t.db.insert(schema.instanceAttestation).values({
    instanceId, principalOid: `oid-${instanceId}`, teammateId: ME, projectCodeHash: `h-${instanceId.slice(0, 8)}`, rawProjectCode: 'X',
    tool: 'claude-code', sessionTokenHash: `tok-${instanceId}`, tsStart: at, regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId, teammateId: ME, claudeSessionId: sessionId, regionId, orgUnitId: unitId, costOwningUnitId: unitId,
    tool: 'claude-code', model: 'claude-opus-4-1', tokenType: 'output', tokens: 1000n, costUsd: usd, querySource,
    rateCardId, rateCardVersion, fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: at,
  })
  await t.client`
    INSERT INTO session_quarantine
      (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
       session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
    VALUES (${sessionId ?? instanceId}, ${instanceId}::uuid, ${ME}::uuid, ${regionId}::uuid, ${unitId}::uuid,
            ${at.toISOString()}, ${at.toISOString()}, ${at.toISOString()}, ${usd}, 1000, 'api-uncorroborated')`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'mi', displayName: 'MI' }).returning()
  regionId = r!.id
  const [u] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'mi.svc', code: 'mi-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  unitId = u!.id
  await t.db.insert(schema.teammate).values({ id: ME, entraOid: 'oid-mi-me', email: 'mi-me@x.test', regionId, orgUnitId: unitId, signedInAt: new Date() })
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM session_quarantine WHERE teammate_id = ${ME}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${ME}::uuid`
  await t.client`DELETE FROM attribution_aggregate WHERE scope_type = 'teammate'`
  await t.client`DELETE FROM insight_trial WHERE teammate_id = ${ME}::uuid`
})

const NOV = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }

describe('habit cells leave out sessions the person disowned', () => {
  it('subtracts an open api-uncorroborated session from its own cell, matching a NULL lane too', async () => {
    await cell(ME, '2026-11-12', 'claude-opus-4-1', 'output', '100.00', 'main')
    await cell(ME, '2026-11-12', 'claude-opus-4-1', 'output', '30.00', null)
    await disownedSession(new Date('2026-11-12T10:00:00Z'), '40.00', 'main')
    await disownedSession(new Date('2026-11-12T11:00:00Z'), '10.00', null)
    const cells = await fetchInsightCellsFromWindow(tx(), ME, NOV)
    const by = (qs: string | null) => cells.find((c) => c.query_source === qs)!.cost_usd
    expect(by('main')).toBeCloseTo(60, 6)
    expect(by(null)).toBeCloseTo(20, 6)
  })

  it('subtracts a conversation keyed on its instance, when its records carry no session id', async () => {
    await cell(ME, '2026-11-12', 'claude-opus-4-1', 'output', '100.00', 'main')
    await disownedSession(new Date('2026-11-12T10:00:00Z'), '25.00', 'main', 'instance')
    expect((await fetchInsightCellsFromWindow(tx(), ME, NOV))[0]!.cost_usd).toBeCloseTo(75, 6)
  })

  it('subtracts a conversation once when it holds an open quarantine on two instances', async () => {
    await cell(ME, '2026-11-12', 'claude-opus-4-1', 'output', '100.00', 'main')
    await disownedSession(new Date('2026-11-12T10:00:00Z'), '25.00', 'main')
    const second = randomUUID()
    await t.db.insert(schema.instanceAttestation).values({
      instanceId: second, principalOid: `oid-${second}`, teammateId: ME, projectCodeHash: `h-${second.slice(0, 8)}`, rawProjectCode: 'X',
      tool: 'claude-code', sessionTokenHash: `tok-${second}`, tsStart: new Date('2026-11-12T09:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
    })
    await t.client`
      INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      SELECT conversation_id, ${second}::uuid, teammate_id, region_id, org_unit_id,
             session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason
        FROM session_quarantine WHERE teammate_id = ${ME}::uuid`
    expect((await fetchInsightCellsFromWindow(tx(), ME, NOV))[0]!.cost_usd).toBeCloseTo(75, 6)
  })

  it('never goes below zero, and a resolved quarantine is not subtracted', async () => {
    await cell(ME, '2026-11-12', 'claude-opus-4-1', 'output', '20.00', 'main')
    await disownedSession(new Date('2026-11-12T10:00:00Z'), '50.00', 'main')
    expect((await fetchInsightCellsFromWindow(tx(), ME, NOV))[0]!.cost_usd).toBe(0)
    await t.client`UPDATE session_quarantine SET resolved_at = now() WHERE teammate_id = ${ME}::uuid`
    expect((await fetchInsightCellsFromWindow(tx(), ME, NOV))[0]!.cost_usd).toBeCloseTo(20, 6)
  })
})

describe('the R5 cohort is read in aggregate from people on the same tier', () => {
  it('gives the count, median and 75th percentile of conversation output share, leaving out small spenders and subagents', async () => {
    const shares = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65]
    for (const s of shares) {
      const id = randomUUID()
      await cell(id, '2026-11-10', 'claude-opus-4-1', 'output', (100 * s).toFixed(2))
      await cell(id, '2026-11-10', 'claude-opus-4-1', 'input', (100 * (1 - s)).toFixed(2))
      await cell(id, '2026-11-10', 'claude-opus-4-1', 'output', '900.00', 'agent:Explore')
    }
    const small = randomUUID()
    await cell(small, '2026-11-10', 'claude-opus-4-1', 'output', '40.00')
    await cell(randomUUID(), '2026-11-10', 'claude-sonnet-4', 'output', '100.00')
    const catalog = await fetchCatalog(tx())
    const cohort = await fetchOutputCohort(tx(), 'frontier', catalog, NOV)
    expect(cohort.people).toBe(12)
    expect(cohort.median).toBeCloseTo(0.375, 6)
    expect(cohort.p75).toBeCloseTo(0.5125, 6)
  })
})

describe('a tried insight moves from insights to trials', () => {
  it('My usage and my_usage leave it out of insights and return it as a trial', async () => {
    const clock = resolveServerClock(new Date('2026-11-30T10:00:00Z'))
    for (const d of ['2026-11-10', '2026-11-20', '2026-11-25']) {
      await cell(ME, d, 'claude-opus-4-1', 'output', '300.00')
      await cell(ME, d, 'claude-sonnet-4', 'output', '10.00')
    }
    const window = insightWindow(clock)
    const [cells, signals, catalog, lines] = await Promise.all([
      fetchInsightCellsFromWindow(tx(), ME, window), fetchSignalCells(tx(), ME, window), fetchCatalog(tx()), fetchRateLines(tx()),
    ])
    const fired = detectFindings(cells, catalog, lines, signals)[0]
    expect(fired).toBeDefined()
    const before = await loadMyInsights(tx(), ME, clock)
    expect(before.insights.map((f) => f.id)).toContain(fired!.id)
    await t.client`INSERT INTO insight_trial (teammate_id, finding_id, started_on) VALUES (${ME}::uuid, ${fired!.id}, '2026-11-20')`
    const after = await loadMyInsights(tx(), ME, clock)
    expect(after.insights.map((f) => f.id)).not.toContain(fired!.id)
    expect(after.trials).toEqual([expect.objectContaining({ finding_id: fired!.id, started_on: '2026-11-20', settled_days: 10, ready: false })])
  })
})
