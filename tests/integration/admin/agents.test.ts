// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import listHandler from '../../../server/api/v1/admin/agents/index.get'
import addHandler from '../../../server/api/v1/admin/agents/index.post'
import projectsHandler from '../../../server/api/v1/admin/agents/projects.get'
import linkHandler from '../../../server/api/v1/admin/agents/[id]/link.post'
import unlinkHandler from '../../../server/api/v1/admin/agents/[id]/unlink.post'
import removeHandler from '../../../server/api/v1/admin/agents/[id].delete'
import tagPatch from '../../../server/api/v1/admin/activity-types/[id].patch'
import type { AgentListResponse } from '../../../shared/schemas/agent-cost'

const URL_ENV = 'NUXT_AGENT_COST_EXPORT_CONTAINER_URL'

let t: TestDb
let regionA: string
let regionB: string
let adminAId: string
let adminBId: string
let platformId: string
let projA: string
let projA2: string
let projB: string
let projEnded: string
let projEndsAtMidnight: string

const FOUNDRY = '9a1e0000-0000-4000-8000-0000000000b1'
const FOUNDRY_B = '9a1e0000-0000-4000-8000-0000000000b2'
const MANUAL_B = '9a1e0000-0000-4000-8000-0000000000b3'
const MISSING = '9a1e0000-0000-4000-8000-0000000000ff'

const TODAY = new Date().toISOString().slice(0, 10)
function day(offset: number): string {
  return new Date(Date.parse(`${TODAY}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10)
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env[URL_ENV] = 'https://exports.blob.core.windows.net/costs'

  const [ra] = await t.db.insert(schema.region).values({ code: 'ag-a', displayName: 'AG A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'ag-b', displayName: 'AG B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const ou = async (rid: string, code: string) => {
    const [o] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId: rid, path: `${code}.svc`, code: `${code}-svc`, displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
      .returning()
    return o!.id
  }
  const ouA = await ou(regionA, 'aga')
  const ouB = await ou(regionB, 'agb')
  const mk = async (code: string, rid: string, unit: string, endDate?: Date) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash: `h-${code}`, displayName: `Project ${code}`, type: 'billable', regionId: rid, costOwningUnitId: unit, ...(endDate ? { endDate } : {}) })
      .returning()
    return p!.id
  }
  projA = await mk('AG-A-1', regionA, ouA)
  projA2 = await mk('AG-A-2', regionA, ouA)
  projB = await mk('AG-B-1', regionB, ouB)
  projEnded = await mk('AG-A-OLD', regionA, ouA, new Date('2020-01-01T00:00:00Z'))
  projEndsAtMidnight = await mk('AG-A-MID', regionA, ouA, new Date(`${day(-1)}T00:00:00Z`))

  const [admin] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ag-admin', email: 'ag-admin@x.test', role: 'admin', regionId: regionA, orgUnitId: ouA })
    .returning()
  adminAId = admin!.id
  const [adminB] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ag-admin-b', email: 'ag-admin-b@x.test', role: 'admin', regionId: regionB, orgUnitId: ouB })
    .returning()
  adminBId = adminB!.id
  const [platform] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ag-platform', email: 'ag-platform@x.test', role: 'platform-admin', regionId: regionA, orgUnitId: ouA })
    .returning()
  platformId = platform!.id
}, 180_000)

afterAll(async () => {
  Reflect.deleteProperty(process.env, URL_ENV)
  await stopTestDb(t)
}, 30_000)

// why(invariant): audit_event is append-only, so rows from earlier tests stay; each test reads only the audit written since it began.
let testStart = ''
beforeEach(async () => {
  const [now] = await t.client<{ now: string }[]>`SELECT clock_timestamp()::text AS now`
  testStart = now!.now
  process.env[URL_ENV] = 'https://exports.blob.core.windows.net/costs'
  await t.client`DELETE FROM agent_project_link`
  await t.client`DELETE FROM agent_cost_day`
  await t.client`DELETE FROM agent`
  await t.client`DELETE FROM agent_cost_read_status`
  await t.client`INSERT INTO agent (id, kind, foundry_resource, name, first_seen, last_seen)
                 VALUES (${FOUNDRY}::uuid, 'foundry', 'acct-one', 'triage', ${day(-20)}::date, ${day(-1)}::date)`
})

function ev(opts: { method: string; id?: string; query?: string; body?: unknown; session: Session }) {
  const url = '/x' + (opts.query ? `?${opts.query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: url,
    context: { params: opts.id ? { id: opts.id } : {} },
    node: {
      req: {
        method: opts.method,
        url,
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof linkHandler>[0]
}

const sess = (role: string, id: string, rid: string): Session =>
  ({ teammateId: id, email: `${role}@x.test`, displayName: role, role, regionId: rid, orgPath: 'aga.svc', issuedAt: new Date().toISOString() }) as Session
const adminA = () => sess('admin', adminAId, regionA)
const adminB = () => sess('admin', adminBId, regionB)
const platform = () => sess('platform-admin', platformId, regionA)

async function list(session: Session): Promise<AgentListResponse> {
  return (await listHandler(ev({ method: 'GET', session }))) as AgentListResponse
}
async function link(id: string, body: unknown, session: Session = adminA()) {
  return await linkHandler(ev({ method: 'POST', id, body, session }))
}
async function auditOf(type: string, subject: string) {
  return await t.client<{ payload: Record<string, unknown> }[]>`
    SELECT payload FROM audit_event
     WHERE event_type = ${type} AND subject_id = ${subject}::uuid AND ts_recorded >= ${testStart}::timestamptz
     ORDER BY ts_recorded`
}
async function links(agent: string) {
  return await t.client<{ project_id: string; from_day: string; to_day: string | null }[]>`
    SELECT project_id::text AS project_id, from_day::text AS from_day, to_day::text AS to_day
      FROM agent_project_link WHERE agent_id = ${agent}::uuid ORDER BY from_day`
}

describe('RBAC and the off switch', () => {
  it.each(['developer', 'manager', 'finance', 'global-finops'])('%s gets 403 on every agent route', async (role) => {
    const s = sess(role, adminAId, regionA)
    const calls: Array<() => Promise<unknown>> = [
      () => listHandler(ev({ method: 'GET', session: s })),
      () => projectsHandler(ev({ method: 'GET', session: s })),
      () => addHandler(ev({ method: 'POST', body: { name: 'x', kind: 'copilot-studio', projectId: projA }, session: s })),
      () => linkHandler(ev({ method: 'POST', id: FOUNDRY, body: { projectId: projA }, session: s })),
      () => unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: {}, session: s })),
      () => removeHandler(ev({ method: 'DELETE', id: FOUNDRY, session: s })),
    ]
    for (const c of calls) await expect(c()).rejects.toMatchObject({ statusCode: 403 })
  })

  it('every route answers 404 when the source is off, even for an admin', async () => {
    Reflect.deleteProperty(process.env, URL_ENV)
    const s = platform()
    const calls: Array<() => Promise<unknown>> = [
      () => listHandler(ev({ method: 'GET', session: s })),
      () => projectsHandler(ev({ method: 'GET', session: s })),
      () => addHandler(ev({ method: 'POST', body: { name: 'x', kind: 'copilot-studio', projectId: projA }, session: s })),
      () => linkHandler(ev({ method: 'POST', id: FOUNDRY, body: { projectId: projA }, session: s })),
      () => unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: {}, session: s })),
      () => removeHandler(ev({ method: 'DELETE', id: FOUNDRY, session: s })),
    ]
    for (const c of calls) await expect(c()).rejects.toMatchObject({ statusCode: 404 })
    expect(await links(FOUNDRY)).toEqual([])
  })
})

describe('GET list', () => {
  it('lists unlinked agents first, then by cost, with the cost so far and the read status', async () => {
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_B}::uuid, 'foundry', 'acct-two', 'billing')`
    await t.client`INSERT INTO agent_cost_day (agent_id, day, cost_usd, billing_currency, cost_billing, run_id)
                   VALUES (${FOUNDRY}::uuid, ${day(-3)}::date, 4, 'USD', 4, 'r'), (${FOUNDRY}::uuid, ${day(-2)}::date, NULL, 'EUR', 9, 'r'),
                          (${FOUNDRY_B}::uuid, ${day(-3)}::date, 50, 'USD', 50, 'r')`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY_B}::uuid, ${projA}::uuid, ${day(-10)}::date)`
    await t.client`INSERT INTO agent_cost_read_status (id, delivered_through, last_run_at, last_outcome, last_detail)
                   VALUES (1, ${day(-2)}::date, now(), 'forbidden', 'grant read on the container')`
    const out = await list(platform())
    expect(out.agents.map((a) => a.name)).toEqual(['triage', 'billing'])
    expect(out.agents[0]!.link).toBeNull()
    expect(out.agents[0]!.costToDateUsd).toBe(4)
    expect(out.agents[1]!.link).toMatchObject({ projectId: projA, projectCode: 'AG-A-1' })
    expect(out.readStatus).toMatchObject({ lastOutcome: 'forbidden', lastDetail: 'grant read on the container', deliveredThrough: day(-2) })
    expect(out.today).toBe(TODAY)
  })

  it('shows a manual agent with no cost as null, never zero', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_B}::uuid, 'copilot-studio', 'helper', ${regionA}::uuid)`
    const out = await list(platform())
    expect(out.agents.find((a) => a.id === MANUAL_B)!.costToDateUsd).toBeNull()
  })

  it('a region admin sees unlinked agents and their own region, not another region', async () => {
    await t.client`INSERT INTO agent (id, kind, foundry_resource, name) VALUES (${FOUNDRY_B}::uuid, 'foundry', 'acct-two', 'billing')`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day) VALUES (${FOUNDRY_B}::uuid, ${projB}::uuid, ${day(-10)}::date)`
    const mine = await list(adminA())
    expect(mine.agents.map((a) => a.id)).toEqual([FOUNDRY])
    const all = await list(platform())
    expect(all.agents.map((a) => a.id).sort()).toEqual([FOUNDRY, FOUNDRY_B].sort())
  })

  it('a region admin does not see another region\'s hand-entered agent, and past links count', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_B}::uuid, 'copilot-studio', 'helper', ${regionB}::uuid)`
    expect((await list(adminA())).agents.map((a) => a.id)).toEqual([FOUNDRY])
    expect((await list(adminB())).agents.map((a) => a.id).sort()).toEqual([FOUNDRY, MANUAL_B].sort())
    await link(FOUNDRY, { projectId: projB, fromDay: day(-20) }, platform())
    await unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: { fromDay: day(-5) }, session: platform() }))
    expect((await list(adminA())).agents.map((a) => a.id)).toEqual([])
    expect((await list(adminB())).agents.map((a) => a.id).sort()).toEqual([FOUNDRY, MANUAL_B].sort())
  })

  it('an agent with a link in another region, past or present, is hidden from a region admin whole; a platform admin sees every history row', async () => {
    await link(FOUNDRY, { projectId: projB, fromDay: day(-20) }, platform())
    await link(FOUNDRY, { projectId: projA, fromDay: day(-5) }, platform())
    expect((await list(adminA())).agents.find((a) => a.id === FOUNDRY)).toBeUndefined()
    const full = await list(platform())
    expect(full.agents.find((a) => a.id === FOUNDRY)!.history.map((h) => h.projectId)).toEqual([projB, projA])
  })

  it('project search offers a region admin only their own region, and a platform admin every region', async () => {
    const mine = (await projectsHandler(ev({ method: 'GET', session: adminA() }))) as { projects: { id: string }[] }
    expect(mine.projects.map((p) => p.id).sort()).toEqual([projA, projA2].sort())
    const all = (await projectsHandler(ev({ method: 'GET', session: platform() }))) as { projects: { id: string }[] }
    expect(all.projects.map((p) => p.id)).toContain(projB)
    expect(all.projects.map((p) => p.id)).not.toContain(projEnded)
    const found = (await projectsHandler(ev({ method: 'GET', query: 'q=AG-B', session: platform() }))) as { projects: { id: string }[] }
    expect(found.projects.map((p) => p.id)).toEqual([projB])
  })
})

describe('POST link and move', () => {
  it('links from the first day seen by default and audits before and after', async () => {
    const out = (await link(FOUNDRY, { projectId: projA })) as { fromDay: string }
    expect(out.fromDay).toBe(day(-20))
    expect(await links(FOUNDRY)).toEqual([{ project_id: projA, from_day: day(-20), to_day: null }])
    const [a] = await auditOf('agent-linked', FOUNDRY)
    expect(a!.payload).toMatchObject({
      before: [],
      after: { projectId: projA, fromDay: day(-20), toDay: null },
    })
  })

  it('a move from a day ends the open link the day before and audits the old link as before', async () => {
    await link(FOUNDRY, { projectId: projA })
    await link(FOUNDRY, { projectId: projA2, fromDay: day(-5) })
    expect(await links(FOUNDRY)).toEqual([
      { project_id: projA, from_day: day(-20), to_day: day(-6) },
      { project_id: projA2, from_day: day(-5), to_day: null },
    ])
    const rows = await auditOf('agent-linked', FOUNDRY)
    expect(rows[1]!.payload).toMatchObject({
      before: [{ projectId: projA, fromDay: day(-20), toDay: null }],
      after: { projectId: projA2, fromDay: day(-5), toDay: null },
    })
  })

  it('refuses a day that would erase a later link that has already begun (409), changing nothing', async () => {
    await link(FOUNDRY, { projectId: projA })
    await link(FOUNDRY, { projectId: projA2, fromDay: day(-5) })
    await expect(link(FOUNDRY, { projectId: projA, fromDay: day(-8) })).rejects.toMatchObject({ statusCode: 409 })
    expect(await links(FOUNDRY)).toHaveLength(2)
    expect(await auditOf('agent-linked', FOUNDRY)).toHaveLength(2)
  })

  it('refuses a day after today and a project that ended before the day', async () => {
    await expect(link(FOUNDRY, { projectId: projA, fromDay: day(3) })).rejects.toMatchObject({ statusCode: 422 })
    await expect(link(FOUNDRY, { projectId: projEnded, fromDay: day(-1) })).rejects.toMatchObject({ statusCode: 422 })
    await expect(link(FOUNDRY, { projectId: projA, fromDay: '2026-02-31' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it("reads a project's end as exclusive: an end at yesterday's 00:00 makes the day before it the last day a link may start", async () => {
    await expect(link(FOUNDRY, { projectId: projEndsAtMidnight, fromDay: day(-1) })).rejects.toMatchObject({ statusCode: 422 })
    await link(FOUNDRY, { projectId: projEndsAtMidnight, fromDay: day(-2) })
    expect((await links(FOUNDRY)).map((l) => l.project_id)).toEqual([projEndsAtMidnight])
  })

  it('404s for an unknown agent or project and 400s a bad body', async () => {
    await expect(link(MISSING, { projectId: projA })).rejects.toMatchObject({ statusCode: 404 })
    await expect(link(FOUNDRY, { projectId: MISSING })).rejects.toMatchObject({ statusCode: 404 })
    await expect(link(FOUNDRY, { projectId: 'nope' })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a region admin cannot link to a project in another region (403)', async () => {
    await expect(link(FOUNDRY, { projectId: projB })).rejects.toMatchObject({ statusCode: 403 })
    expect(await links(FOUNDRY)).toEqual([])
  })

  it('a region admin gets 404, not 403, for an agent linked now to another region', async () => {
    await link(FOUNDRY, { projectId: projB }, platform())
    await expect(link(FOUNDRY, { projectId: projA })).rejects.toMatchObject({ statusCode: 404 })
    await expect(unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: {}, session: adminA() }))).rejects.toMatchObject({ statusCode: 404 })
    expect(await links(FOUNDRY)).toHaveLength(1)
  })

  it('a region admin cannot link or unlink an agent whose past link was in another region (404)', async () => {
    await link(FOUNDRY, { projectId: projB, fromDay: day(-20) }, platform())
    await unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: { fromDay: day(-5) }, session: platform() }))
    expect(await links(FOUNDRY)).toEqual([{ project_id: projB, from_day: day(-20), to_day: day(-6) }])
    await expect(link(FOUNDRY, { projectId: projA, fromDay: day(-2) })).rejects.toMatchObject({ statusCode: 404 })
    await expect(unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: {}, session: adminA() }))).rejects.toMatchObject({ statusCode: 404 })
    expect(await links(FOUNDRY)).toHaveLength(1)
  })

  it('a platform admin moves an agent between regions', async () => {
    await link(FOUNDRY, { projectId: projB }, platform())
    await link(FOUNDRY, { projectId: projA, fromDay: day(-2) }, platform())
    expect((await links(FOUNDRY)).map((l) => l.project_id)).toEqual([projB, projA])
  })

  it('a region admin cannot rewrite another region\'s earlier link', async () => {
    await link(FOUNDRY, { projectId: projB, fromDay: day(-20) }, platform())
    await t.client`UPDATE agent_project_link SET to_day = ${day(-6)}::date WHERE agent_id = ${FOUNDRY}::uuid`
    await expect(link(FOUNDRY, { projectId: projA, fromDay: day(-10) })).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('POST unlink', () => {
  it('ends the link from the day and audits it', async () => {
    await link(FOUNDRY, { projectId: projA })
    await unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: { fromDay: day(-4) }, session: adminA() }))
    expect(await links(FOUNDRY)).toEqual([{ project_id: projA, from_day: day(-20), to_day: day(-5) }])
    const [a] = await auditOf('agent-unlinked', FOUNDRY)
    expect(a!.payload).toMatchObject({ before: [{ projectId: projA, toDay: null }], after: null, fromDay: day(-4) })
    const out = await list(adminA())
    expect(out.agents.find((x) => x.id === FOUNDRY)!.link).toBeNull()
  })

  it('409s an agent that has no link to end', async () => {
    await expect(unlinkHandler(ev({ method: 'POST', id: FOUNDRY, body: {}, session: adminA() }))).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('manual agents', () => {
  const add = (body: unknown, session: Session = adminA()) => addHandler(ev({ method: 'POST', body, session }))

  it('adds an agent with an open link from today, audits it, and lists it with no figure', async () => {
    const out = (await add({ name: 'HR helper', kind: 'copilot-studio', projectId: projA })) as { id: string }
    expect(await links(out.id)).toEqual([{ project_id: projA, from_day: TODAY, to_day: null }])
    const [a] = await auditOf('agent-added', out.id)
    expect(a!.payload).toMatchObject({ name: 'HR helper', kind: 'copilot-studio', before: null, after: { projectId: projA, fromDay: TODAY } })
    const row = (await list(adminA())).agents.find((x) => x.id === out.id)!
    expect(row).toMatchObject({ kind: 'copilot-studio', costToDateUsd: null, foundryResource: null })
  })

  it('refuses a Foundry kind, a duplicate, a bad name and another region\'s project', async () => {
    await expect(add({ name: 'x', kind: 'foundry', projectId: projA })).rejects.toMatchObject({ statusCode: 400 })
    await expect(add({ name: '   ', kind: 'microsoft-365', projectId: projA })).rejects.toMatchObject({ statusCode: 400 })
    await add({ name: 'Researcher', kind: 'microsoft-365', projectId: projA })
    await expect(add({ name: 'Researcher', kind: 'microsoft-365', projectId: projA2 })).rejects.toMatchObject({ statusCode: 409 })
    await expect(add({ name: 'Other', kind: 'microsoft-365', projectId: projB })).rejects.toMatchObject({ statusCode: 403 })
    await expect(add({ name: 'Other', kind: 'microsoft-365', projectId: projEnded })).rejects.toMatchObject({ statusCode: 422 })
  })

  it('refuses to remove a manual agent that has been on a project (409), keeping it, its links and its audit', async () => {
    const out = (await add({ name: 'Kept', kind: 'copilot-studio', projectId: projA })) as { id: string }
    await expect(removeHandler(ev({ method: 'DELETE', id: out.id, session: adminA() }))).rejects.toMatchObject({
      statusCode: 409,
      data: { detail: 'This agent has been on a project. End its link instead; its history stays.' },
    })
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${out.id}::uuid`).toHaveLength(1)
    await t.client`UPDATE agent_project_link SET from_day = ${day(-9)}::date, to_day = ${day(-3)}::date WHERE agent_id = ${out.id}::uuid`
    await expect(removeHandler(ev({ method: 'DELETE', id: out.id, session: adminA() }))).rejects.toMatchObject({ statusCode: 409 })
    expect(await links(out.id)).toEqual([{ project_id: projA, from_day: day(-9), to_day: day(-3) }])
    expect(await auditOf('agent-removed', out.id)).toHaveLength(0)
  })

  it('removes a manual agent that never had a link, and audits it', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_B}::uuid, 'copilot-studio', 'Never linked', ${regionA}::uuid)`
    await removeHandler(ev({ method: 'DELETE', id: MANUAL_B, session: adminA() }))
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${MANUAL_B}::uuid`).toHaveLength(0)
    const [a] = await auditOf('agent-removed', MANUAL_B)
    expect(a!.payload).toMatchObject({ name: 'Never linked', after: null, before: [] })
  })

  it('keeps names per region: another region may add the same name, and a duplicate in one region is a 409', async () => {
    const a = (await add({ name: 'Helper', kind: 'copilot-studio', projectId: projA })) as { id: string }
    const b = (await add({ name: 'helper', kind: 'copilot-studio', projectId: projB }, adminB())) as { id: string }
    expect(b.id).not.toBe(a.id)
    const regions = await t.client<{ id: string; region_id: string }[]>`SELECT id::text AS id, region_id::text AS region_id FROM agent WHERE id IN (${a.id}::uuid, ${b.id}::uuid)`
    expect(Object.fromEntries(regions.map((r) => [r.id, r.region_id]))).toEqual({ [a.id]: regionA, [b.id]: regionB })
    await expect(add({ name: 'HELPER', kind: 'copilot-studio', projectId: projA2 })).rejects.toMatchObject({ statusCode: 409 })
    expect((await list(adminA())).agents.map((x) => x.id)).not.toContain(b.id)
  })

  it('a region admin cannot remove a manual agent whose past link was on another region\'s project (404)', async () => {
    await t.client`INSERT INTO agent (id, kind, name, region_id) VALUES (${MANUAL_B}::uuid, 'copilot-studio', 'Past', ${regionA}::uuid)`
    await t.client`INSERT INTO agent_project_link (agent_id, project_id, from_day, to_day) VALUES (${MANUAL_B}::uuid, ${projB}::uuid, ${day(-9)}::date, ${day(-3)}::date)`
    await expect(removeHandler(ev({ method: 'DELETE', id: MANUAL_B, session: adminA() }))).rejects.toMatchObject({ statusCode: 404 })
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${MANUAL_B}::uuid`).toHaveLength(1)
  })

  it('cannot remove a Foundry agent (409) and 404s an unknown one', async () => {
    await expect(removeHandler(ev({ method: 'DELETE', id: FOUNDRY, session: platform() }))).rejects.toMatchObject({ statusCode: 409 })
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${FOUNDRY}::uuid`).toHaveLength(1)
    await expect(removeHandler(ev({ method: 'DELETE', id: MISSING, session: platform() }))).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a region admin cannot remove a manual agent on another region\'s project (404)', async () => {
    const out = (await add({ name: 'Theirs', kind: 'copilot-studio', projectId: projB }, platform())) as { id: string }
    await expect(removeHandler(ev({ method: 'DELETE', id: out.id, session: adminA() }))).rejects.toMatchObject({ statusCode: 404 })
    expect(await t.client`SELECT 1 FROM agent WHERE id = ${out.id}::uuid`).toHaveLength(1)
  })
})

describe('part of an agent\'s life on an activity type', () => {
  async function regionTag(label: string): Promise<string> {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO activity_type (region_id, label) VALUES (${regionA}::uuid, ${label}) RETURNING id::text AS id`
    return row!.id
  }

  it('sets, audits and clears the part', async () => {
    const id = await regionTag('prompt tuning')
    const set = (await tagPatch(ev({ method: 'PATCH', id, body: { part: 'build' }, session: adminA() }))) as { part: string | null }
    expect(set.part).toBe('build')
    const rows = await auditOf('activity-type-updated', id)
    expect(rows[0]!.payload).toMatchObject({ changed: { part: 'build' } })
    const cleared = (await tagPatch(ev({ method: 'PATCH', id, body: { part: null }, session: adminA() }))) as { part: string | null }
    expect(cleared.part).toBeNull()
  })

  it('rejects a part that is not build or support, and a region admin cannot set one on a global kind', async () => {
    const id = await regionTag('triage work')
    await expect(tagPatch(ev({ method: 'PATCH', id, body: { part: 'run' }, session: adminA() }))).rejects.toMatchObject({ statusCode: 400 })
    const [g] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM activity_type WHERE region_id IS NULL AND label = 'development'`
    await expect(tagPatch(ev({ method: 'PATCH', id: g!.id, body: { part: 'support' }, session: adminA() }))).rejects.toMatchObject({ statusCode: 403 })
  })
})
