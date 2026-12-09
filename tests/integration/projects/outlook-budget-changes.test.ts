// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const ASKER = U(1)
const APPROVER = U(2)
const NOW = '2026-08-11T12:00:00Z'

let t: TestDb
let regionId = ''
let unitId = ''

const session = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: id, role: 'developer', regionId, orgPath: 'bud', issuedAt: new Date().toISOString() }) as unknown as Session

function ev(who: string, code: string, query = '') {
  const e = {
    method: 'GET',
    path: `/api/v1/me/projects/${code}/outlook${query}`,
    context: { params: { code }, serverClock: resolveServerClock(new Date(NOW)) },
    node: {
      req: { method: 'GET', url: `/api/v1/me/projects/${code}/outlook${query}`, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', cookie: '' } },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, session(who))
  return e as never
}
const outlook = (code: string, query = '') => (outlookHandler as (e: never) => Promise<ProjectOutlookResponse>)(ev(ASKER, code, query))

async function audit(type: string, ts: string, actor: string | null, subject: string = U(0xf0), payload: object = {}): Promise<string> {
  const [row] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, actor_teammate_id, payload, ts_recorded)
    VALUES (${type}, 'allocation', ${subject}::uuid, ${actor}::uuid, ${JSON.stringify(payload)}::jsonb, ${ts}::timestamptz) RETURNING id::text AS id`
  return row!.id
}

const POOL = '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)'

async function baselineOf(projectId: string): Promise<string> {
  const [b] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM allocation WHERE scope_id = ${projectId}::uuid AND allocation_kind = 'baseline'`
  return b!.id
}

async function editBaseline(projectId: string, from: number, to: number, recordedAt: string, actor: string): Promise<void> {
  const id = await baselineOf(projectId)
  const evt = await audit('allocation-updated', recordedAt, actor, id, {
    before: { budget_usd: String(from), effective: POOL },
    after: { budget_usd: String(to), effective: POOL },
    context: { scope_type: 'project', scope_id: projectId },
  })
  await t.client`UPDATE allocation SET budget_usd = ${to}, audit_event_id = ${evt}::uuid WHERE id = ${id}::uuid`
}

async function mkProject(code: string, base: { effective?: string; createdAt?: string } = {}): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, '2026-03-01T08:00:00Z') RETURNING id::text AS id`
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${p!.id}::uuid, ${ASKER}::uuid, '[2026-01-01T00:00:00Z,)', 'member')`
  const createdAt = base.createdAt ?? '2026-03-01T08:00:00Z'
  const evt = await audit('allocation-created', createdAt, null)
  await t.client`INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id, created_event_id, created_at)
    VALUES ('project', ${p!.id}::uuid, NULL, 1000, ${base.effective ?? POOL}::tstzrange, 'baseline', ${evt}::uuid, ${evt}::uuid, ${createdAt}::timestamptz)`
  return p!.id
}

async function topUp(projectId: string, usd: number, recordedAt: string, actor: string, requestId?: string, effective: string = POOL): Promise<string> {
  const evt = await audit('allocation-topup-added', recordedAt, actor, await baselineOf(projectId), {
    after: { budget_usd: String(usd), effective, allocation_kind: 'top-up' },
    context: { scope_type: 'project', scope_id: projectId, ...(requestId ? { quota_request_id: requestId } : {}) },
  })
  const [a] = await t.client<{ id: string }[]>`
    INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id, created_event_id, created_at, created_by)
    VALUES ('project', ${projectId}::uuid, NULL, ${usd}, ${effective}::tstzrange, 'top-up', ${evt}::uuid, ${evt}::uuid, ${recordedAt}::timestamptz, ${actor}::uuid) RETURNING id::text AS id`
  return a!.id
}

async function editTopUp(projectId: string, id: string, from: number, to: number, recordedAt: string, actor: string): Promise<void> {
  const evt = await audit('allocation-updated', recordedAt, actor, id, {
    before: { budget_usd: String(from), effective: POOL },
    after: { budget_usd: String(to), effective: POOL },
    context: { scope_type: 'project', scope_id: projectId },
  })
  await t.client`UPDATE allocation SET budget_usd = ${to}, audit_event_id = ${evt}::uuid WHERE id = ${id}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('bud', 'BUD') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'bud', 'default', 'BUD', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const [id, name] of [[ASKER, 'Priya Nair'], [APPROVER, 'Sam Lee']] as const) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${name}, ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  }
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('project outlook budget changes', () => {
  it('marks an approved request top-up with its asker and approver, and a direct top-up with no asker', async () => {
    const id = await mkProject('BC-MIX')
    const [req] = await t.client<{ id: string }[]>`INSERT INTO quota_request (project_id, requester_teammate_id, amount_usd, reason, status, approved_amount_usd, decided_by, decided_at)
      VALUES (${id}::uuid, ${ASKER}::uuid, 500, 'More agents', 'approved', 500, ${APPROVER}::uuid, '2026-08-06T09:00:00Z') RETURNING id::text AS id`
    await topUp(id, 500, '2026-08-06T09:00:00Z', APPROVER, req!.id)
    await topUp(id, 250, '2026-08-09T09:00:00Z', APPROVER)
    const o = await outlook('BC-MIX')
    expect(o.chart.budget_usd).toBe(1750)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.via, c.asked_by, c.approved_by, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'request', 'Priya Nair', 'Sam Lee', '1500.00'],
      ['2026-08-09', 'direct', null, 'Sam Lee', '1750.00'],
    ])
  })

  it('marks an in-place edit of the baseline, with its old and new amount, and no asker', async () => {
    const id = await mkProject('BC-EDIT')
    await editBaseline(id, 1000, 1400, '2026-08-04T09:00:00Z', APPROVER)
    const o = await outlook('BC-EDIT')
    expect(o.chart.budget_usd).toBe(1400)
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.kind, c.amount_usd, c.asked_by, c.approved_by])).toEqual([['2026-08-04', 'edit', '400.00', null, 'Sam Lee']])
  })

  it('a project whose top-up was recorded before the period, or that has none, has no change markers', async () => {
    const early = await mkProject('BC-EARLY')
    await topUp(early, 500, '2026-07-02T09:00:00Z', APPROVER)
    expect((await outlook('BC-EARLY')).chart.budget_changes).toBeUndefined()
    await mkProject('BC-NONE')
    const none = await outlook('BC-NONE')
    expect(none.chart.budget_changes).toBeUndefined()
    expect(none.chart.budget_start_usd).toBeUndefined()
  })

  it('keeps identical twin top-ups apart when the first is edited, each with its own asker', async () => {
    const id = await mkProject('BC-TWIN')
    const [req] = await t.client<{ id: string }[]>`INSERT INTO quota_request (project_id, requester_teammate_id, amount_usd, reason, status, approved_amount_usd, decided_by, decided_at)
      VALUES (${id}::uuid, ${ASKER}::uuid, 500, 'More agents', 'approved', 500, ${APPROVER}::uuid, '2026-08-06T09:00:00Z') RETURNING id::text AS id`
    const first = await topUp(id, 500, '2026-08-06T09:00:00Z', APPROVER, req!.id)
    await topUp(id, 500, '2026-08-07T09:00:00Z', APPROVER)
    await editTopUp(id, first, 500, 400, '2026-08-10T09:00:00Z', APPROVER)
    const o = await outlook('BC-TWIN')
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.kind, c.asked_by, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', 'Priya Nair', '1500.00'],
      ['2026-08-07', 'top-up', null, '2000.00'],
      ['2026-08-10', 'edit', null, '1900.00'],
    ])
  })

  it('steps for a baseline created mid-month with a range that starts earlier', async () => {
    await mkProject('BC-MID', { createdAt: '2026-08-10T08:00:00Z' })
    const o = await outlook('BC-MID')
    expect(o.chart.budget_start_usd).toBe(0)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.kind, c.amount_usd, c.budget_after_usd])).toEqual([['2026-08-10', 'edit', '1000.00', '1000.00']])
  })

  it('draws the level a month had when it did not change and the budget was raised later', async () => {
    const id = await mkProject('BC-PAST')
    await editBaseline(id, 1000, 1400, '2026-08-04T09:00:00Z', APPROVER)
    const o = await outlook('BC-PAST', '?month=2026-07')
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes).toBeUndefined()
  })

  it('draws the replayed steps when the budget has expired', async () => {
    const range = '[2026-01-01T00:00:00Z,2026-08-09T00:00:00Z)'
    const id = await mkProject('BC-GONE', { effective: range })
    await topUp(id, 500, '2026-08-06T09:00:00Z', APPROVER, undefined, range)
    const o = await outlook('BC-GONE')
    expect(o.chart.budget_usd).toBeNull()
    expect(o.chart.budget_start_usd).toBe(1000)
    expect(o.chart.budget_changes?.map((c) => [c.day, c.kind, c.budget_after_usd])).toEqual([
      ['2026-08-06', 'top-up', '1500.00'],
      ['2026-08-09', 'ended', '0.00'],
    ])
  })
})
