// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import type { ProjectCostFeed } from '../../../shared/system-access/types'
import feedHandler from '../../../server/api/v1/feed/project-costs.get'
import createHandler from '../../../server/api/v1/admin/system-clients/index.post'

let t: TestDb
let regionId = ''
let adminId = ''
let withDays = ''
let manualOnly = ''
let agentOnly = ''
let token = ''

const CLOCK = '2026-06-10T12:00:00.000Z'
const WINDOW = 'from=2026-05-01&to=2026-06-01'
const ON_URL = 'https://agentcost.blob.core.windows.net/exports'
const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000f1'
const FOUNDRY_TWO = '9a1e0000-0000-4000-8000-0000000000f2'
const MANUAL = '9a1e0000-0000-4000-8000-0000000000f3'

function rawEvent(opts: {
  method: string
  path: string
  headers?: Record<string, string>
  body?: unknown
}) {
  const resHeaders: Record<string, unknown> = {}
  const e = {
    method: opts.method,
    path: opts.path,
    context: { params: {}, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: {
        method: opts.method,
        url: opts.path,
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return {
            host: 'localhost:3450',
            'content-type': 'application/json',
            ...(opts.headers ?? {}),
          }
        },
      },
      res: {
        statusCode: 200,
        getHeader: (k: string) => resHeaders[k.toLowerCase()],
        setHeader: (k: string, v: unknown) => {
          resHeaders[k.toLowerCase()] = v
        },
        removeHeader: (k: string) => {
          resHeaders[k.toLowerCase()] = undefined
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  return e as unknown as Parameters<typeof feedHandler>[0]
}

const callFeed = (query = WINDOW) =>
  feedHandler(
    rawEvent({ method: 'GET', path: `/x?${query}`, headers: { authorization: `Bearer ${token}` } }),
  ) as unknown as Promise<ProjectCostFeed>

async function cost(agent: string, day: string, usd: number | null) {
  await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id) VALUES (${agent}::uuid, ${day}::date, ${usd}, ${usd === null ? 'EUR' : 'USD'}, ${usd ?? 1}, 'r')`
}
async function link(agent: string, project: string, from: string, to: string | null = null) {
  await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${agent}::uuid, ${project}::uuid, ${from}::date, ${to}::date)`
}
async function clearAgents() {
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
}
async function seedAgents() {
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name, region_id) VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage', NULL), (${FOUNDRY_TWO}::uuid, 'foundry', 'acct-two', 'router', NULL), (${MANUAL}::uuid, 'microsoft-365', null, 'helper', (SELECT id FROM region LIMIT 1))`
  await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, first_tagged_day) VALUES (1, '2026-05-20', '2026-05-01')`
  await cost(FOUNDRY, '2026-05-05', 99)
  await cost(FOUNDRY, '2026-05-06', 10)
  await cost(FOUNDRY, '2026-05-07', null)
  await cost(FOUNDRY, '2026-05-08', 5)
  await link(FOUNDRY, withDays, '2026-05-06')
  await cost(FOUNDRY_TWO, '2026-05-10', 2.5)
  await link(FOUNDRY_TWO, agentOnly, '2026-05-01')
  await link(MANUAL, manualOnly, '2026-05-01')
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'feed-test-hmac-key-padded-well-beyond-32-chars'
  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'fag', displayName: 'Feed agent' })
    .returning()
  regionId = r!.id
  const [u] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'fag',
      code: 'fag',
      displayName: 'fag',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  const [a] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-fag-admin',
      email: 'admin@fag.test',
      displayName: 'admin',
      role: 'platform-admin',
      regionId,
      orgUnitId: u!.id,
      isActive: true,
    })
    .returning()
  adminId = a!.id
  const [p] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-fag-alice',
      email: 'alice@fag.test',
      displayName: 'alice',
      role: 'developer',
      regionId,
      orgUnitId: u!.id,
      isActive: true,
    })
    .returning()
  const proj = async (code: string) => {
    const [x] = await t.db
      .insert(schema.project)
      .values({
        code,
        codeHash: `h-${code}`,
        displayName: code,
        type: 'billable',
        regionId,
        costOwningUnitId: u!.id,
      })
      .returning()
    return x!.id
  }
  withDays = await proj('FAG-1')
  manualOnly = await proj('FAG-2')
  agentOnly = await proj('FAG-3')
  await t.db.insert(schema.actualSpend).values({
    teammateId: p!.id,
    date: '2026-05-06',
    tool: 'claude-code',
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd: '40.000000',
    chargebackExempt: false,
  })
  const session = {
    teammateId: adminId,
    email: 'x@x.test',
    displayName: 'X',
    role: 'platform-admin',
    regionId,
    orgPath: 'fag',
    issuedAt: new Date().toISOString(),
  } as unknown as Session
  const ev = rawEvent({
    method: 'POST',
    path: '/x',
    headers: { origin: 'http://localhost:3450' },
    body: { name: 'Feed agent', scope_kind: 'regions', region_ids: [regionId] },
  })
  injectTestSession(ev, session)
  token = ((await createHandler(ev)) as unknown as { token: string }).token
}, 180_000)

afterAll(async () => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
  await stopTestDb(t)
}, 30_000)

afterEach(async () => {
  delete process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL
  // why(invariant): every test makes several feed calls on the one client, and the per-minute limit would refuse the later tests (429); the counter is not what these tests are about.
  await t.client`DELETE FROM system_client_rate`
  await clearAgents()
})

describe('the project cost feed and agent run cost', () => {
  it('off: the response is byte-identical to one with no agent data, and no agent table is read', async () => {
    const before = JSON.stringify({ ...(await callFeed()), as_of: '' })
    await seedAgents()
    await t.client`ALTER TABLE agent_project_link RENAME TO agent_project_link_hidden`
    try {
      const after = JSON.stringify({ ...(await callFeed()), as_of: '' })
      expect(after).toBe(before)
      expect(after).not.toContain('agent_cost')
    } finally {
      await t.client`ALTER TABLE agent_project_link_hidden RENAME TO agent_project_link`
    }
  })

  it('on: agent rows by day from the link start, beside the days and out of every total', async () => {
    await seedAgents()
    // why(invariant): one attributed day on FAG-1, removed after this test, so the comparison below proves turning agent cost on leaves a project's own days exactly as they were.
    const instanceId = randomUUID()
    const [who] = await t.client`SELECT org_unit_id FROM teammate WHERE id = ${adminId}`
    const unitId = who!.org_unit_id as string
    await t.db.insert(schema.instanceAttestation).values({
      instanceId,
      principalOid: `oid-${instanceId}`,
      teammateId: adminId,
      projectCodeHash: 'h-FAG-1',
      rawProjectCode: 'FAG-1',
      tool: 'claude-code',
      tsStart: new Date('2026-05-06T00:00:00.000Z'),
      regionId,
      orgUnitId: unitId,
      costOwningUnitId: unitId,
    })
    await t.db.insert(schema.attributionRecord).values({
      instanceId,
      teammateId: adminId,
      projectId: withDays,
      regionId,
      orgUnitId: unitId,
      costOwningUnitId: unitId,
      tool: 'claude-code',
      model: 'opus',
      tokenType: 'output',
      tokens: 1000n,
      costUsd: '12.000000',
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      billingLane: 'provider-billed',
      activity: null,
      tsEvent: new Date('2026-05-06T10:00:00.000Z'),
    })
    try {
      const off = await callFeed()
      process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
      const on = await callFeed()
      const p = on.projects.find((x) => x.code === 'FAG-1')!
      expect(p.agent_cost!.rows).toEqual([
        {
          day: '2026-05-06',
          kind: 'agent-run-cost',
          agent: 'triage',
          foundry_resource: 'acct-one',
          kind_of_work: null,
          cost_usd: '10.000000',
          incomplete: false,
        },
        {
          day: '2026-05-07',
          kind: 'agent-run-cost',
          agent: 'triage',
          foundry_resource: 'acct-one',
          kind_of_work: null,
          cost_usd: null,
          incomplete: true,
        },
        {
          day: '2026-05-08',
          kind: 'agent-run-cost',
          agent: 'triage',
          foundry_resource: 'acct-one',
          kind_of_work: null,
          cost_usd: '5.000000',
          incomplete: false,
        },
      ])
      const offDays = off.projects.find((x) => x.code === 'FAG-1')!.days
      expect(offDays.length).toBeGreaterThan(0)
      expect(p.days).toEqual(offDays)
      expect(JSON.stringify(p.days)).not.toContain('triage')
      expect(on.not_on_a_project).toEqual(off.not_on_a_project)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE instance_id = ${instanceId}`
      await t.client`DELETE FROM instance_attestation WHERE instance_id = ${instanceId}`
    }
  })

  it('a day with no USD figure is incomplete and named, never zero', async () => {
    await seedAgents()
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const p = (await callFeed()).projects.find((x) => x.code === 'FAG-1')!
    expect(p.agent_cost!.incomplete).toContainEqual({ reason: 'not-usd', detail: { days: 1 } })
    expect(p.agent_cost!.rows.some((r) => r.cost_usd === '0.000000')).toBe(false)
  })

  it('days after the delivered day are incomplete, with no zero rows', async () => {
    await seedAgents()
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const p = (await callFeed()).projects.find((x) => x.code === 'FAG-1')!
    expect(p.agent_cost!.incomplete).toContainEqual({
      reason: 'not-delivered',
      detail: { days: 11, fromDay: '2026-05-21', toDay: '2026-05-31' },
    })
    expect(p.agent_cost!.rows.map((r) => r.day)).not.toContain('2026-05-25')
  })

  it('a manual agent gives no rows and the incomplete reason; a project with only agent cost still appears', async () => {
    await seedAgents()
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const on = await callFeed()
    const manual = on.projects.find((x) => x.code === 'FAG-2')!
    expect(manual.days).toEqual([])
    expect(manual.agent_cost).toEqual({
      rows: [],
      incomplete: [
        { reason: 'manual-agent', detail: { agents: [{ name: 'helper', kind: 'microsoft-365' }] } },
      ],
    })
    const only = on.projects.find((x) => x.code === 'FAG-3')!
    expect(only.days).toEqual([])
    expect(only.agent_cost!.rows.map((r) => [r.agent, r.day, r.cost_usd])).toEqual([
      ['router', '2026-05-10', '2.500000'],
    ])
  })

  it('a project with no linked agent has no agent_cost key, with the source on', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const body = await callFeed()
    expect(JSON.stringify(body)).not.toContain('agent_cost')
  })

  it('a historical window is judged against the real settled day, so a long-late day is not "still filling"', async () => {
    await seedAgents()
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const p = (await callFeed()).projects.find((x) => x.code === 'FAG-1')!
    expect(p.agent_cost_coverage).toEqual({
      delivered_through: '2026-05-20',
      still_filling_days: [],
      incomplete: true,
    })
    expect(p.agent_cost!.incomplete).toContainEqual({
      reason: 'not-delivered',
      detail: { days: 11, fromDay: '2026-05-21', toDay: '2026-05-31' },
    })
  })

  it('carries coverage for a linked agent with no rows yet: delivered day, filling days, and complete', async () => {
    await seedAgents()
    await t.client`UPDATE agent_cost_read_status SET delivered_through = '2026-06-07'`
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const only = (await callFeed('from=2026-06-01&to=2026-06-10')).projects.find(
      (x) => x.code === 'FAG-3',
    )!
    expect(only.days).toEqual([])
    expect(only.agent_cost).toBeUndefined()
    expect(only.agent_cost_coverage).toEqual({
      delivered_through: '2026-06-07',
      still_filling_days: ['2026-06-08', '2026-06-09'],
      incomplete: false,
    })
  })

  it('a manual agent linked today still shows coverage as incomplete', async () => {
    await seedAgents()
    await t.client`DELETE FROM agent_project_link WHERE agent_id = ${MANUAL}::uuid`
    await link(MANUAL, manualOnly, '2026-06-09')
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const p = (await callFeed('from=2026-06-01&to=2026-06-10')).projects.find(
      (x) => x.code === 'FAG-2',
    )!
    expect(p.agent_cost_coverage!.incomplete).toBe(true)
    expect(p.agent_cost!.incomplete).toEqual([
      { reason: 'manual-agent', detail: { agents: [{ name: 'helper', kind: 'microsoft-365' }] } },
    ])
  })

  it('a project with no linked agent has no coverage key either', async () => {
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    expect(JSON.stringify(await callFeed())).not.toContain('agent_cost_coverage')
  })

  it('does not read days after the last settled day', async () => {
    await seedAgents()
    await cost(FOUNDRY, '2026-06-09', 3)
    await cost(FOUNDRY, '2026-06-10', 4)
    process.env.NUXT_AGENT_COST_EXPORT_CONTAINER_URL = ON_URL
    const p = (await callFeed('from=2026-06-01&to=2026-06-12')).projects.find(
      (x) => x.code === 'FAG-1',
    )!
    expect(p.agent_cost!.rows.map((r) => r.day)).toEqual(['2026-06-09'])
  })
})
