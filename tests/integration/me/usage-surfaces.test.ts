// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { NON_CODE_CLAUDE_TOOLS } from '../../../shared/usage/surface'
import usageHandler from '../../../server/api/v1/me/home.get'
import { getMyUsage } from '../../../server/utils/me-queries'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let priyaId = ''
let aniId = ''

function ev(session?: Session) {
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: '/x',
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, cookie: '' }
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
  if (session) injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof usageHandler>[0]
}

const sess = (teammateId: string): Session =>
  ({
    teammateId,
    email: 'p@surf.test',
    displayName: 'P',
    role: 'developer',
    regionId,
    orgPath: 'surf',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

const now = new Date()
const day = (d: number) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d)).toISOString().slice(0, 10)

async function spend(teammateId: string, tool: string, costUsd: string, onDay: string) {
  await t.db.insert(schema.actualSpend).values({
    teammateId,
    date: onDay,
    tool,
    inputTokens: 100n,
    outputTokens: 100n,
    costUsd,
    source: 'anthropic-analytics-api',
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'surfaces-test-padded-to-thirty-two-chars!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'surfaces-test-hmac-key-padded-well-beyond-32-chars'

  const [r] = await t.db.insert(schema.region).values({ code: 'surf', displayName: 'Surf' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'surf', code: 'surf', displayName: 'Surf', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const [priya] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-surf-p', email: 'p@surf.test', regionId, orgUnitId })
    .returning()
  priyaId = priya!.id
  const [ani] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-surf-a', email: 'a@surf.test', regionId, orgUnitId })
    .returning()
  aniId = ani!.id

  await spend(priyaId, 'claude-ai', '3.50', day(3))
  await spend(priyaId, 'claude-ai', '1.25', day(5))
  await spend(priyaId, 'claude-slack', '0.75', day(4))
  await spend(priyaId, 'claude-code', '10.00', day(3))
  await spend(priyaId, 'copilot-cli', '4.00', day(3))
  await spend(priyaId, 'claude-design', '0.00', day(3))
  await spend(aniId, 'claude-ai', '99.00', day(3))
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the usage summary my_usage sends: surfaces (§B non-Code Claude lanes, #142)', () => {
  it('returns the requester-only per-surface MTD totals + per-day series, canonical order, zero surfaces elided', async () => {
    const res = await getMyUsage(t.db as never, priyaId)

    expect(res.surfaces.map((s) => s.tool)).toEqual(['claude-ai', 'claude-slack'])
    for (const s of res.surfaces) {
      expect(NON_CODE_CLAUDE_TOOLS).toContain(s.tool)
    }

    const ai = res.surfaces[0]!
    expect(ai.label).toBe('Claude Chat')
    expect(ai.mtd_usd).toBe('4.75')
    expect(ai.days).toEqual([
      { day: day(3), usd: '3.50' },
      { day: day(5), usd: '1.25' },
    ])

    const slack = res.surfaces[1]!
    expect(slack.label).toBe('Claude in Slack')
    expect(slack.mtd_usd).toBe('0.75')
    expect(slack.days).toEqual([{ day: day(4), usd: '0.75' }])
  })

  it('never folds surface spend into the §A totals (claude-code stays out of surfaces; surfaces stay out of buckets)', async () => {
    const res = await getMyUsage(t.db as never, priyaId)
    expect(res.surfaces.some((s) => s.tool === 'claude-code' || s.tool === 'copilot-cli')).toBe(false)
    expect(res.surfaces.some((s) => s.tool === 'claude-design')).toBe(false)
  })

  it('a teammate with no surface spend gets an empty surfaces array (not an error)', async () => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: 'oid-surf-none', email: 'none@surf.test', regionId, orgUnitId })
      .returning()
    const res = await getMyUsage(t.db as never, tm!.id)
    expect(res.surfaces).toEqual([])
  })

  it('Home does not send them', async () => {
    expect(await usageHandler(ev(sess(priyaId)))).not.toHaveProperty('surfaces')
  })

  it('Home rejects an unauthenticated caller with 401', async () => {
    await expect(usageHandler(ev())).rejects.toMatchObject({ statusCode: 401 })
  })
})
