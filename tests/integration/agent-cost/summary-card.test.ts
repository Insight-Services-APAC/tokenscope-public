// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import summaryHandler from '../../../server/api/v1/me/projects/summary.get'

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

type Card = {
  code: string
  mtd_cost_usd: string
  agent_incomplete?: true
  filling_estimate_usd?: string
  agent_still_filling?: string[]
  spark: { day: string; cost_usd: string }[]
}
const card = async () => {
  const r = await (summaryHandler as (e: never) => Promise<{ projects: Card[] }>)(ev(''))
  return r.projects.find((c) => c.code === 'MP-1')!
}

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

const MANUAL = U(0xc2)

describe('the My projects card and agent run cost', () => {
  it('off: none of the agent fields appear, even with an agent linked and cost imported', async () => {
    await costDay('2026-08-05', 40)
    await status('2026-08-08')
    const c = await card()
    expect(c).not.toHaveProperty('agent_incomplete')
    expect(c).not.toHaveProperty('filling_estimate_usd')
    expect(c).not.toHaveProperty('agent_still_filling')
    expect(c.spark.find((d) => d.day === '2026-08-05')?.cost_usd).toBe('100.00')
  })

  it('on and complete: no agent field appears', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const c = await card()
    expect(c.mtd_cost_usd).toBe('140.00')
    expect(c).not.toHaveProperty('agent_incomplete')
    expect(c).not.toHaveProperty('filling_estimate_usd')
    expect(c).not.toHaveProperty('agent_still_filling')
    expect(c.spark.find((d) => d.day === '2026-08-05')?.cost_usd).toBe('140.0000')
  })

  it('on with a linked manual agent: the card says the agent total is incomplete', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL}::uuid, 'copilot-studio', 'Helper', ${regionId}::uuid)`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${MANUAL}::uuid, ${proj}::uuid, '2026-07-01'::date)`
    await costDay('2026-08-05', 40)
    await status('2026-08-10')
    const c = await card()
    expect(c.agent_incomplete).toBe(true)
  })

  it('on with undelivered days: the card carries the filling days and the estimate, not zeroes', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON
    await costDay('2026-08-05', 40)
    await status('2026-08-08')
    const c = await card()
    expect(c.agent_still_filling).toEqual(['2026-08-09', '2026-08-10'])
    expect(c.filling_estimate_usd).toBe('10.00')
    expect(c).not.toHaveProperty('agent_incomplete')
  })
})
