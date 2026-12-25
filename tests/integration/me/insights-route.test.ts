// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import type { Finding } from '../../../shared/schemas/usage'
import type { InsightTrial } from '../../../shared/usage/insight-trial'
import insightsGet from '../../../server/api/v1/me/insights.get'
import usageGet from '../../../server/api/v1/me/usage.get'

interface Body { insights: Finding[]; trials: InsightTrial[] }

const ME = '9a1e0000-0000-4000-8000-0000000e2a01'
const OTHER = '9a1e0000-0000-4000-8000-0000000e2a02'
let t: TestDb
let region = ''
let unit = ''

const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
const session = (id: string): Session =>
  ({ teammateId: id, email: `${id.slice(-2)}@ins.test`, displayName: 'x', role: 'developer', regionId: region, orgPath: 'ins', issuedAt: new Date().toISOString() }) as Session
const read = async (id: string) => (await insightsGet(routeEvent({ method: 'GET', session: session(id) }))) as Body
const fromUsage = async (id: string) => {
  const r = (await usageGet(routeEvent({ method: 'GET', session: session(id) }))) as Body
  return { insights: r.insights, trials: r.trials }
}

async function cell(scopeId: string, day: string, model: string, usd: string) {
  const start = new Date(`${day}T00:00:00Z`)
  await t.db.insert(schema.attributionAggregate).values({
    scopeType: 'teammate', scopeId, periodStart: start, periodEnd: new Date(start.getTime() + 86_400_000), periodKind: 'day',
    tool: 'claude-code', model, tokenType: 'output', querySource: 'main', totalTokens: 1000n, totalCostUsd: usd, recordCount: 1,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ins', displayName: 'INS' }).returning()
  region = r!.id
  const [u] = await t.db.insert(schema.orgUnit).values({ regionId: region, path: 'ins', code: 'ins-bu', displayName: 'INS', unitType: 'bu' }).returning()
  unit = u!.id
  for (const [id, key] of [[ME, 'me'], [OTHER, 'other']] as const) {
    await t.db.insert(schema.teammate).values({ id, entraOid: `oid-ins-${key}`, email: `${key}@ins.test`, regionId: region, orgUnitId: unit, signedInAt: new Date() })
  }
  for (const n of [3, 8, 12]) {
    await cell(ME, daysAgo(n), 'claude-opus-4-1', '300.00')
    await cell(ME, daysAgo(n), 'claude-sonnet-4', '10.00')
  }
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

describe('GET /api/v1/me/insights', () => {
  it('refuses a request with no session', async () => {
    await expect(insightsGet(routeEvent({ method: 'GET' }))).rejects.toMatchObject({ statusCode: 401 })
  })

  it("never gives one person another's insights or trials", async () => {
    const mine = await read(ME)
    expect(mine.insights.length).toBeGreaterThan(0)
    expect(await read(OTHER)).toEqual({ insights: [], trials: [] })
    await t.client`INSERT INTO insight_trial (teammate_id, finding_id, started_on) VALUES (${ME}::uuid, ${mine.insights[0]!.id}, ${daysAgo(5)})`
    expect((await read(ME)).trials.map((x) => x.finding_id)).toEqual([mine.insights[0]!.id])
    expect(await read(OTHER)).toEqual({ insights: [], trials: [] })
  })

  it('answers what /me/usage answers for the same person, with a trial and without', async () => {
    const withTrial = await read(ME)
    expect(withTrial.trials).toHaveLength(1)
    expect(withTrial).toEqual(await fromUsage(ME))
    await t.client`DELETE FROM insight_trial WHERE teammate_id = ${ME}::uuid`
    const without = await read(ME)
    expect(without.insights.length).toBeGreaterThan(0)
    expect(without).toEqual(await fromUsage(ME))
  })
})
