// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import projectPage from '../../../server/api/v1/me/projects/[code]/index.get'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const FOUNDRY = U(0xc1)
const NOW = '2026-08-11T12:00:00.000Z'
const ON = 'https://acct.blob.core.windows.net/exports'
const INSTANCE = randomUUID()

let t: TestDb
let regionId = ''
let unitId = ''
let dev = ''
let proj = ''

const sess = (): Session =>
  ({ teammateId: dev, email: 'mp@x.test', displayName: 'MP', role: 'developer', regionId, orgPath: 'mpg', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(query = 'month=2026-08') {
  const url = '/x?' + query
  const headers: Record<string, unknown> = {}
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code: 'MP-1' }, serverClock: resolveServerClock(new Date(NOW)) },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', origin: 'http://localhost:3450' } },
      res: {
        statusCode: 200,
        getHeader: (k: string) => headers[k.toLowerCase()],
        setHeader: (k: string, v: unknown) => { headers[k.toLowerCase()] = v },
        removeHeader: (k: string) => { headers[k.toLowerCase()] = undefined },
        appendHeader() {},
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as never, sess())
  return e as never
}

type Page = {
  budget: { window_cost_usd: string; agent_cost_usd?: string }
  agent?: { cost_usd: string; daily: { day: string; cost_usd: string }[]; still_filling: string[]; filling_estimate_usd: string }
  hero: { deltas: { spend_pct: number | null; burn_pct: number | null; compare_days?: number | null } }
}
const page = () => (projectPage as (e: never) => Promise<Page>)(ev())

const people = (at: string, usd: string) =>
  t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE, claudeSessionId: `conv-${randomUUID().slice(0, 8)}`, teammateId: dev, projectId: proj, regionId,
    orgUnitId: unitId, costOwningUnitId: unitId, tool: 'claude-code', model: 'claude-fable-5', tokenType: 'output', tokens: 1000n,
    costUsd: usd, fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: new Date(at), sourceRunId: randomUUID(), activity: 'development',
  })
const status = (through: string) =>
  t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, ${through}::date, '2026-07-01')
           ON CONFLICT (id) DO UPDATE SET delivered_through = EXCLUDED.delivered_through`
const costDay = (d: string, usd: number) =>
  t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${FOUNDRY}::uuid, ${d}::date, ${usd}, 'USD', ${usd}, 'r')`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const c = t.client
  const [r] = await c<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('mpg', 'MPG') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await c<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mpg', 'mpg', 'MPG', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  dev = U(0x21)
  await c`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
    VALUES (${dev}::uuid, 'oid-mp', 'mp@x.test', 'MP', ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  const [p] = await c<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at)
    VALUES ('MP-1', 'h-MP-1', 'MP name', 'billable', ${regionId}::uuid, ${unitId}::uuid, '2026-03-01T08:00:00Z') RETURNING id::text AS id`
  proj = p!.id
  await t.db.insert(schema.projectAssignment).values({ projectId: proj, teammateId: dev, effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange` })
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE, principalOid: 'oid-mp', teammateId: dev, projectCodeHash: 'h-MP-1', rawProjectCode: 'MP-1', tool: 'claude-code',
    sessionTokenHash: `tok-${INSTANCE}`, tsStart: new Date('2026-05-01T00:00:00Z'), regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  await people('2026-07-02T10:00:00Z', '100.000000')
  await people('2026-08-05T10:00:00Z', '100.000000')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage')`
  await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY}::uuid, ${proj}::uuid, '2026-07-01'::date)`
})

afterEach(() => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
})

describe('one comparison on the project page (issue 985)', () => {
  it('a one-member project: the spend tile and the team table give the same change, and no mover sentence', async () => {
    await people('2026-08-08T10:00:00Z', '50.000000')
    try {
      const p = (await page()) as Page & { team: { change?: { members: Record<string, { change_pct: number | null }>; mover_sentence: string | null } } }
      expect(p.hero.deltas.spend_pct).toBe(0.5)
      expect(p.team.change!.members[dev]!.change_pct).toBe(50)
      expect(p.team.change!.mover_sentence).toBeNull()
    } finally {
      await t.client`DELETE FROM attribution_record WHERE ts_event = '2026-08-08T10:00:00Z'::timestamptz`
    }
  })

  it('sub-cent spend: the settled side is read exactly, not the total less the still-filling day rounded to cents', async () => {
    await people('2026-07-06T10:00:00Z', '0.001000')
    await people('2026-08-06T10:00:00Z', '0.001000')
    await people('2026-08-11T09:00:00Z', '0.006000')
    try {
      const p = await page()
      expect(p.hero.deltas.compare_days).toBe(10)
      expect(p.hero.deltas.spend_pct).toBe(0)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE ts_event IN ('2026-07-06T10:00:00Z'::timestamptz, '2026-08-06T10:00:00Z'::timestamptz, '2026-08-11T09:00:00Z'::timestamptz)`
    }
  })
})

describe('the member project page and agent run cost', () => {
  it('off: no agent field appears, even with an agent linked and cost imported', async () => {
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const p = await page()
    expect(p.budget.window_cost_usd).toBe('100.00')
    expect(p.budget).not.toHaveProperty('agent_cost_usd')
    expect(p).not.toHaveProperty('agent')
  })

  it('on: the agent part rides beside the budget total, with its daily line', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const p = await page()
    expect(p.budget.window_cost_usd).toBe('140.00')
    expect(p.budget.agent_cost_usd).toBe('40.00')
    expect(p.agent).toEqual({ cost_usd: '40.00', daily: [{ day: '2026-08-05', cost_usd: '40.0000' }], still_filling: [], filling_estimate_usd: '0.00' })
  })

  it('on: undelivered recent days are reported as still filling, with the outlook estimate', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-08-05', 40)
    await status('2026-08-08')
    const p = await page()
    expect(p.agent!.still_filling).toEqual(['2026-08-09', '2026-08-10'])
    expect(p.agent!.filling_estimate_usd).toBe('10.00')
  })

  it('on: unchanged people spend plus rising agent cost is a positive month-on-month change', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const p = await page()
    expect(p.hero.deltas.spend_pct).toBe(0.4)
  })

  it('on: last month agent cost is part of the earlier side of the comparison', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-07-03', 50)
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const p = await page()
    expect(p.hero.deltas.spend_pct).toBe(Number(((140 - 150) / 150).toFixed(4)))
  })

  it('on: agent cost after the last people event is not a growth on one side only', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-07-09', 40)
    await costDay('2026-08-09', 40)
    await status('2026-08-10')
    const p = await page()
    expect(p.hero.deltas.spend_pct).toBe(0)
    expect(p.hero.deltas.burn_pct).toBe(0)
  })

  it('on: both sides cover the same settled days, so agent cost on any of them counts (issue 985)', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-07-03', 100)
    await costDay('2026-08-05', 100)
    await costDay('2026-08-09', 500)
    await status('2026-08-10')
    const p = await page()
    expect(p.hero.deltas.spend_pct).toBe(Number(((100 + 100 + 500 - 200) / 200).toFixed(4)))
    expect(p.hero.deltas.compare_days).toBe(10)
  })

  it('on: settled days after the last people event count on both sides, the still-filling day on neither (issue 985)', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-07-08', 50)
    await costDay('2026-08-08', 100)
    await costDay('2026-07-11', 300)
    await costDay('2026-08-11', 300)
    await status('2026-08-11')
    const p = await page()
    expect(p.hero.deltas.spend_pct).toBe(Number(((200 - 150) / 150).toFixed(4)))
  })
})
