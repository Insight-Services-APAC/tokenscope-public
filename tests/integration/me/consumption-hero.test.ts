// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import consumptionHandler from '../../../server/api/v1/me/usage.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let priyaId = ''
let aniId = ''
let staleAnthId = ''
let soloGhId = ''
let emptyId = ''
const INSTANCE = randomUUID()
const STALE_MS = 3 * 86_400_000
const STALE_MIN = STALE_MS / 60_000

function ev(session?: Session) {
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const e = {
    method: 'GET',
    path: '/x?window=30',
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: '/x?window=30',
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
  return e as unknown as Parameters<typeof consumptionHandler>[0]
}

const sess = (teammateId: string): Session =>
  ({
    teammateId,
    email: 'p@hero.test',
    displayName: 'P',
    role: 'developer',
    regionId,
    orgPath: 'hero',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

const now = new Date()
const todayIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  .toISOString()
  .slice(0, 10)

async function spend(teammateId: string, tool: string, costUsd: string, onDay = todayIso) {
  await t.db
    .insert(schema.actualSpend)
    .values({
      teammateId,
      date: onDay,
      tool,
      inputTokens: 100n,
      outputTokens: 100n,
      costUsd,
      source: 'anthropic-analytics-api',
    })
    .onConflictDoUpdate({
      target: [
        schema.actualSpend.teammateId,
        schema.actualSpend.date,
        schema.actualSpend.tool,
        schema.actualSpend.source,
      ],
      set: { costUsd: sql`${schema.actualSpend.costUsd} + EXCLUDED.cost_usd` },
    })
}

async function recon(
  teammateId: string,
  category: 'copilot_interactive' | 'copilot_coding_agent',
  actualUsd: string,
  status: 'proposed' | 'applied' | 'superseded',
  onDay = todayIso,
  enterpriseRef = 'ent-hero',
) {
  await t.db.insert(schema.reconciliationRecord).values({
    teammateId,
    provider: 'github',
    enterpriseRef,
    periodDate: onDay,
    category,
    scope: 'teammate',
    regionId,
    orgUnitId,
    actualUsd,
    otelAttributedUsd: '0',
    deltaUsd: actualUsd,
    spendClass: 'billed',
    disposition: 'ingest_only',
    status,
  })
}

const CLAUDE_ATTRIBUTED = 3.0
const COPILOT_INTERACTIVE = 7.5
const COPILOT_AGENT = 4.0
const CLAUDE_AI = 43.07
const CLAUDE_COWORK = 17.16
const CLAUDE_CODE_BILL = 3.1
const PROVIDER_TRUTH =
  CLAUDE_CODE_BILL + COPILOT_INTERACTIVE + COPILOT_AGENT + CLAUDE_AI + CLAUDE_COWORK

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'hero-test-secret-padded-to-thirty-two-chars!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'hero-test-hmac-key-padded-well-beyond-32-chars'

  const [r] = await t.db.insert(schema.region).values({ code: 'hero', displayName: 'Hero' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'hero', code: 'hero', displayName: 'Hero', unitType: 'bu' })
    .returning()
  orgUnitId = bu!.id
  const mk = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  priyaId = await mk('oid-hero-p', 'p@hero.test')
  aniId = await mk('oid-hero-a', 'a@hero.test')

  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-hero-p',
    teammateId: priyaId,
    projectCodeHash: 'h-hero',
    rawProjectCode: 'HERO',
    tool: 'claude-code',
    sessionTokenHash: 'tok-hero-' + INSTANCE,
    tsStart: new Date(),
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
  })
  const [rc] = await t.db
    .select({ id: schema.rateCard.id, version: schema.rateCard.version })
    .from(schema.rateCard)
    .limit(1)
  const anchorMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12)
  for (let i = 0; i < 3; i++) {
    await t.db.insert(schema.attributionRecord).values({
      instanceId: INSTANCE,
      claudeSessionId: `conv-hero-${i}`,
      teammateId: priyaId,
      projectId: null,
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
      tsEvent: new Date(anchorMs - (i + 1) * 60_000),
      sourceRunId: `run-${i}`,
    })
  }
  await runAggregateRollup(t.db)

  await recon(priyaId, 'copilot_interactive', '99.00', 'superseded')
  await recon(priyaId, 'copilot_interactive', '5.00', 'applied')
  const yesterdayIso = new Date(Date.parse(todayIso) - 86_400_000).toISOString().slice(0, 10)
  const inMonthDay = yesterdayIso.slice(0, 7) === todayIso.slice(0, 7) ? yesterdayIso : todayIso
  await recon(priyaId, 'copilot_interactive', '2.50', 'proposed', inMonthDay, 'ent-hero-2')
  await recon(priyaId, 'copilot_coding_agent', '4.00', 'applied')

  await spend(priyaId, 'claude-ai', '33.07')
  await spend(priyaId, 'claude-ai', '10.00', inMonthDay)
  await spend(priyaId, 'claude-cowork', '17.16')
  await spend(priyaId, 'claude-code', '3.10')
  await spend(priyaId, 'copilot-cli', '99.00')

  await spend(aniId, 'claude-ai', '100.00')
  await recon(aniId, 'copilot_interactive', '50.00', 'applied')

  staleAnthId = await mk('oid-hero-s', 's@hero.test')
  soloGhId = await mk('oid-hero-g', 'g@hero.test')
  emptyId = await mk('oid-hero-e', 'e@hero.test')
  await t.db.insert(schema.actualSpend).values({
    teammateId: staleAnthId,
    date: todayIso,
    tool: 'claude-ai',
    inputTokens: 1n,
    outputTokens: 1n,
    costUsd: '1.00',
    source: 'anthropic-analytics-api',
    pulledAt: new Date(Date.now() - STALE_MS),
  })
  await recon(staleAnthId, 'copilot_interactive', '1.00', 'applied')
  await recon(soloGhId, 'copilot_interactive', '1.00', 'applied')
})

afterAll(async () => {
  await stopTestDb(t)
})

type Resp = Awaited<ReturnType<typeof consumptionHandler>>

async function fetchPage(): Promise<Resp> {
  return await consumptionHandler(ev(sess(priyaId)))
}

describe('/me/usage — provider-truth MTD (the one honest number)', () => {
  it('equals Σ actual_spend (non-copilot) + Σ copilot reconciliation usage', async () => {
    const resp = await fetchPage()
    expect(Number(resp.provider_truth.mtd_usd)).toBeCloseTo(PROVIDER_TRUTH, 2)
  })

  it('a copilot-cli row in actual_spend never double-counts (mig-0086 exclusion)', async () => {
    const resp = await fetchPage()
    expect(Number(resp.provider_truth.mtd_usd)).toBeLessThan(PROVIDER_TRUTH + 99)
    expect(Number(resp.provider_truth.mtd_usd)).toBeCloseTo(PROVIDER_TRUTH, 2)
  })

  it('is the BILL, never the attributed telemetry beside it (ADR 0012 D1/D2)', async () => {
    const resp = await fetchPage()
    const attributedSum = resp.series.reduce((a: number, d: { cost_usd: string }) => a + Number(d.cost_usd), 0)
    expect(attributedSum).toBeCloseTo(CLAUDE_ATTRIBUTED, 6)
    expect(Number(resp.provider_truth.mtd_usd)).not.toBeCloseTo(attributedSum, 2)
    expect(Number(resp.provider_truth.mtd_usd)).toBeCloseTo(PROVIDER_TRUTH, 2)
  })

  it('run-rate is computed on the provider-truth MTD', async () => {
    const resp = await fetchPage()
    const rr = resp.provider_truth.run_rate
    const expected = (PROVIDER_TRUTH * rr.days_in_month) / rr.days_elapsed
    expect(Number(rr.projected_month_end_usd)).toBeCloseTo(expected, 1)
  })

  it('A4 (mig 0101): equals Σ v_teammate_usage_daily ALONE — the non-Code operand this figure used to ADD SEPARATELY is gone, because A1 restored those tools to the view itself', async () => {
    const resp = await fetchPage()
    const monthStart = todayIso.slice(0, 7) + '-01'
    const [row] = await t.client<{ usd: string }[]>`
      SELECT COALESCE(SUM(usage_usd), 0)::text AS usd FROM v_teammate_usage_daily
      WHERE teammate_id = ${priyaId}::uuid AND day >= ${monthStart}::date`
    const viewTotal = Number(row!.usd)
    expect(viewTotal).toBeCloseTo(PROVIDER_TRUTH, 6)
    expect(Number(resp.provider_truth.mtd_usd)).toBeCloseTo(viewTotal, 2)
  })
})

describe('/me/usage — scoping, freshness, RBAC', () => {
  it("another teammate's spend never leaks into the requester's MTD", async () => {
    const resp = await fetchPage()
    expect(Number(resp.provider_truth.mtd_usd)).toBeCloseTo(PROVIDER_TRUTH, 2)
  })

  it('page_freshness carries the provider-feed leg and a worst-of value', async () => {
    const resp = await fetchPage()
    const f = resp.page_freshness
    expect(f.provider_feed_minutes_ago).not.toBeNull()
    expect(f.provider_feed_minutes_ago).toBeGreaterThanOrEqual(0)
    expect(f.worst_minutes_ago).not.toBeNull()
    const legs = [f.telemetry_minutes_ago, f.aggregate_minutes_ago, f.provider_feed_minutes_ago].filter(
      (m): m is number => m != null,
    )
    expect(f.worst_minutes_ago).toBe(Math.max(...legs))
  })

  it('rejects an unauthenticated request (401)', async () => {
    await expect(consumptionHandler(ev())).rejects.toMatchObject({ statusCode: 401 })
  })

  it('carries NO `hero` leg — the basis-group card and its query are retired', async () => {
    const resp = await fetchPage()
    expect('hero' in resp).toBe(false)
    expect(resp.hero_tiles).toBeDefined()
  })
})

describe('/me/usage — provider-feed freshness = STALEST sub-feed (LEAST, iter2 r1)', () => {
  const fetchAs = async (id: string) => await consumptionHandler(ev(sess(id)))

  it('a fresh GitHub pull never hides a 3-day-old Anthropic pull; page worst-of reflects it', async () => {
    const resp = await fetchAs(staleAnthId)
    const f = resp.page_freshness
    expect(f.provider_feed_minutes_ago).toBeGreaterThanOrEqual(STALE_MIN)
    expect(f.provider_feed_minutes_ago).toBeLessThanOrEqual(STALE_MIN + 5)
    expect(f.worst_minutes_ago).toBe(f.provider_feed_minutes_ago)
  })

  it('one feed absent → the other feed wins (Postgres LEAST skips NULL operands)', async () => {
    const resp = await fetchAs(soloGhId)
    const m = resp.page_freshness.provider_feed_minutes_ago
    expect(m).not.toBeNull()
    expect(m).toBeLessThanOrEqual(5)
  })

  it('both feeds absent → null (no provider feed has landed anything yet)', async () => {
    const resp = await fetchAs(emptyId)
    expect(resp.page_freshness.provider_feed_minutes_ago).toBeNull()
  })
})
