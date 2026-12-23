// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import recentHandler from '../../../server/api/v1/me/home/recent.get'
import homeHandler from '../../../server/api/v1/me/home.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let otherId = ''
let emptyId = ''
const INSTANCE = randomUUID()

function ev(session: Session, window = 30) {
  const url = `/x?window=${window}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', cookie: '' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof recentHandler>[0]
}

const sess = (teammateId: string): Session =>
  ({
    teammateId,
    email: 'r@recent.test',
    displayName: 'R',
    role: 'developer',
    regionId,
    orgPath: 'recent',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

const now = new Date()
const midnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
// why(invariant): today's usage must already have happened, or a run before noon UTC finds it missing.
const anchorMs = Math.max(midnightMs, Math.min(midnightMs + 12 * 3_600_000, now.getTime() - 60_000))

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [region] = await t.db.insert(schema.region).values({ code: 'r-recent', displayName: 'RR' }).returning()
  regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'r.svc', code: 'r-svc', displayName: 'RSvc', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const mk = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  devId = await mk('oid-recent-dev', 'recent.dev@example.com')
  otherId = await mk('oid-recent-other', 'recent.other@example.com')
  emptyId = await mk('oid-recent-empty', 'recent.empty@example.com')

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-recent-dev',
    teammateId: devId,
    projectCodeHash: 'h-recent',
    rawProjectCode: 'RECENT',
    tool: 'claude-code',
    sessionTokenHash: 'tok-recent-' + INSTANCE,
    tsStart: new Date(),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })

  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)

  const insert = (teammateId: string, over: Record<string, unknown>) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: 'conv-recent-' + String(over.run),
      teammateId,
      regionId,
      orgUnitId,
      tool: 'claude-code',
      model: 'claude-fable-5',
      tokenType: 'input',
      tokens: 100_000n,
      costUsd: '0.300000',
      rateCardId: rc!.id,
      rateCardVersion: rc!.version,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(anchorMs),
      sourceRunId: String(over.run),
      querySource: 'main',
      ...over,
    } as never)

  await insert(devId, { run: 'd1', tsEvent: new Date(anchorMs), tokens: 100_000n, costUsd: '0.300000' })
  await insert(devId, {
    run: 'd2',
    tsEvent: new Date(anchorMs - 26 * 3_600_000),
    model: 'claude-haiku-4-5',
    tokens: 40_000n,
    costUsd: '0.100000',
  })
  await insert(otherId, { run: 'o1', tokens: 500_000n, costUsd: '5.000000' })

  await t.db.insert(schema.unaccountedUsage).values({
    teammateId: emptyId,
    regionId,
    orgUnitId,
    day: new Date(anchorMs).toISOString().slice(0, 10),
    tool: 'copilot-cli',
    costUsd: '4.500000',
  })

  await runAggregateRollup(t.db)
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('/api/v1/me/home/recent', () => {
  it('returns windowed totals, active days and per-active-day intensity', async () => {
    const res = await recentHandler(ev(sess(devId), 30))
    expect(res.window_days).toBe(30)
    expect(Number(res.total_cost_usd)).toBeCloseTo(0.4, 2)
    expect(res.total_tokens).toBe(140_000)
    expect(res.active_days).toBe(1)
    expect(res.cost_per_active_day).toBe('0.10')
    expect(res.series.length).toBe(2)
    expect(res.by_model[0]!.model).toBe('claude-fable-5')
    expect(res.by_model.length).toBe(2)
  })

  it('is requester-scoped — never sums another teammate’s spend', async () => {
    const res = await recentHandler(ev(sess(devId), 30))
    expect(Number(res.total_cost_usd)).toBeLessThan(1)
  })

  it('honours the 7-day window and defaults are within range', async () => {
    const res = await recentHandler(ev(sess(devId), 7))
    expect(res.window_days).toBe(7)
    expect(res.series).toHaveLength(2)
  })

  it('counts a day only a provider recorded, as My usage does', async () => {
    const res = await recentHandler(ev(sess(emptyId), 30))
    expect(res.series).toEqual([{ day: new Date(anchorMs).toISOString().slice(0, 10), cost_usd: '4.50', tokens: 0 }])
    expect(res.total_cost_usd).toBe('4.50')
    expect([res.active_days, res.cost_per_active_day]).toEqual([0, null])
  })

  it('reads every day the chart draws: thirty finished days and today', async () => {
    const at = (back: number) => new Date(anchorMs - back * 86_400_000).toISOString().slice(0, 10)
    await t.db.insert(schema.unaccountedUsage).values(
      [30, 31].map((back) => ({ teammateId: emptyId, regionId, orgUnitId, day: at(back), tool: 'copilot-cli', costUsd: '1.000000' })),
    )
    const res = await recentHandler(ev(sess(emptyId), 30))
    expect(res.series.map((d) => d.day)).toEqual([at(30), at(0)])
  })

  it('empty teammate: zero totals, no active days, null intensity', async () => {
    const res = await recentHandler(ev(sess(randomUUID()), 30))
    expect(Number(res.total_cost_usd)).toBe(0)
    expect(res.total_tokens).toBe(0)
    expect(res.active_days).toBe(0)
    expect(res.cost_per_active_day).toBeNull()
    expect(res.series).toEqual([])
    expect(res.by_model).toEqual([])
  })
})

describe('/api/v1/me/home — has_ever_emitted is an OTel-lane fact', () => {
  it('true for a teammate with OTel records', async () => {
    const res = await homeHandler(ev(sess(devId)) as never)
    expect((res as { has_ever_emitted: boolean }).has_ever_emitted).toBe(true)
  })

  it('FALSE for a teammate whose only record is a provider-reported day', async () => {
    const res = await homeHandler(ev(sess(emptyId)) as never)
    expect((res as { has_ever_emitted: boolean }).has_ever_emitted).toBe(false)
    const [row] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM unaccounted_usage WHERE teammate_id = ${emptyId}::uuid`
    expect(Number(row!.n)).toBeGreaterThan(0)
  })

  it('is teammate-scoped — another teammate emitting does not answer for you', async () => {
    const other = await homeHandler(ev(sess(otherId)) as never)
    expect((other as { has_ever_emitted: boolean }).has_ever_emitted).toBe(true)
    const none = await homeHandler(ev(sess(emptyId)) as never)
    expect((none as { has_ever_emitted: boolean }).has_ever_emitted).toBe(false)
  })
})
