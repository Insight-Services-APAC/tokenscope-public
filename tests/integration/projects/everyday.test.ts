// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import { completeOneProjectSpend } from '../../../server/usage/complete-spend'
import { CLOSE_OUT_CSV_HEADER, type ProjectCloseOutResponse } from '../../../shared/schemas/project-close-out'
import projectPage from '../../../server/api/v1/me/projects/[code]/index.get'
import askPost from '../../../server/api/v1/me/projects/[code]/team/ask.post'
import closeOutGet from '../../../server/api/v1/me/projects/[code]/close-out/index.get'
import closeOutCsv from '../../../server/api/v1/me/projects/[code]/close-out/export.get'
import statementGet from '../../../server/api/v1/me/projects/[code]/statement/index.get'
import statementCsv from '../../../server/api/v1/me/projects/[code]/statement/export.get'

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const MGR = U(1)
const DEV = U(2)
const MATE = U(3)
const OWNER = U(4)
const OUTSIDER = U(5)
const NOW = '2026-08-11T12:00:00Z'
const INSTANCE = randomUUID()

let t: TestDb
let regionId = ''
let unitId = ''
let running = ''
let runningId = ''
let ended = ''
let endedId = ''

const sessionOf = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: `Name ${id.slice(-2)}`, role: 'developer', regionId, orgPath: 'bra', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(method: 'GET' | 'POST', who: string, code: string, opts: { query?: Record<string, string>; body?: unknown } = {}): H3Event {
  const e = routeEvent({ method, session: sessionOf(who), params: { code }, ...(opts.query ? { query: opts.query } : {}), ...(opts.body ? { body: opts.body } : {}) })
  e.context.serverClock = resolveServerClock(new Date(NOW))
  return e
}

async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 500
  }
}

async function mkProject(code: string, createdAt: string, endDate: string | null): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at, end_date, wbs_code)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, ${createdAt}::timestamptz, ${endDate}::timestamptz, 'WBS-1')
    RETURNING id::text AS id`
  return p!.id
}

async function assign(projectId: string, teammateId: string, role: 'manager' | 'member') {
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${projectId}::uuid, ${teammateId}::uuid, '[2026-01-01T00:00:00Z,)', ${role})`
}

async function spend(projectId: string, who: string, at: string, usd: string, activity: string | null) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `conv-${randomUUID().slice(0, 8)}`,
    teammateId: who,
    projectId,
    regionId,
    orgUnitId: unitId,
    costOwningUnitId: unitId,
    tool: 'claude-code',
    model: 'claude-fable-5',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: usd,
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    tsEvent: new Date(at),
    sourceRunId: randomUUID(),
    activity,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('evd', 'EVD') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'evd', 'default', 'EVD', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const id of [MGR, DEV, MATE, OWNER, OUTSIDER]) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${'Name ' + id.slice(-2)}, ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  }
  await t.client`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${unitId}::uuid, ${OWNER}::uuid)`

  running = 'EVD-RUN'
  runningId = await mkProject(running, '2026-06-01T08:00:00Z', null)
  ended = 'EVD-ENDED'
  endedId = await mkProject(ended, '2026-05-01T08:00:00Z', '2026-06-30T00:00:00Z')
  for (const p of [runningId, endedId]) {
    await assign(p, MGR, 'manager')
    await assign(p, DEV, 'member')
    await assign(p, MATE, 'member')
  }

  // why(invariant): attribution_record.instance_id references instance_attestation.
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: 'oid-' + DEV,
    teammateId: DEV,
    tool: 'claude-code',
    sessionTokenHash: 'h-evd-dev',
    regionId,
    orgUnitId: unitId,
    attestationState: 'unassigned',
  })

  // why(invariant): first 10 days of July against first 10 days of August; the 11th of August is today, still filling
  await spend(runningId, DEV, '2026-07-05T10:00:00Z', '100.000000', 'Feature work')
  await spend(runningId, MATE, '2026-07-06T10:00:00Z', '100.000000', 'Feature work')
  await spend(runningId, DEV, '2026-08-03T10:00:00Z', '400.000000', 'Feature work')
  await spend(runningId, MATE, '2026-08-10T10:00:00Z', '100.000000', 'Feature work')
  await spend(runningId, DEV, '2026-08-11T09:00:00Z', '999.000000', 'Feature work')

  await spend(endedId, DEV, '2026-05-20T10:00:00Z', '300.000000', 'Feature work')
  await spend(endedId, MATE, '2026-06-10T10:00:00Z', '120.000000', null)
  await spend(endedId, DEV, '2026-07-15T10:00:00Z', '777.000000', 'Feature work')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

interface TeamBlock {
  members: { teammate_id: string }[]
  change?: {
    label: string
    mover_sentence: string | null
    mover_teammate_id: string | null
    can_ask?: boolean
    members: Record<string, { previous_usd: string; current_usd: string; change_pct: number | null; change_usd: string | null; incomplete?: true }>
  }
}
const page = async (who: string, code: string) =>
  (await (projectPage as (e: never) => Promise<{ team: TeamBlock }>)(ev('GET', who, code, { query: { month: '2026-08' } as Record<string, string> }) as never)).team

describe('project team table: change against last month', () => {
  it('compares the same settled days of both months and leaves the still-filling day out', async () => {
    const team = await page(DEV, running)
    const change = team.change!
    expect(change.label).toBe('vs last month')
    expect(change.members[DEV]).toMatchObject({ previous_usd: '100.00', current_usd: '400.00', change_pct: 300 })
    expect(change.members[MATE]).toMatchObject({ previous_usd: '100.00', current_usd: '100.00', change_pct: 0 })
  })

  it('names the largest mover only when one member is over half of a rise of 10% or more', async () => {
    const team = await page(DEV, running)
    expect(team.change!.mover_teammate_id).toBe(DEV)
    expect(team.change!.mover_sentence).toMatch(/accounts for 100% of the 150% rise against the first \d+ settled days? of last month/)
  })

  it('shows a plain member the figures but no way to ask, and a manager the way to ask', async () => {
    expect((await page(DEV, running)).change!.can_ask).toBe(false)
    expect((await page(MGR, running)).change!.can_ask).toBe(true)
  })

  it('shows a unit owner who is not a member no per-person figures at all', async () => {
    const team = await page(OWNER, running)
    expect(team.members).toEqual([])
    expect(team.change).toBeUndefined()
  })

  it('answers a stranger 404', async () => {
    expect(await statusOf(page(OUTSIDER, running))).toBe(404)
  })
})

describe('POST team/ask', () => {
  const body = (teammate_id: string) => ({ teammate_id, month: '2026-08' })
  const post = (who: string, code: string, b: unknown) => (askPost as (e: never) => Promise<{ sent: boolean; created: boolean }>)(ev('POST', who, code, { body: b }) as never)
  const notices = (to: string) => t.client<{ facts: { line: string; href: string; sentById: string } }[]>`
    SELECT facts FROM alert_notice WHERE kind = 'sent-to-you' AND teammate_id = ${to}::uuid AND gone_at IS NULL`

  it('lets a manager ask the person who rose, and puts one notice with the project, window and figure in their inbox', async () => {
    const r = await post(MGR, running, body(DEV))
    expect(r).toMatchObject({ sent: true, created: true })
    const rows = await notices(DEV)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.facts.line).toContain('$400')
    expect(rows[0]!.facts.line).toContain('$100')
    expect(rows[0]!.facts.line).toContain('up 300%')
    expect(rows[0]!.facts.href).toBe(`/projects/${running}`)
    expect(rows[0]!.facts.sentById).toBe(MGR)
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'project-asked-member' AND subject_id = ${runningId}::uuid AND actor_teammate_id = ${MGR}::uuid`
    expect(audits).toHaveLength(1)
  })

  it('does not send a second notice the same day', async () => {
    const r = await post(MGR, running, body(DEV))
    expect(r).toMatchObject({ sent: true, created: false })
    expect(await notices(DEV)).toHaveLength(1)
  })

  it('refuses a plain member, and a unit owner who is not a member sees no project to ask on', async () => {
    expect(await statusOf(post(DEV, running, body(MATE)))).toBe(403)
    expect(await statusOf(post(OWNER, running, body(DEV)))).toBe(403)
    expect(await statusOf(post(OUTSIDER, running, body(DEV)))).toBe(404)
    expect(await notices(MATE)).toHaveLength(0)
  })

  it('refuses asking about oneself, a person outside the project, and a person whose usage did not rise', async () => {
    expect(await statusOf(post(MGR, running, body(MGR)))).toBe(400)
    expect(await statusOf(post(MGR, running, body(OUTSIDER)))).toBe(404)
    expect(await statusOf(post(MGR, running, body(MATE)))).toBe(422)
  })

  it('refuses an ask over a custom range, since usage is compared month against month', async () => {
    const refused = await post(MGR, running, { teammate_id: DEV, from: '2026-08-01', to: '2026-08-10' }).then(
      () => null,
      (e: { statusCode?: number; statusMessage?: string }) => e,
    )
    expect(refused?.statusCode).toBe(422)
    expect(refused?.statusMessage).toContain('compared month against month')
  })

  it('refuses a cross-origin request', async () => {
    const e = ev('POST', MGR, running, { body: body(DEV) })
    Object.defineProperty(e.node.req, 'headers', { get: () => ({ host: 'localhost:3450', origin: 'https://evil.example', 'content-type': 'application/json' }) })
    expect(await statusOf((askPost as (e: never) => Promise<unknown>)(e as never))).toBe(403)
  })

  it('rejects a body that is not a person id', async () => {
    expect(await statusOf(post(MGR, running, { teammate_id: 'nope' }))).toBe(400)
  })
})

describe("a person whose usage had no price", () => {
  const post = (b: unknown) => (askPost as (e: never) => Promise<unknown>)(ev('POST', MGR, 'EVD-NOPRICE', { body: b }) as never)

  it('is never named as the cause of a rise, gets no change, and cannot be asked about one', async () => {
    const code = 'EVD-NOPRICE'
    const id = await mkProject(code, '2026-06-01T08:00:00Z', null)
    await assign(id, MGR, 'manager')
    await assign(id, DEV, 'member')
    await assign(id, MATE, 'member')
    await spend(id, DEV, '2026-07-05T10:00:00Z', '100.000000', 'Feature work')
    await spend(id, MATE, '2026-07-06T10:00:00Z', '100.000000', 'Feature work')
    await spend(id, DEV, '2026-08-03T10:00:00Z', '400.000000', 'Feature work')
    await spend(id, MATE, '2026-08-04T10:00:00Z', '100.000000', 'Feature work')
    expect((await page(MGR, code)).change!.mover_teammate_id).toBe(DEV)

    await t.client`UPDATE attribution_record SET tool = 'codex', model = 'gpt-5', metadata = '{"cost_availability":"rate-unavailable"}'::jsonb
      WHERE project_id = ${id}::uuid AND teammate_id = ${DEV}::uuid AND ts_event < '2026-08-01'`
    const change = (await page(MGR, code)).change!
    expect(change).toMatchObject({ mover_teammate_id: null, mover_sentence: null, can_ask: false })
    expect(change.members[DEV]).toMatchObject({ current_usd: '400.00', change_pct: null, change_usd: null, incomplete: true })
    expect(change.members[MATE]).toMatchObject({ change_pct: 0, change_usd: '0.00' })
    expect(change.members[MATE]!.incomplete).toBeUndefined()

    const refused = await post({ teammate_id: DEV, month: '2026-08' }).then(() => null, (e: { statusCode?: number; statusMessage?: string }) => e)
    expect(refused?.statusCode).toBe(422)
    expect(refused?.statusMessage).toContain('no price yet')
  })
})

describe('close-out of an ended project', () => {
  const get = (who: string, code: string) => (closeOutGet as (e: never) => Promise<ProjectCloseOutResponse>)(ev('GET', who, code) as never)
  const csv = (who: string, code: string) => (closeOutCsv as (e: never) => Promise<string>)(ev('GET', who, code) as never)

  it('totals equal the project spend from its first day to its end date', async () => {
    const c = await get(DEV, ended)
    // why(invariant): the end date is exclusive (the project ended at 30 Jun 00:00 UTC), so its last day is 29 Jun, as the outlook frame reads it.
    const spend = await completeOneProjectSpend(t.db, endedId, { startIso: `${c.window.from}T00:00:00.000Z`, endIso: '2026-06-30T00:00:00.000Z' })
    expect(c.window.to).toBe('2026-06-29')
    expect(c.spend.people_usd).toBe(spend.costUsd.toFixed(2))
    expect(c.spend.people_usd).toBe('420.00')
    expect(c.project).toMatchObject({ code: ended, wbs_code: 'WBS-1', type: 'billable', end_date: '2026-06-30' })
    expect(c.by_kind.reduce((a, k) => a + Number(k.cost_usd), 0)).toBeCloseTo(420, 2)
    expect(c.by_model.reduce((a, m) => a + Number(m.cost_usd), 0)).toBeCloseTo(420, 2)
    expect(c.people.sessions).toBe(2)
  })

  it('leaves a quarantined session out of the session count', async () => {
    const conv = 'conv-quarantined'
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${INSTANCE}::uuid, ${DEV}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, ${endedId}::uuid, 'claude-code', 'claude-fable-5', 'input', 0, 0, 'tier-1', 'estimated', '2026-06-01T10:00:00Z'::timestamptz, ${conv})`
    const before = (await get(DEV, ended)).people.sessions
    expect(before).toBe(3)
    await t.client`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, cost_usd, tokens, reason)
      VALUES (${conv}, ${INSTANCE}::uuid, ${DEV}::uuid, ${regionId}::uuid, ${unitId}::uuid, '2026-06-01T10:00:00Z'::timestamptz, '2026-06-01T11:00:00Z'::timestamptz, '2026-05-01T00:00:00Z'::timestamptz, 0, 0, 'api-uncorroborated')`
    expect((await get(DEV, ended)).people.sessions).toBe(2)
    await t.client`DELETE FROM session_quarantine WHERE conversation_id = ${conv}`
    await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${conv}`
  })

  it('names the members to a member and to a manager', async () => {
    for (const who of [DEV, MGR]) {
      const c = await get(who, ended)
      expect(c.viewer.names_visible).toBe(true)
      expect(c.members.map((m) => m.email).sort()).toEqual([`${DEV}@x.test`, `${MATE}@x.test`].sort())
    }
  })

  it('gives a unit owner who is not a member the totals and no names', async () => {
    const c = await get(OWNER, ended)
    expect(c.viewer.names_visible).toBe(false)
    expect(c.members).toEqual([])
    expect(c.spend.people_usd).toBe('420.00')
    expect(await csv(OWNER, ended)).not.toContain('@x.test')
  })

  it('answers a stranger 404 and a running project 409', async () => {
    expect(await statusOf(get(OUTSIDER, ended))).toBe(404)
    expect(await statusOf(csv(OUTSIDER, ended))).toBe(404)
    expect(await statusOf(get(DEV, running))).toBe(409)
  })

  it('exports the same rows under the fixed header', async () => {
    const text = await csv(DEV, ended)
    const lines = text.trimEnd().split('\n')
    expect(lines[0]).toBe(CLOSE_OUT_CSV_HEADER)
    expect(lines).toContain('summary,People spend,,420.00,,,,')
    expect(lines.filter((l) => l.startsWith('member,'))).toHaveLength(2)
    expect(lines.some((l) => l.startsWith('kind,Feature work,,300.00'))).toBe(true)
  })
})

describe('statement for any dates', () => {
  const get = (who: string, code: string, query: Record<string, string>) => (statementGet as (e: never) => Promise<ProjectCloseOutResponse>)(ev('GET', who, code, { query }) as never)
  const csv = (who: string, code: string, query: Record<string, string>) => (statementCsv as (e: never) => Promise<string>)(ev('GET', who, code, { query }) as never)
  const closeOut = (who: string, code: string) => (closeOutGet as (e: never) => Promise<ProjectCloseOutResponse>)(ev('GET', who, code) as never)
  const figures = (r: ProjectCloseOutResponse) => ({
    ...r,
    spend: { ...r.spend, sentence: '' },
    window: { from: r.window.from, to: r.window.to, days: r.window.days, last_spend_day: r.window.last_spend_day },
  })

  it('matches the close-out figures for the same range', async () => {
    const c = await closeOut(DEV, ended)
    const s = await get(DEV, ended, { from: c.window.from, to: c.window.to })
    expect(figures(s)).toEqual(figures(c))
    expect(await csv(DEV, ended, { from: c.window.from, to: c.window.to })).toBe(await (closeOutCsv as (e: never) => Promise<string>)(ev('GET', DEV, ended) as never))
  })

  it('serves a running project, settled days only, and says the filling day is left out', async () => {
    const s = await get(DEV, running, { from: '2026-08-01', to: '2026-08-11' })
    expect(s.window).toMatchObject({ from: '2026-08-01', to: '2026-08-10', settled_through: '2026-08-10', left_out_day: '2026-08-11' })
    expect(s.project.end_date).toBeNull()
    expect(await csv(DEV, running, { from: '2026-08-01', to: '2026-08-11' })).toContain('2026-08-11 is still filling and is left out')
  })

  it('gives the close-out door: a stranger 404, a unit owner totals without names, bad days 400', async () => {
    expect(await statusOf(get(OUTSIDER, running, { from: '2026-08-01', to: '2026-08-05' }))).toBe(404)
    expect(await statusOf(csv(OUTSIDER, running, { from: '2026-08-01', to: '2026-08-05' }))).toBe(404)
    const o = await get(OWNER, running, { from: '2026-08-01', to: '2026-08-05' })
    expect(o.viewer.names_visible).toBe(false)
    expect(o.members).toEqual([])
    expect(await statusOf(get(DEV, running, { from: '2026-02-31', to: '2026-08-05' }))).toBe(400)
    expect(await statusOf(get(DEV, running, { from: '2026-08-11', to: '2026-08-11' }))).toBe(400)
  })
})
