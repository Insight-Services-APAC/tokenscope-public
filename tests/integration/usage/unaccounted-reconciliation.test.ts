// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { reconcileUnaccountedUsage } from '../../../server/usage/unaccounted-reconciliation'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let instanceId = ''
let projectId = ''

const WINDOW = { startDate: '2026-06-01', endDate: '2026-06-30' }

async function bill(day: string, costUsd: string, tool = 'claude-code'): Promise<void> {
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: day,
    tool,
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd,
    source: `api:${randomUUID().slice(0, 8)}`,
  })
}

async function otel(day: string, costUsd: string, tool = 'claude-code'): Promise<void> {
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    claudeSessionId: `sess-${randomUUID().slice(0, 8)}`,
    teammateId,
    regionId,
    orgUnitId,
    tool,
    model: 'opus',
    tokenType: 'output',
    tokens: 1000n,
    costUsd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(`${day}T12:00:00.000Z`),
    sourceRunId: randomUUID(),
  })
}

async function records(): Promise<Array<{ day: string; tool: string; cost: number; project_id: string | null; activity: string | null }>> {
  const rows = await t.client<{ day: string; tool: string; cost_usd: string; project_id: string | null; activity: string | null }[]>`
    SELECT day::text AS day, tool, cost_usd::text AS cost_usd, project_id::text AS project_id, activity
    FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid ORDER BY day, tool`
  return rows.map((r) => ({ day: r.day, tool: r.tool, cost: Number(r.cost_usd), project_id: r.project_id, activity: r.activity }))
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ua', displayName: 'UA' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ua', code: 'ua-bu', displayName: 'UA BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ua', email: 'ua@example.com', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'UA-P', codeHash: 'h-ua-p', displayName: 'UA Project', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = p!.id
  instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: 'oid-ua',
    teammateId,
    projectCodeHash: 'h-ua',
    rawProjectCode: 'UA',
    tool: 'claude-code',
    tsStart: new Date('2026-06-01T00:00:00.000Z'),
    regionId,
    orgUnitId,
  })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${teammateId}::uuid`
  await t.client`DELETE FROM actual_spend WHERE teammate_id = ${teammateId}::uuid`
})


async function rowVersions(table: string): Promise<string[]> {
  const rows = await t.client.unsafe<{ v: string }[]>(
    `SELECT ctid::text || ':' || xmin::text AS v FROM ${table} ORDER BY 1`,
  )
  return rows.map((r) => r.v)
}

describe('reconcileUnaccountedUsage (§A)', () => {
  it("the owner's example: API $34, OTel $19 → ONE day record of $15", async () => {
    await bill('2026-06-10', '34.00')
    await otel('2026-06-10', '19.00')
    const res = await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(res).toMatchObject({ recordsWithDelta: 1 })
    expect(res.totalUnaccountedUsd).toBeCloseTo(15, 6)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ day: '2026-06-10', tool: 'claude-code', cost: 15, project_id: null })
  })

  it('compares tokens like with like: telemetry cache reads do not cancel the missing input and output (issue 1032)', async () => {
    await t.db.insert(schema.actualSpend).values({
      teammateId, date: '2026-06-11', tool: 'claude-code',
      inputTokens: 600n, outputTokens: 400n, costUsd: '10.00', source: `api:${randomUUID().slice(0, 8)}`,
    })
    for (const [tokenType, tokens, usd] of [['output', 100n, '1.00'], ['cache-read', 900n, '0.50'], ['cache-write', 500n, '0.50']] as const) {
      await t.db.insert(schema.attributionRecord).values({
        instanceId, claudeSessionId: 'sess-1032', teammateId, regionId, orgUnitId, tool: 'claude-code', model: 'opus',
        tokenType, tokens, costUsd: usd, fidelityTier: 'tier-1', costBasis: 'estimated',
        tsEvent: new Date('2026-06-11T12:00:00.000Z'), sourceRunId: randomUUID(),
      })
    }
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await t.client<{ cost_usd: string; tokens: string }[]>`
      SELECT cost_usd::text, tokens::text FROM unaccounted_usage WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-11'`
    expect([Number(row!.cost_usd), row!.tokens]).toEqual([8, '900'])
  })

  it('fully captured (API == OTel) → $0 delta', async () => {
    await bill('2026-06-11', '20.00')
    await otel('2026-06-11', '20.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.cost).toBe(0)
  })

  it('no OTel at all (un-enrolled all day) → the whole API total is unaccounted', async () => {
    await bill('2026-06-12', '50.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await records()
    expect(row!.cost).toBe(50)
  })

  it('floors at 0 when OTel over-estimated (never negative)', async () => {
    await bill('2026-06-13', '10.00')
    await otel('2026-06-13', '15.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await records()
    expect(row!.cost).toBe(0)
  })

  it('one record PER DAY, never a single lump', async () => {
    await bill('2026-06-14', '40.00'); await otel('2026-06-14', '10.00')
    await bill('2026-06-15', '25.00'); await otel('2026-06-15', '5.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await records()
    expect(rows.map((r) => [r.day, r.cost])).toEqual([
      ['2026-06-14', 30],
      ['2026-06-15', 20],
    ])
  })

  it('recompute PRESERVES the tag; late OTel shrinks the delta (no double-count, no lost tag)', async () => {
    await bill('2026-06-16', '34.00')
    await otel('2026-06-16', '19.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    await t.client`
      UPDATE unaccounted_usage SET project_id = ${projectId}::uuid, activity = 'research', tagged_at = now(), tagged_by = ${teammateId}::uuid
      WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-16'`
    await otel('2026-06-16', '10.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const [row] = await records()
    expect(row!.cost).toBe(5)
    expect(row!.project_id).toBe(projectId)
    expect(row!.activity).toBe('research')
  })

  it('is idempotent — a second run with no new data changes nothing', async () => {
    await bill('2026-06-17', '12.00'); await otel('2026-06-17', '4.00')
    const first = await reconcileUnaccountedUsage(t.db, WINDOW)
    const before = await rowVersions('unaccounted_usage')
    const queuedBefore = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_rollup_refresh`
    const second = await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.cost).toBe(8)
    expect(first.rowsUpserted).toBe(1)
    expect(second.rowsUpserted).toBe(0)
    expect(await rowVersions('unaccounted_usage')).toEqual(before)
    const queuedAfter = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_rollup_refresh`
    expect(queuedAfter[0]!.n).toBe(queuedBefore[0]!.n)
  })

  it('a changed amount IS written, and only that row', async () => {
    await bill('2026-06-17', '12.00'); await otel('2026-06-17', '4.00')
    await bill('2026-06-18', '20.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const stamp = async (day: string) => {
      const [r] = await t.client<{ v: string }[]>`
        SELECT ctid::text || ':' || xmin::text || ':' || computed_at::text AS v
          FROM unaccounted_usage WHERE day = ${day}::date`
      return r!.v
    }
    const untouched = await stamp('2026-06-18')
    const changing = await stamp('2026-06-17')
    await otel('2026-06-17', '3.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    expect((await records()).find((r) => r.day === '2026-06-17')!.cost).toBe(5)
    expect(await stamp('2026-06-17')).not.toBe(changing)
    expect(await stamp('2026-06-18')).toBe(untouched)
  })

  it('#142 REGRESSION: non-Code surface spend (chat-only day) produces NO needs-tagging record', async () => {
    await bill('2026-06-18', '42.00', 'claude-ai')
    await bill('2026-06-18', '3.00', 'claude-cowork')
    const res = await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(res.recordsWithDelta).toBe(0)
    expect(res.totalUnaccountedUsd).toBe(0)
    expect(await records()).toHaveLength(0)
  })

  it('#142: a mixed day reconciles ONLY the claude-code lane (chat spend never inflates the delta)', async () => {
    await bill('2026-06-19', '10.00', 'claude-code')
    await bill('2026-06-19', '99.00', 'claude-ai')
    await otel('2026-06-19', '4.00')
    await reconcileUnaccountedUsage(t.db, WINDOW)
    const rows = await records()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ day: '2026-06-19', tool: 'claude-code', cost: 6 })
  })

  it('mig 0101 (A1/A2): non-Code surface spend IS visible in v_teammate_usage_daily again, but STILL never taggable — "visible ≠ taggable" holds for this lane too', async () => {
    await bill('2026-06-20', '42.00', 'claude-ai')
    const [lane] = await t.client<{ usd: string }[]>`
      SELECT usage_usd::text AS usd FROM v_teammate_usage_daily
      WHERE teammate_id = ${teammateId}::uuid AND day = '2026-06-20'::date AND tool = 'claude-ai'`
    expect(Number(lane!.usd)).toBe(42)

    const res = await reconcileUnaccountedUsage(t.db, WINDOW)
    expect(res.recordsWithDelta).toBe(0)
    expect(await records()).toHaveLength(0)
  })
})
