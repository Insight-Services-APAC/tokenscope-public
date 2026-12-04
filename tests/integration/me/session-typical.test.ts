// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import type { SessionDetail } from '../../../shared/schemas/usage'
import sessionDetail from '../../../server/api/v1/me/sessions/[sid]/index.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let otherId = ''
const INSTANCE = '9a1e0000-0000-4000-8000-0000000000d1'

// why(invariant): five Claude sessions in August 2026 costing 1 to 5 dollars (the 5 dollar one mostly cache writes), one Copilot session of 9 dollars, two sessions in July (too few), and a 400 dollar session of another person that must never count.
const AUG = ['a1', 'a2', 'a3', 'a4', 'a5'].map((k, i) => ({ conv: `conv-typ-${k}`, usd: i + 1 }))
const JUL = ['j1', 'j2'].map((k, i) => ({ conv: `conv-typ-${k}`, usd: i + 1 }))
const COPILOT = 'conv-typ-copilot'
const OTHER_PERSON = 'conv-typ-other'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'typical-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'typical-test-hmac-key-padded-well-beyond-32'
  const [r] = await t.db.insert(schema.region).values({ code: 'ty-r', displayName: 'TY' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ty.svc', code: 'ty-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = o!.id
  const [d] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ty-dev', email: 'ty-dev@example.com', displayName: 'Dev', role: 'developer', regionId, orgUnitId })
    .returning()
  devId = d!.id
  const [x] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ty-x', email: 'ty-x@example.com', displayName: 'Other', role: 'developer', regionId, orgUnitId })
    .returning()
  otherId = x!.id
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-ty-dev',
    teammateId: devId,
    tool: 'claude-code',
    sessionTokenHash: 'h-ty-dev',
    regionId,
    orgUnitId,
    attestationState: 'unassigned',
  })

  // why(invariant): only rows that carry a rate card are priced per lane; without one the lane costs are null.
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  const base = {
    instanceId: INSTANCE, regionId, orgUnitId, costOwningUnitId: orgUnitId, fidelityTier: 'tier-1', costBasis: 'measured',
    rateCardId: rc!.id, rateCardVersion: rc!.version,
  }
  const row = (conv: string, day: string, tokenType: string, usd: number, tool = 'claude-code', teammateId = devId) => ({
    ...base,
    teammateId,
    claudeSessionId: conv,
    tool,
    model: tool === 'claude-code' ? 'claude-sonnet-4-6' : 'gpt-5-codex',
    tokenType,
    tokens: 1000n,
    costUsd: usd.toFixed(6),
    querySource: 'repl_main_thread',
    sourceRunId: `req_${conv}`,
    tsEvent: new Date(`${day}T09:00:00Z`),
  })
  await t.db.insert(schema.attributionRecord).values([
    ...AUG.flatMap((s, i) => {
      const heavy = s.usd === 5
      const day = `2026-08-0${i + 1}`
      return [row(s.conv, day, 'input', s.usd * (heavy ? 0.2 : 0.8)), row(s.conv, day, 'cache-write', s.usd * (heavy ? 0.8 : 0.2))]
    }),
    ...JUL.map((s, i) => row(s.conv, `2026-07-0${i + 1}`, 'input', s.usd)),
    row(COPILOT, '2026-08-20', 'input', 9, 'copilot-cli'),
    row('conv-typ-span', '2026-05-31', 'input', 1),
    row('conv-typ-span', '2026-06-01', 'input', 50),
    row(OTHER_PERSON, '2026-08-21', 'input', 400, 'claude-code', otherId),
  ])
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(sid: string) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: { sid } },
    node: {
      req: { method: 'GET', url: '/x', socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  const session = { teammateId: devId, email: 'ty-dev@example.com', displayName: 'Dev', role: 'developer', regionId, orgPath: 'ty.svc' } as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as never
}

describe('session detail: typical block', () => {
  it("compares with the median and p90 of the person's own sessions of the session's UTC month", async () => {
    const d = (await sessionDetail(ev('conv-typ-a5'))) as SessionDetail
    expect(d.typical).toMatchObject({ month: '2026-08', sessions: 6, enough: true, median_usd: '3.50', position: 'above-median' })
    expect(Number(d.typical!.p90_usd)).toBeGreaterThan(5)
  })

  it("never counts another person's sessions", async () => {
    const d = (await sessionDetail(ev('conv-typ-a1'))) as SessionDetail
    expect(d.typical!.sessions).toBe(6)
    expect(d.typical!.position).toBe('at-or-below-median')
  })

  it('flags cache writes only when they are at least half of the session', async () => {
    expect(((await sessionDetail(ev('conv-typ-a5'))) as SessionDetail).typical!.cache_write_dominates).toBe(true)
    expect(((await sessionDetail(ev('conv-typ-a3'))) as SessionDetail).typical!.cache_write_dominates).toBe(false)
  })

  it('gives only the count when the month has fewer than five sessions', async () => {
    const d = (await sessionDetail(ev('conv-typ-j1'))) as SessionDetail
    expect(d.typical).toEqual({ month: '2026-07', month_cost_usd: expect.any(String), spans_months: false, sessions: 2, enough: false, median_usd: null, p90_usd: null, position: null, cache_write_dominates: false })
  })

  it('judges a session that spans months on what it cost inside its first month, not its whole cost', async () => {
    const d = (await sessionDetail(ev('conv-typ-span'))) as SessionDetail
    expect(d.cost_usd).toBe('51.00')
    expect(d.typical).toMatchObject({ month: '2026-05', month_cost_usd: '1.00', spans_months: true, sessions: 1 })
  })

  it('a session inside one month costs its whole total in that month and never spans', async () => {
    const d = (await sessionDetail(ev('conv-typ-a5'))) as SessionDetail
    expect(d.typical!.spans_months).toBe(false)
    expect(d.typical!.month_cost_usd).toBe(d.cost_usd)
  })

  it('compares a Copilot session on cost only', async () => {
    const d = (await sessionDetail(ev(COPILOT))) as SessionDetail
    expect(d.typical!.enough).toBe(true)
    expect(d.typical!.position).toBe('above-p90')
    expect(d.typical!.cache_write_dominates).toBe(false)
  })
})
