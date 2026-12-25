// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { resolveServerClock } from '../../../shared/reports/clock'
import { resolveProjectOwnGate } from '../../../server/usage/rollup-gate'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import { tagSessionTx } from '../../../server/utils/tag-session'
import type { Session } from '../../../server/utils/auth'
import projectHandler from '../../../server/api/v1/me/projects/[code]/index.get'

type TagTx = Parameters<typeof tagSessionTx>[0]

let t: TestDb
let regionId = ''
let orgUnitId = ''
let devId = ''
let mateId = ''
let projectId = ''

const NOW = '2026-05-15T12:00:00.000Z'
const CODE = 'MG-1'
const DEV_INSTANCE = randomUUID()
const MATE_INSTANCE = randomUUID()

function ev(teammateId: string) {
  const url = `/x?month=2026-05`
  const e = {
    method: 'GET',
    path: url,
    context: { params: { code: CODE }, serverClock: resolveServerClock(new Date(NOW)) },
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
  const session = {
    teammateId,
    email: 'mg@x.test',
    displayName: 'MG',
    role: 'developer',
    regionId,
    orgPath: 'mg',
    issuedAt: NOW,
  } as unknown as Session
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof projectHandler>[0]
}

interface Member {
  teammate_id: string
  cost_usd: string
  last_event: string | null
}
type Body = Record<string, unknown> & {
  budget: { window_cost_usd: string }
  team: { members: Member[] }
}

const load = async (who = devId) => (await projectHandler(ev(who))) as unknown as Body

const figures = (b: Body) => ({
  budget: b.budget,
  lane_coverage: b.lane_coverage,
  team: b.team,
})

const gate = () =>
  resolveProjectOwnGate(t.db, NOW, projectId, [
    '2026-05-01T00:00:00.000Z',
    '2026-04-16T00:00:00.000Z',
    '2026-04-01T00:00:00.000Z',
  ])

async function withGateShut<T>(fn: () => Promise<T>): Promise<T> {
  await t.client`INSERT INTO usage_rollup_refresh (teammate_id) VALUES (${devId}::uuid), (${mateId}::uuid)
    ON CONFLICT DO NOTHING`
  try {
    expect((await gate())!.members, 'a queued refresh must leave nobody proven').toEqual([])
    return await fn()
  } finally {
    await t.client`DELETE FROM usage_rollup_refresh WHERE teammate_id IN (${devId}::uuid, ${mateId}::uuid)`
  }
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [r] = await t.db.insert(schema.region).values({ code: 'mg', displayName: 'MG' }).returning()
  regionId = r!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'mg', code: 'mg', displayName: 'MG', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = bu!.id
  const mkTeammate = async (oid: string, email: string) => {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: oid, email, regionId, orgUnitId }).returning()
    return tm!.id
  }
  devId = await mkTeammate('oid-mg-dev', 'mg.dev@x.test')
  mateId = await mkTeammate('oid-mg-mate', 'mg.mate@x.test')
  const [proj] = await t.db
    .insert(schema.project)
    .values({ code: CODE, codeHash: 'h-mg-1', displayName: 'MG One', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = proj!.id
  for (const teammateId of [devId, mateId]) {
    await t.db.insert(schema.projectAssignment).values({
      projectId,
      teammateId,
      effective: sql`'[2026-01-01, 2099-01-01)'::tstzrange`,
    })
  }
  for (const [instanceId, oid, teammateId] of [
    [DEV_INSTANCE, 'oid-mg-dev', devId],
    [MATE_INSTANCE, 'oid-mg-mate', mateId],
  ] as const) {
    await t.db.insert(schema.instanceAttestation).values({
      instanceId,
      principalOid: oid,
      teammateId,
      projectCodeHash: 'h-mg-1',
      rawProjectCode: CODE,
      tool: 'claude-code',
      sessionTokenHash: `tok-mg-${instanceId}`,
      tsStart: new Date('2026-03-01T00:00:00Z'),
      regionId,
      orgUnitId,
      costOwningUnitId: orgUnitId,
    })
  }

  const otel = (teammateId: string, at: string, cost: string, tagged: boolean, sessionId: string) =>
    t.db.insert(schema.attributionRecord).values({
      instanceId: teammateId === devId ? DEV_INSTANCE : MATE_INSTANCE,
      claudeSessionId: sessionId,
      teammateId,
      projectId: tagged ? projectId : null,
      regionId,
      orgUnitId,
      costOwningUnitId: tagged ? orgUnitId : null,
      tool: 'claude-code',
      model: 'claude-sonnet-4-6',
      tokenType: 'output',
      tokens: 1000n,
      costUsd: cost,
      fidelityTier: 'tier-1',
      costBasis: 'estimated',
      tsEvent: new Date(at),
      sourceRunId: randomUUID(),
    })
  await otel(devId, '2026-04-05T10:00:00Z', '4.000000', true, 'conv-mg-april')
  await otel(devId, '2026-05-02T09:00:00Z', '10.000000', true, 'conv-mg-early')
  await otel(devId, '2026-05-14T14:30:00Z', '11.000000', true, 'conv-mg-boundary')
  await otel(devId, '2026-05-15T09:00:00Z', '7.000000', true, 'conv-mg-now')
  await otel(devId, '2026-05-14T20:00:00Z', '3.000000', false, 'conv-mg-untagged-settled')
  await otel(devId, '2026-05-15T10:00:00Z', '2.000000', false, 'conv-mg-untagged-today')
  await otel(mateId, '2026-05-03T16:45:00Z', '5.000000', true, 'conv-mg-mate')

  await buildUsageRollup(t.db)
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'backfill-complete', now()::text),
           ('usage-rollup', 'wide-through', ${NOW.slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

describe('My project reads proven members\' settled days from the rollup (issue 768)', () => {
  it('the gate proves both members over the page\'s span', async () => {
    const g = await gate()
    expect(g, 'coverage must be open, or the comparisons below compare live with live').not.toBeNull()
    expect([...g!.members].sort()).toEqual([devId, mateId].sort())
    expect(g!.settledThrough).toBe('2026-05-14')
    expect(g!.spanStart).toBe('2026-04-01')
  })

  it('every figure equals the all-live read, and the latest instant of a settled-day member is exact', async () => {
    const open = await load()
    expect(Number(open.budget.window_cost_usd)).toBeCloseTo(10 + 11 + 7 + 5, 6)
    const mate = open.team.members.find((m) => m.teammate_id === mateId)
    expect(mate, 'mate is a member line').toBeDefined()
    expect(Date.parse(mate!.last_event!)).toBe(Date.parse('2026-05-03T16:45:00Z'))
    const shut = await withGateShut(() => load())
    expect(figures(open)).toEqual(figures(shut))
  })

  it('settled days come from the rollup, today live (a sentinel moves only the open-gate read)', async () => {
    const before = await load()
    const [cell] = await t.client<{ id: string }[]>`
      SELECT id::text AS id FROM usage_rollup_daily
       WHERE teammate_id = ${devId}::uuid AND project_id = ${projectId}::uuid
         AND basis <> 'assigned' AND day = '2026-05-14' LIMIT 1`
    expect(cell, 'the boundary day must hold dev\'s own cell').toBeDefined()
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1000 WHERE id = ${cell!.id}::uuid`
    try {
      const open = await load()
      expect(Number(open.budget.window_cost_usd) - Number(before.budget.window_cost_usd)).toBeCloseTo(1000, 6)
      const shut = await withGateShut(() => load())
      expect(Number(shut.budget.window_cost_usd)).toBeCloseTo(Number(before.budget.window_cost_usd), 6)
    } finally {
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd - 1000 WHERE id = ${cell!.id}::uuid`
    }
  })

  it('a session tagged from the untagged list shows on the next load, for today and a settled day (PO check 1)', async () => {
    const before = await load()
    for (const conv of ['conv-mg-untagged-settled', 'conv-mg-untagged-today']) {
      await t.db.transaction((tx) =>
        tagSessionTx(
          tx as unknown as TagTx,
          devId,
          conv,
          { setProject: true, projectVal: projectId, setActivity: false, activityVal: null },
          { actorSystem: 'test' },
        ),
      )
    }
    const after = await load()
    expect(Number(after.budget.window_cost_usd) - Number(before.budget.window_cost_usd)).toBeCloseTo(3 + 2, 6)
    const dev = (b: Body) => Number(b.team.members.find((m) => m.teammate_id === devId)!.cost_usd)
    expect(dev(after) - dev(before)).toBeCloseTo(5, 2)
  })

  it('a member the gate cannot prove is read live, and the total still matches the members\' rows (PO check 2)', async () => {
    const g = await gate()
    expect(g!.members, 'dev reads live until the worker takes the tag').not.toContain(devId)
    expect(g!.members, 'mate is still proven').toContain(mateId)
    const mixed = await load()
    const sumMembers = mixed.team.members.reduce((a, m) => a + Number(m.cost_usd), 0)
    expect(sumMembers).toBeCloseTo(Number(mixed.budget.window_cost_usd), 2)
    expect(Number(mixed.budget.window_cost_usd)).toBeCloseTo(10 + 11 + 7 + 5 + 3 + 2, 6)
    const shut = await withGateShut(() => load())
    expect(figures(mixed)).toEqual(figures(shut))
  })

  it('a member with a write recorded after the rollup stamped their day is not proven', async () => {
    await t.client`INSERT INTO usage_rollup_slice (day, tool, rebuilt_at, sessions_at)
      SELECT g.d::date, '', now(), now() FROM generate_series('2026-04-01'::date, '2026-05-14'::date, interval '1 day') g(d)
      ON CONFLICT (day, tool) DO UPDATE SET rebuilt_at = EXCLUDED.rebuilt_at, sessions_at = EXCLUDED.sessions_at`
    expect((await gate())!.members).toContain(mateId)
    await t.client`INSERT INTO attribution_record
        (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model,
         token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, source_run_id)
      VALUES (${MATE_INSTANCE}::uuid, 'conv-mg-late', ${mateId}::uuid, ${projectId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              ${orgUnitId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'output', 1000, 1, 'tier-1', 'estimated',
              '2026-05-10T11:00:00Z'::timestamptz, gen_random_uuid())`
    try {
      expect((await gate())!.members).not.toContain(mateId)
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'conv-mg-late'`
    }
  })
})

describe('the viewer block names the manager', () => {
  type Viewer = { viewer: { role: string; manager_name: string | null } }

  it('names the first current manager by name, and nobody when there is none', async () => {
    expect(((await load()) as unknown as Viewer).viewer).toMatchObject({ role: 'member', manager_name: null })
    await t.client`UPDATE teammate SET display_name = 'Zed Manager' WHERE id = ${mateId}::uuid`
    await t.client`UPDATE project_assignment SET role = 'manager' WHERE project_id = ${projectId}::uuid AND teammate_id = ${mateId}::uuid`
    try {
      expect(((await load()) as unknown as Viewer).viewer).toMatchObject({ role: 'member', manager_name: 'Zed Manager' })
      expect(((await load(mateId)) as unknown as Viewer).viewer).toMatchObject({ role: 'manager', manager_name: 'Zed Manager' })
    } finally {
      await t.client`UPDATE project_assignment SET role = 'member' WHERE project_id = ${projectId}::uuid AND teammate_id = ${mateId}::uuid`
    }
  })
})
