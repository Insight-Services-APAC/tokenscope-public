// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import type { SessionDetail } from '../../../shared/schemas/usage'
import { PROVIDER_CAPABILITIES } from '../../../shared/usage/provider-capabilities'
import sessionDetail from '../../../server/api/v1/me/sessions/[sid]/index.get'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
const INSTANCE = randomUUID()
const CLAUDE_PRICED = 'conv-801-claude-priced'
const CLAUDE_NO_RATES = 'conv-801-claude-no-rates'
const CLAUDE_BEFORE_CARD = 'conv-801-claude-before-card'
const COPILOT = 'conv-801-copilot'
const COPILOT_NO_CREDITS = 'conv-spend-copilot-no-credits'
const COPILOT_SUBCENT = 'conv-spend-copilot-subcent'
const REGION_CARD = 'conv-801-region-card'
const SPANS_CARD_END = 'conv-801-spans-card-end'
const RETIRED_CARD = 'conv-801-retired-card'
const MOVED_SESSION = 'conv-855-moved-session'
const SPLIT_REGIONS = 'conv-855-split-regions'
const REGION_B = '9a1e0000-0000-4000-8000-0000000000b2'
const INSTANCE_B = '9a1e0000-0000-4000-8000-0000000000b3'
let movedRegionId = ''
const SAME_BU_TEAMS = 'conv-806-same-bu-teams'
const TWO_BUS = 'conv-806-two-bus'
let teamUnitId = ''
let otherBuId = ''

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'lane-reason-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'lane-reason-test-hmac-key-padded-well-beyond-32'

  const [r] = await t.db.insert(schema.region).values({ code: 'lr-r', displayName: 'LR' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'lr.svc', code: 'lr-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = o!.id
  const [team] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'lr.svc.team', code: 'lr-svc-team', displayName: 'Svc team', unitType: 'team', isCostOwningUnit: false })
    .returning()
  teamUnitId = team!.id
  const [other] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'lr.other', code: 'lr-other', displayName: 'Other', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  otherBuId = other!.id
  const [d] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-lr-dev', email: 'lr-dev@example.com', displayName: 'Dev', role: 'developer', regionId, orgUnitId })
    .returning()
  devId = d!.id
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-lr-dev',
    teammateId: devId,
    tool: 'claude-code',
    sessionTokenHash: 'h-lr-dev',
    regionId,
    orgUnitId,
    attestationState: 'unassigned',
  })

  const addCard = async (range: string, inputUsd: number, retired: boolean) => {
    const [c] = await t.client<{ id: string }[]>`
      INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id, retired_at)
      VALUES ('anthropic:claude-code', ${range}::tstzrange, 'list', '{}'::jsonb, 5, ${regionId}::uuid, ${retired ? new Date().toISOString() : null}::timestamptz)
      RETURNING id::text AS id`
    for (const [unit, usd] of [['input', inputUsd], ['output', 15], ['cache-read', 0.3], ['cache-write', 3.75]] as const) {
      await t.client`INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES (${c!.id}::uuid, ${unit}, 1000000, ${usd}, 'claude-sonnet-4-6')`
    }
  }
  await addCard('[2026-08-01,2026-08-10)', 7, false)
  await addCard('[2026-09-01,2026-10-01)', 9, true)

  const [rb] = await t.db.insert(schema.region).values({ id: REGION_B, code: 'lr-b', displayName: 'LR B' }).returning()
  movedRegionId = rb!.id
  const [ob] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: movedRegionId, path: 'lrb.svc', code: 'lrb-svc', displayName: 'Svc B', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE_B,
    principalOid: 'oid-lr-dev',
    teammateId: devId,
    tool: 'claude-code',
    sessionTokenHash: 'h-lr-dev-b',
    regionId: movedRegionId,
    orgUnitId: ob!.id,
    attestationState: 'unassigned',
  })
  const [cb] = await t.client<{ id: string }[]>`
    INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id)
    VALUES ('anthropic:claude-code', '[2026-11-01,2026-12-01)'::tstzrange, 'list', '{}'::jsonb, 5, ${movedRegionId}::uuid)
    RETURNING id::text AS id`
  for (const [unit, usd] of [['input', 11], ['output', 15], ['cache-read', 0.3], ['cache-write', 3.75]] as const) {
    await t.client`INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES (${cb!.id}::uuid, ${unit}, 1000000, ${usd}, 'claude-sonnet-4-6')`
  }
  await t.client`INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id)
    VALUES ('anthropic:claude-code', '[2026-11-01,2026-12-01)'::tstzrange, 'list', '{}'::jsonb, 5, ${regionId}::uuid)`
  const [ca] = await t.client<{ id: string }[]>`
    SELECT id::text AS id FROM rate_card WHERE scope_key = 'anthropic:claude-code' AND region_id = ${regionId}::uuid AND effective = '[2026-11-01,2026-12-01)'::tstzrange`
  for (const [unit, usd] of [['input', 7], ['output', 15], ['cache-read', 0.3], ['cache-write', 3.75]] as const) {
    await t.client`INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES (${ca!.id}::uuid, ${unit}, 1000000, ${usd}, 'claude-sonnet-4-6')`
  }
  const [cbu] = await t.client<{ id: string }[]>`
    INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id, cou_id)
    VALUES ('anthropic:claude-code', '[2026-11-07,2026-11-08)'::tstzrange, 'list', '{}'::jsonb, 1, ${regionId}::uuid, ${orgUnitId}::uuid)
    RETURNING id::text AS id`
  for (const [unit, usd] of [['input', 13], ['output', 15], ['cache-read', 0.3], ['cache-write', 3.75]] as const) {
    await t.client`INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES (${cbu!.id}::uuid, ${unit}, 1000000, ${usd}, 'claude-sonnet-4-6')`
  }
  await t.db.update(schema.teammate).set({ regionId: movedRegionId, orgUnitId: ob!.id }).where(eq(schema.teammate.id, devId))

  const base = {
    instanceId: INSTANCE,
    teammateId: devId,
    regionId,
    orgUnitId,
    costOwningUnitId: orgUnitId,
    fidelityTier: 'tier-1',
    costBasis: 'measured',
    tsEvent: new Date('2026-06-01T09:10:00Z'),
  }
  const claude = (conv: string, model: string, rows: Array<[string, bigint, string, string | null]>) =>
    rows.map(([tokenType, tokens, costUsd, querySource]) => ({
      ...base,
      claudeSessionId: conv,
      tool: 'claude-code',
      model,
      tokenType,
      tokens,
      costUsd,
      querySource,
      sourceRunId: `req_${conv}`,
    }))
  await t.db.insert(schema.attributionRecord).values([
    ...claude(CLAUDE_PRICED, 'claude-sonnet-4-6', [
      ['input', 1_000_000n, '0.000000', 'repl_main_thread'],
      ['output', 100_000n, '4.500000', 'agent:custom'],
      ['cache-read', 2_000_000n, '0.000000', 'compact'],
      ['cache-write', 100_000n, '0.000000', 'away_summary'],
    ]),
    ...claude(CLAUDE_PRICED, 'claude-sonnet-4-6', [['input', 1_000n, '0.000000', 'prompt_suggestion']]).map((r) => ({ ...r, tsEvent: new Date('2026-06-01T09:10:01Z') })),
    ...claude(CLAUDE_BEFORE_CARD, 'claude-sonnet-4-6', [
      ['input', 1_000_000n, '0.000000', 'repl_main_thread'],
      ['output', 100_000n, '4.500000', 'repl_main_thread'],
    ]).map((r) => ({ ...r, tsEvent: new Date('2025-06-01T09:10:00Z') })),
    ...claude(REGION_CARD, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-08-05T09:10:00Z') })),
    ...claude(SPANS_CARD_END, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-08-09T23:30:00Z') })),
    ...claude(SPANS_CARD_END, 'claude-sonnet-4-6', [['input', 1_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-08-10T01:30:00Z') })),
    ...claude(RETIRED_CARD, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-09-05T09:10:00Z') })),
    ...claude(MOVED_SESSION, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-11-05T09:10:00Z') })),
    ...claude(SPLIT_REGIONS, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-11-06T09:10:00Z') })),
    ...claude(SPLIT_REGIONS, 'claude-sonnet-4-6', [['input', 1_000n, '0.000000', 'repl_main_thread']]).map((r) => ({
      ...r,
      instanceId: INSTANCE_B,
      regionId: movedRegionId,
      tsEvent: new Date('2026-11-06T09:20:00Z'),
    })),
    ...claude(SAME_BU_TEAMS, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-11-07T09:10:00Z') })),
    ...claude(SAME_BU_TEAMS, 'claude-sonnet-4-6', [['input', 1_000n, '0.000000', 'repl_main_thread']]).map((r) => ({
      ...r,
      orgUnitId: teamUnitId,
      tsEvent: new Date('2026-11-07T09:20:00Z'),
    })),
    ...claude(TWO_BUS, 'claude-sonnet-4-6', [['input', 1_000_000n, '0.000000', 'repl_main_thread']]).map((r) => ({ ...r, tsEvent: new Date('2026-11-08T09:10:00Z') })),
    ...claude(TWO_BUS, 'claude-sonnet-4-6', [['input', 1_000n, '0.000000', 'repl_main_thread']]).map((r) => ({
      ...r,
      orgUnitId: otherBuId,
      costOwningUnitId: otherBuId,
      tsEvent: new Date('2026-11-08T09:20:00Z'),
    })),
    ...claude(CLAUDE_NO_RATES, 'claude-unlisted-model', [
      ['input', 1_000n, '0.000000', 'repl_main_thread'],
      ['output', 500n, '1.250000', 'repl_main_thread'],
    ]),
    ...[
      ['input', 120_000n, '53.540000', '5354.000000'],
      ['output', 8_000n, '0.000000', '0.000000'],
    ].map(([tokenType, tokens, costUsd, creditQty]) => ({
      ...base,
      claudeSessionId: COPILOT,
      tool: 'copilot-cli',
      model: 'gpt-5-codex',
      tokenType: tokenType as string,
      tokens: tokens as bigint,
      costUsd: costUsd as string,
      creditQty: creditQty as string,
      fidelityTier: 'tier-2',
      costBasis: 'telemetry-only',
      sourceRunId: 'req_copilot_801',
    })),
    ...[
      ['input', 40_000n],
      ['output', 2_000n],
    ].map(([tokenType, tokens]) => ({
      ...base,
      claudeSessionId: COPILOT_NO_CREDITS,
      tool: 'copilot-cli',
      model: 'gpt-5-codex',
      tokenType: tokenType as string,
      tokens: tokens as bigint,
      costUsd: '0.000000',
      creditQty: '0.000000',
      fidelityTier: 'tier-2',
      costBasis: 'telemetry-only',
      sourceRunId: 'req_copilot_no_credits',
    })),
    {
      ...base,
      claudeSessionId: COPILOT_SUBCENT,
      tool: 'copilot-cli',
      model: 'mai-code-2-flash',
      tokenType: 'input',
      tokens: 175_857n,
      costUsd: '0.003600',
      creditQty: '0.360000',
      fidelityTier: 'tier-2',
      costBasis: 'telemetry-only',
      sourceRunId: 'req_copilot_subcent',
    },
  ])
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(session: Session, sid: string) {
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as never
}

const dev = (): Session =>
  ({ teammateId: devId, email: 'lr-dev@example.com', displayName: 'Dev', role: 'developer', regionId: movedRegionId, orgPath: 'lrb.svc' }) as Session
const get = (sid: string) => (sessionDetail as (e: never) => Promise<SessionDetail>)(ev(dev(), sid))

describe('GET /api/v1/me/sessions/:sid lane pricing reason (issue 801)', () => {
  it('a Claude Code session with lane rates is priced from the rate card and never says credits', async () => {
    const d = await get(CLAUDE_PRICED)
    expect(d.lane_pricing).toBe('rate-card')
    expect(d.lane_pricing_note).toContain('rate card')
    expect(JSON.stringify(d)).not.toContain('credits per request')
    const input = d.by_token_type.find((x) => x.token_type === 'input')!
    expect(Number(input.cost_usd)).toBeCloseTo(3.0, 1)
    expect(d.by_token_type.every((x) => x.cost_usd !== null)).toBe(true)
    expect(d.matrix.every((c) => c.cost_usd !== null)).toBe(true)
  })

  it('a Claude Code session whose model has no lane rates gets the whole-session line, not credits', async () => {
    const d = await get(CLAUDE_NO_RATES)
    expect(d.lane_pricing).toBe('whole-session')
    expect(d.lane_pricing_note).toContain('worked out for the session as a whole')
    expect(d.lane_pricing_note).not.toContain('credits')
    expect(d.by_token_type.every((x) => x.cost_usd === null)).toBe(true)
  })

  it('a session that ran before the rate card was in force is not repriced at today\'s rates', async () => {
    const d = await get(CLAUDE_BEFORE_CARD)
    expect(d.lane_pricing).toBe('whole-session')
    expect(d.by_token_type.every((x) => x.cost_usd === null)).toBe(true)
  })

  it('prices a session at its own region card, not the global one', async () => {
    const d = await get(REGION_CARD)
    expect(d.lane_pricing).toBe('rate-card')
    expect(Number(d.by_token_type.find((x) => x.token_type === 'input')!.cost_usd)).toBeCloseTo(7.0, 1)
  })

  it('a session that crosses a card change is left as a whole session', async () => {
    expect((await get(SPANS_CARD_END)).lane_pricing).toBe('whole-session')
  })

  it('a retired card never prices a session: the live global card does', async () => {
    const d = await get(RETIRED_CARD)
    expect(d.lane_pricing).toBe('rate-card')
    expect(Number(d.by_token_type.find((x) => x.token_type === 'input')!.cost_usd)).toBeCloseTo(3.0, 1)
  })

  it('after the teammate moves region, an old session is priced at its own region rate, not the new one', async () => {
    const d = await get(MOVED_SESSION)
    expect(d.lane_pricing).toBe('rate-card')
    expect(Number(d.by_token_type.find((x) => x.token_type === 'input')!.cost_usd)).toBeCloseTo(7.0, 1)
  })

  it('a session whose records span two regions is left as a whole session', async () => {
    expect((await get(SPLIT_REGIONS)).lane_pricing).toBe('whole-session')
  })

  it("a session that moves between two teams of one Business Unit keeps its rate-card lines, at that unit's own card", async () => {
    const d = await get(SAME_BU_TEAMS)
    expect(d.lane_pricing).toBe('rate-card')
    expect(Number(d.by_token_type.find((x) => x.token_type === 'input')!.cost_usd)).toBeCloseTo(13.013, 2)
  })

  it('a session whose records span two Business Units is left as a whole session', async () => {
    expect((await get(TWO_BUS)).lane_pricing).toBe('whole-session')
  })

  it('a Copilot session keeps the credits reason, sent by the server', async () => {
    const d = await get(COPILOT)
    expect(d.lane_pricing).toBe('credits')
    expect(d.lane_pricing_note).toContain('bills in credits per request')
    expect(d.by_token_type.every((x) => x.cost_usd === null)).toBe(true)
  })

  it('a Copilot session whose requests carried no credits says it is priced at the day, from the capability, not $0.00', async () => {
    const d = await get(COPILOT_NO_CREDITS)
    expect(d.cost_usd).toBe('0.00')
    expect(d.cost_note).toBe(PROVIDER_CAPABILITIES['copilot-interactive'].copy.sessionCostNote)
    expect(d.cost_note).toContain('priced at the day')
    expect(d.lane_pricing).toBe('credits')
  })

  it('a session that cost a fraction of a cent ships its cost to six places, the stored precision, not 0.00, and no day note', async () => {
    const d = await get(COPILOT_SUBCENT)
    expect(d.cost_usd).toBe('0.003600')
    expect(d.cost_note).toBeNull()
  })

  it('a session with credits, and a Claude session, carry no cost note', async () => {
    expect((await get(COPILOT)).cost_note).toBeNull()
    expect((await get(CLAUDE_PRICED)).cost_note).toBeNull()
  })

  it('ships the raw harness sources for the client to label in words', async () => {
    const d = await get(CLAUDE_PRICED)
    expect(d.by_query_source.map((q) => q.query_source).sort()).toEqual(
      ['agent:custom', 'away_summary', 'compact', 'prompt_suggestion', 'repl_main_thread'],
    )
  })
})
