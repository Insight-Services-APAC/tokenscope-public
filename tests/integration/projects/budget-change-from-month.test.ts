// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import { fetchProjectAllocations } from '../../../server/usage/consumption'
import { fetchProjectFrameBudget } from '../../../server/usage/project-outlook-reads'
import filePost from '../../../server/api/v1/projects/[id]/budget-requests/index.post'
import approvePost from '../../../server/api/v1/projects/[id]/budget-requests/[reqId]/approve.post'
import allocationPatch from '../../../server/api/v1/allocations/[id].patch'
import allocationGet from '../../../server/api/v1/allocations/[id].get'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'
import { loadBudgetEndAlert } from '../../../server/projects/budget-end'
import { appendProjectTopup } from '../../../server/allocations/append-topup'
import { MAX_LIVE_TOPUPS_PER_PROJECT } from '../../../server/utils/allocation-validation'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'

// why(invariant): the month of a change is the one its project lock was taken in, which is the real clock; these cases pin December, so the lock is taken for real and its instant is the request's, or the one a case names.
const lock = vi.hoisted(() => ({ takenAt: null as string | null }))
vi.mock('../../../server/projects/last-manager', async (original) => {
  const real = await original<typeof import('../../../server/projects/last-manager')>()
  return {
    ...real,
    lockProjectRowAt: async (tx: Parameters<typeof real.lockProjectRowAt>[0], projectId: string, requestAt: string) => {
      await real.lockProjectRow(tx, projectId)
      return lock.takenAt ?? requestAt
    },
  }
})

let t: TestDb
let regionId = ''
let unitId = ''

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const PM = U(0x101)
const MEMBER = U(0x102)

const DEC_10 = '2026-12-10T12:00:00.000Z'
const DEC_START = '2026-12-01T00:00:00.000Z'
const LONG = '[2026-07-01T00:00:00Z,2099-01-01T00:00:00Z)'

type Handler = (e: never) => Promise<unknown>

const as = (id: string): Session =>
  ({ teammateId: id, email: `${id}@x.test`, displayName: id, role: 'developer', regionId, orgPath: 'bcm' }) as Session

function ev(opts: { who: string; params: Record<string, string>; body?: unknown; method: string; at: string; path?: string }) {
  const path = opts.path ?? '/x'
  const e = {
    method: opts.method,
    path,
    context: { params: opts.params, serverClock: resolveServerClock(new Date(opts.at)) },
    node: {
      req: {
        method: opts.method,
        url: path,
        body: opts.body,
        headers: { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json', cookie: '' },
        socket: { remoteAddress: '127.0.0.1' },
      },
      res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as never, as(opts.who))
  return e as never
}

interface PatchOut {
  id: string
  audit_event_id: string
  continued_by: string | null
  amount_from: string | null
}

const patch = (id: string, body: unknown, at = DEC_10) =>
  (allocationPatch as Handler)(ev({ who: PM, params: { id }, body, method: 'PATCH', at })) as Promise<PatchOut>
const file = (projectId: string, amount: string) =>
  (filePost as Handler)(ev({ who: MEMBER, params: { id: projectId }, body: { amount_usd: amount, reason: 'More agents' }, method: 'POST', at: DEC_10 })) as Promise<{ id: string }>
const approve = (projectId: string, reqId: string, at: string) =>
  (approvePost as Handler)(ev({ who: PM, params: { id: projectId, reqId }, body: {}, method: 'POST', at })) as Promise<{ status: string }>
const outlook = (code: string, month: string) =>
  (outlookHandler as Handler)(
    ev({ who: MEMBER, params: { code }, method: 'GET', at: DEC_10, path: `/api/v1/me/projects/${code}/outlook?month=${month}` }),
  ) as Promise<ProjectOutlookResponse>
const editor = (id: string) =>
  (allocationGet as Handler)(ev({ who: PM, params: { id }, method: 'GET', at: DEC_10 })) as Promise<{
    per_dev_caps: { teammate_id: string; budget_usd: string }[]
    month_budget_usd: number | null
    continued_by: { id: string; from_day: string | null } | null
  }>

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 500
  }
}

async function mkProject(code: string, mode: 'shared_pool' | 'per_dev_fixed' = 'shared_pool'): Promise<string> {
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, allocation_mode, created_at)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${regionId}::uuid, ${unitId}::uuid, ${mode}, '2026-06-01T08:00:00Z')
    RETURNING id::text AS id`
  for (const [who, role] of [[PM, 'manager'], [MEMBER, 'member']] as const) {
    await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${p!.id}::uuid, ${who}::uuid, '[2026-01-01T00:00:00Z,)', ${role})`
  }
  return p!.id
}

async function allocate(projectId: string, usd: number, range: string, opts: { kind?: 'baseline' | 'top-up'; teammateId?: string } = {}): Promise<string> {
  const [evt] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload, ts_recorded)
    VALUES ('allocation-created', 'project', ${projectId}::uuid, '{}'::jsonb, '2026-06-20T09:00:00Z') RETURNING id::text AS id`
  const [a] = await t.client<{ id: string }[]>`
    INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id, created_event_id, created_at)
    VALUES ('project', ${projectId}::uuid, ${opts.teammateId ?? null}::uuid, ${usd}, ${range}::tstzrange, ${opts.kind ?? 'baseline'},
            ${evt!.id}::uuid, ${evt!.id}::uuid, '2026-06-20T09:00:00Z')
    RETURNING id::text AS id`
  return a!.id
}

const rowsOf = (projectId: string) =>
  t.client<{ id: string; kind: string; teammate: string | null; usd: string; from_at: string | null; to_at: string | null }[]>`
    SELECT id::text AS id, allocation_kind AS kind, teammate_id::text AS teammate, budget_usd::text AS usd,
           to_char(lower(effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS from_at,
           CASE WHEN upper_inf(effective) THEN NULL ELSE to_char(upper(effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS to_at
      FROM allocation WHERE scope_type = 'project' AND scope_id = ${projectId}::uuid
     ORDER BY teammate_id NULLS FIRST, allocation_kind, lower(effective)`

const monthUsd = async (projectId: string, month: string): Promise<number> => {
  const startIso = `${month}-01T00:00:00.000Z`
  const next = new Date(Date.parse(startIso))
  next.setUTCMonth(next.getUTCMonth() + 1)
  return (await fetchProjectAllocations(t.db, [projectId], { startIso, endIso: next.toISOString() })).get(projectId) ?? 0
}
const windowUsd = async (projectId: string, startIso: string, endIso: string) =>
  (await fetchProjectAllocations(t.db, [projectId], { startIso, endIso })).get(projectId) ?? 0

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('bcm', 'BCM') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'bcm', 'default', 'BCM', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const [id, name] of [[PM, 'Sam Lee'], [MEMBER, 'Priya Nair']] as const) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${name}, ${regionId}::uuid, ${unitId}::uuid, 'developer', now())`
  }
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('approving a budget request adds from the month of approval on', () => {
  it.each([
    ['its first instant', 'BCM-A1', '2026-12-01T00:00:00.000Z'],
    ['a day in the middle', 'BCM-A2', DEC_10],
    ['its last instant', 'BCM-A3', '2026-12-31T23:59:59.999Z'],
  ])('approved at %s of December: the top-up starts 1 Dec, November keeps $1,000, December on gains $200', async (_l, code, at) => {
    const id = await mkProject(code)
    await allocate(id, 1000, '[2026-07-01T00:00:00Z,)')
    const req = await file(id, '200')
    expect((await approve(id, req.id, at)).status).toBe('approved')

    const topups = (await rowsOf(id)).filter((r) => r.kind === 'top-up')
    expect(topups).toEqual([expect.objectContaining({ usd: '200.00', from_at: '2026-12-01T00:00:00Z', to_at: null })])
    expect(await monthUsd(id, '2026-07')).toBe(1000)
    expect(await monthUsd(id, '2026-11')).toBe(1000)
    expect(await monthUsd(id, '2026-12')).toBe(1200)
    expect(await monthUsd(id, '2027-01')).toBe(1200)
    expect(await windowUsd(id, '2026-07-01T00:00:00.000Z', DEC_START)).toBe(5000)
  })

  it('approved just before midnight on 31 Dec but locked in January: the top-up starts 1 Jan and December stays closed', async () => {
    const id = await mkProject('BCM-A6')
    await allocate(id, 1000, LONG)
    const req = await file(id, '200')
    lock.takenAt = '2027-01-01T00:00:00.250000Z'
    try {
      await approve(id, req.id, '2026-12-31T23:59:59.900Z')
    } finally {
      lock.takenAt = null
    }
    expect((await rowsOf(id)).filter((r) => r.kind === 'top-up')).toEqual([expect.objectContaining({ from_at: '2027-01-01T00:00:00Z' })])
    expect(await monthUsd(id, '2026-12')).toBe(1000)
    expect(await monthUsd(id, '2027-01')).toBe(1200)
  })

  it('a top-up over a baseline with an end runs to that end, and the requester is told the month it starts', async () => {
    const id = await mkProject('BCM-A4')
    await allocate(id, 1000, LONG)
    const req = await file(id, '300')
    await approve(id, req.id, DEC_10)
    const topups = (await rowsOf(id)).filter((r) => r.kind === 'top-up')
    expect(topups).toEqual([expect.objectContaining({ usd: '300.00', from_at: '2026-12-01T00:00:00Z', to_at: '2099-01-01T00:00:00Z' })])
    const [evt] = await t.client<{ amount_from: string; effective_from: string }[]>`
      SELECT payload->'context'->>'amount_from' AS amount_from,
             to_char(lower((payload->'after'->>'effective')::tstzrange) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS effective_from
        FROM audit_event WHERE event_type = 'allocation-topup-added' AND payload->'context'->>'quota_request_id' = ${req.id}`
    expect(evt).toEqual({ amount_from: DEC_START, effective_from: '2026-12-01' })
    const [item] = await t.client<{ body: Record<string, unknown> }[]>`
      SELECT body FROM inbox_item WHERE recipient_teammate_id = ${MEMBER}::uuid AND category = 'quota-request-decided'
       ORDER BY created_at DESC LIMIT 1`
    expect(JSON.stringify(item!.body)).toContain('"from_month":"2026-12"')
  })

  it('the outlook counts a pending request from this month on, as approval will add it', async () => {
    const id = await mkProject('BCM-A5')
    await allocate(id, 1000, LONG)
    const frame = await fetchProjectFrameBudget(t.db, id, { fromDay: '2026-07-01', toDay: '2027-02-28' }, DEC_10)
    expect(frame.approvalMonths).toBe(3)
    expect(frame.budgetUsd).toBe(8000)
  })
})

describe('changing a running budget amount takes effect from this month', () => {
  it('raising $1,000 from 1 Jul to $1,500 on 10 Dec: July to November stay $1,000, December on is $1,500, per-person caps follow, one event', async () => {
    const id = await mkProject('BCM-P1', 'per_dev_fixed')
    const pool = await allocate(id, 1000, LONG)
    await allocate(id, 300, LONG, { teammateId: MEMBER })

    const out = await patch(pool, { budget_usd: '1500', effective: LONG })
    expect(out.id).toBe(pool)
    expect(out.amount_from).toBe(DEC_START)
    expect(out.continued_by).toMatch(/^[0-9a-f-]{36}$/)

    expect((await rowsOf(id)).map((r) => [r.id === pool ? 'old' : r.id === out.continued_by ? 'new' : 'cap', r.kind, r.teammate, r.usd, r.from_at, r.to_at])).toEqual([
      ['old', 'baseline', null, '1000.00', '2026-07-01T00:00:00Z', '2026-12-01T00:00:00Z'],
      ['new', 'baseline', null, '1500.00', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z'],
      ['cap', 'baseline', MEMBER, '300.00', '2026-07-01T00:00:00Z', '2026-12-01T00:00:00Z'],
      ['cap', 'baseline', MEMBER, '300.00', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z'],
    ])

    for (const m of ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11']) expect(await monthUsd(id, m)).toBe(1000)
    expect(await monthUsd(id, '2026-12')).toBe(1500)
    expect(await monthUsd(id, '2027-01')).toBe(1500)
    expect(await windowUsd(id, '2026-07-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')).toBe(6500)

    const events = await t.client<{ id: string; b_usd: string; a_usd: string; a_to: string; next_usd: string; next_id: string }[]>`
      SELECT id::text AS id, payload->'before'->>'budget_usd' AS b_usd, payload->'after'->>'budget_usd' AS a_usd,
             to_char(upper((payload->'after'->>'effective')::tstzrange) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS a_to,
             payload->'context'->'continued_by'->>'budget_usd' AS next_usd,
             payload->'context'->'continued_by'->>'allocation_id' AS next_id
        FROM audit_event WHERE event_type = 'allocation-updated' AND subject_id = ${pool}::uuid`
    expect(events).toEqual([{ id: out.audit_event_id, b_usd: '1000.00', a_usd: '1000.00', a_to: '2026-12-01', next_usd: '1500', next_id: out.continued_by }])
    const [link] = await t.client<{ ev: string }[]>`SELECT created_event_id::text AS ev FROM allocation WHERE id = ${out.continued_by!}::uuid`
    expect(link!.ev).toBe(out.audit_event_id)

    expect((await editor(out.continued_by!)).per_dev_caps.map((c) => [c.teammate_id, c.budget_usd])).toEqual([[MEMBER, '300.00']])
    expect((await editor(pool)).per_dev_caps.map((c) => [c.teammate_id, c.budget_usd])).toEqual([[MEMBER, '300.00']])
  })

  it('the closed November outlook still ends its step line at $1,000, December reads $1,500, and no change is marked before December', async () => {
    const id = await mkProject('BCM-P2')
    const pool = await allocate(id, 1000, LONG)
    await patch(pool, { budget_usd: '1500', effective: LONG })

    const nov = await outlook('BCM-P2', '2026-11')
    expect(nov.chart.budget_usd).toBe(1000)
    const novEnd = nov.chart.budget_changes?.length ? Number(nov.chart.budget_changes.at(-1)!.budget_after_usd) : (nov.chart.budget_start_usd ?? nov.chart.budget_usd)
    expect(novEnd).toBe(1000)
    expect(nov.budget_usd).toBe('1000.00')

    const dec = await outlook('BCM-P2', '2026-12')
    expect(dec.chart.budget_usd).toBe(1500)
    expect((dec.chart.budget_changes ?? []).every((c) => c.day >= '2026-12-01')).toBe(true)
  })

  it('a top-up that ran before this month is cut the same way: its old amount stays on the months behind', async () => {
    const id = await mkProject('BCM-P3')
    await allocate(id, 1000, LONG)
    const topup = await allocate(id, 100, LONG, { kind: 'top-up' })
    const out = await patch(topup, { budget_usd: '150', effective: LONG })
    expect(out.continued_by).not.toBeNull()
    expect((await rowsOf(id)).filter((r) => r.kind === 'top-up').map((r) => [r.usd, r.from_at, r.to_at])).toEqual([
      ['100.00', '2026-07-01T00:00:00Z', '2026-12-01T00:00:00Z'],
      ['150.00', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z'],
    ])
    expect(await monthUsd(id, '2026-11')).toBe(1100)
    expect(await monthUsd(id, '2026-12')).toBe(1150)
    expect((await editor(out.continued_by!)).month_budget_usd).toBe(1150)
  })

  it.each([
    ['starts this month', '[2026-12-05T00:00:00Z,2027-06-01T00:00:00Z)'],
    ['starts next month', '[2027-01-01T00:00:00Z,2027-06-01T00:00:00Z)'],
  ])('a baseline that %s is edited in place, one row', async (_l, range) => {
    const id = await mkProject(`BCM-I${range.slice(9, 11)}`)
    const pool = await allocate(id, 800, range)
    const out = await patch(pool, { budget_usd: '900', effective: range })
    expect(out).toMatchObject({ id: pool, continued_by: null, amount_from: null })
    const rows = await rowsOf(id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: pool, usd: '900.00' })
  })

  it('a dates-only edit of a running baseline stays one row, its amount unchanged', async () => {
    const id = await mkProject('BCM-D1', 'per_dev_fixed')
    const pool = await allocate(id, 1000, LONG)
    await allocate(id, 300, LONG, { teammateId: MEMBER })
    const out = await patch(pool, { budget_usd: '1000.00', effective: '[2026-07-01T00:00:00Z,2098-01-01T00:00:00Z)' })
    expect(out.continued_by).toBeNull()
    expect((await rowsOf(id)).map((r) => [r.teammate, r.usd, r.from_at, r.to_at])).toEqual([
      [null, '1000.00', '2026-07-01T00:00:00Z', '2098-01-01T00:00:00Z'],
      [MEMBER, '300.00', '2026-07-01T00:00:00Z', '2098-01-01T00:00:00Z'],
    ])
    const [n] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM audit_event WHERE event_type = 'allocation-updated' AND subject_id = ${pool}::uuid`
    expect(n!.n).toBe(1)
  })

  it('a new amount on a budget that ended before this month is refused (409) and changes nothing', async () => {
    const id = await mkProject('BCM-R1')
    const pool = await allocate(id, 1000, '[2026-03-01T00:00:00Z,2026-06-01T00:00:00Z)')
    expect(await status(patch(pool, { budget_usd: '1500', effective: '[2026-03-01T00:00:00Z,2026-06-01T00:00:00Z)' }))).toBe(409)
    expect((await rowsOf(id)).map((r) => [r.usd, r.to_at])).toEqual([['1000.00', '2026-06-01T00:00:00Z']])
    const [n] = await t.client<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM audit_event WHERE event_type = 'allocation-updated' AND subject_id = ${pool}::uuid`
    expect(n!.n).toBe(0)
  })

  it.each([
    ['the first of this month', 'BCM-F1', '2026-12-01'],
    ['a day inside this month', 'BCM-F2', '2026-12-15'],
  ])('a new amount with From moved to %s keeps the closed months: they had the old amount', async (_l, code, from) => {
    const id = await mkProject(code, 'per_dev_fixed')
    const pool = await allocate(id, 1000, LONG)
    await allocate(id, 300, LONG, { teammateId: MEMBER })
    const out = await patch(pool, { budget_usd: '1500', effective: `[${from}T00:00:00Z,2099-01-01T00:00:00Z)` })
    expect(out.amount_from).toBe(DEC_START)
    expect((await rowsOf(id)).map((r) => [r.teammate, r.usd, r.from_at, r.to_at])).toEqual([
      [null, '1000.00', '2026-07-01T00:00:00Z', '2026-12-01T00:00:00Z'],
      [null, '1500.00', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z'],
      [MEMBER, '300.00', '2026-07-01T00:00:00Z', '2026-12-01T00:00:00Z'],
      [MEMBER, '300.00', '2026-12-01T00:00:00Z', '2099-01-01T00:00:00Z'],
    ])
    expect(await monthUsd(id, '2026-07')).toBe(1000)
    expect(await monthUsd(id, '2026-11')).toBe(1000)
    expect(await monthUsd(id, '2026-12')).toBe(1500)
  })

  it('a budget that ended months ago, moved to this month with a new amount, keeps its own months and gains none between', async () => {
    const id = await mkProject('BCM-F3')
    const pool = await allocate(id, 1000, '[2026-03-01T00:00:00Z,2026-06-01T00:00:00Z)')
    await patch(pool, { budget_usd: '1500', effective: '[2026-12-01T00:00:00Z,2027-06-01T00:00:00Z)' })
    expect(await monthUsd(id, '2026-05')).toBe(1000)
    expect(await monthUsd(id, '2026-08')).toBe(0)
    expect(await monthUsd(id, '2026-12')).toBe(1500)
  })

  it.each([
    ['From left alone', 'BCM-F7', '2026-03-01'],
    ['From moved past its old end', 'BCM-F8', '2026-08-01'],
  ])('a budget that ended in May, extended into 2027 with a new amount (%s), gives June to November nothing', async (_l, code, from) => {
    const id = await mkProject(code, 'per_dev_fixed')
    const ENDED = '[2026-03-01T00:00:00Z,2026-06-01T00:00:00Z)'
    const pool = await allocate(id, 1000, ENDED)
    await allocate(id, 300, ENDED, { teammateId: MEMBER })
    await patch(pool, { budget_usd: '1500', effective: `[${from}T00:00:00Z,2027-06-01T00:00:00Z)` })
    expect((await rowsOf(id)).map((r) => [r.teammate, r.usd, r.from_at, r.to_at])).toEqual([
      [null, '1000.00', '2026-03-01T00:00:00Z', '2026-06-01T00:00:00Z'],
      [null, '1500.00', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'],
      [MEMBER, '300.00', '2026-03-01T00:00:00Z', '2026-06-01T00:00:00Z'],
      [MEMBER, '300.00', '2026-12-01T00:00:00Z', '2027-06-01T00:00:00Z'],
    ])
    expect(await monthUsd(id, '2026-05')).toBe(1000)
    for (const m of ['2026-06', '2026-08', '2026-11']) expect(await monthUsd(id, m)).toBe(0)
    expect(await monthUsd(id, '2026-12')).toBe(1500)
  })

  it('a budget from this month whose From moves back with a new amount: the closed months get the old amount, never the new one', async () => {
    const id = await mkProject('BCM-F9')
    const pool = await allocate(id, 1000, '[2026-12-01T00:00:00Z,2027-06-01T00:00:00Z)')
    await patch(pool, { budget_usd: '1500', effective: '[2026-10-01T00:00:00Z,2027-06-01T00:00:00Z)' })
    expect(await monthUsd(id, '2026-10')).toBe(1000)
    expect(await monthUsd(id, '2026-11')).toBe(1000)
    expect(await monthUsd(id, '2026-12')).toBe(1500)
  })

  it('saved just before midnight on 31 Dec but locked in January: December keeps the old amount', async () => {
    const id = await mkProject('BCM-F10')
    const pool = await allocate(id, 1000, LONG)
    lock.takenAt = '2027-01-01T00:00:00.250000Z'
    let out: PatchOut
    try {
      out = await patch(pool, { budget_usd: '1500', effective: LONG }, '2026-12-31T23:59:59.900Z')
    } finally {
      lock.takenAt = null
    }
    expect(out.amount_from).toBe('2027-01-01T00:00:00.000Z')
    expect(await monthUsd(id, '2026-12')).toBe(1000)
    expect(await monthUsd(id, '2027-01')).toBe(1500)
  })

  it('a new amount with From in a later month is refused (409) and changes nothing', async () => {
    const id = await mkProject('BCM-F4')
    const pool = await allocate(id, 1000, LONG)
    expect(await status(patch(pool, { budget_usd: '1500', effective: '[2027-01-01T00:00:00Z,2099-01-01T00:00:00Z)' }))).toBe(409)
    expect((await rowsOf(id)).map((r) => [r.usd, r.from_at, r.to_at])).toEqual([['1000.00', '2026-07-01T00:00:00Z', '2099-01-01T00:00:00Z']])
  })

  it('a top-up already cut by a new amount is never counted twice: a second save on old dates, a longer end and an earlier start are all refused (409)', async () => {
    const id = await mkProject('BCM-F5')
    await allocate(id, 1000, LONG)
    const topup = await allocate(id, 100, LONG, { kind: 'top-up' })
    const next = (await patch(topup, { budget_usd: '150', effective: LONG })).continued_by!
    expect(await status(patch(topup, { budget_usd: '200', effective: LONG }))).toBe(409)
    expect(await status(patch(topup, { budget_usd: '100.00', effective: LONG }))).toBe(409)
    expect(await status(patch(next, { budget_usd: '150.00', effective: '[2026-11-01T00:00:00Z,2099-01-01T00:00:00Z)' }))).toBe(409)
    expect(await monthUsd(id, '2026-11')).toBe(1100)
    expect(await monthUsd(id, '2026-12')).toBe(1150)
    expect((await patch(topup, { budget_usd: '100.00', effective: '[2026-08-01T00:00:00Z,2026-12-01T00:00:00Z)' })).continued_by).toBeNull()
    expect((await patch(next, { budget_usd: '175', effective: '[2026-12-01T00:00:00Z,2099-01-01T00:00:00Z)' })).continued_by).toBeNull()
    expect(await monthUsd(id, '2026-12')).toBe(1175)
  })

  it('two amounts of one top-up may not share a month either, however many changes lie between them; a baseline month takes one row, so it may', async () => {
    const id = await mkProject('BCM-F6')
    const pool = await allocate(id, 1000, LONG)
    const first = await allocate(id, 100, LONG, { kind: 'top-up' })
    const second = (await patch(first, { budget_usd: '150', effective: LONG }, '2026-11-10T12:00:00.000Z')).continued_by!
    const third = (await patch(second, { budget_usd: '175', effective: '[2026-11-01T00:00:00Z,2099-01-01T00:00:00Z)' })).continued_by!
    await patch(third, { budget_usd: '175.00', effective: '[2026-12-15T00:00:00Z,2099-01-01T00:00:00Z)' })
    expect(await status(patch(second, { budget_usd: '150.00', effective: '[2026-11-01T00:00:00Z,2026-12-15T00:00:00Z)' }))).toBe(409)
    await patch(second, { budget_usd: '150.00', effective: '[2026-01-01T00:00:00Z,2026-02-01T00:00:00Z)' })
    expect(await status(patch(first, { budget_usd: '100.00', effective: '[2026-07-01T00:00:00Z,2026-12-10T00:00:00Z)' }))).toBe(409)
    expect(await monthUsd(id, '2026-12')).toBe(1175)

    const later = (await patch(pool, { budget_usd: '2000', effective: LONG })).continued_by!
    await patch(later, { budget_usd: '2000.00', effective: '[2026-12-15T00:00:00Z,2099-01-01T00:00:00Z)' })
    expect(await status(patch(pool, { budget_usd: '1000.00', effective: '[2026-07-01T00:00:00Z,2026-12-15T00:00:00Z)' }))).toBe(200)
    expect(await monthUsd(id, '2026-12')).toBe(2175)
  })

  it('a split that would run into a later baseline is a clean 409 and leaves both rows as they were', async () => {
    const id = await mkProject('BCM-R2')
    const pool = await allocate(id, 1000, '[2026-07-01T00:00:00Z,2027-03-01T00:00:00Z)')
    await allocate(id, 700, '[2027-03-01T00:00:00Z,2027-09-01T00:00:00Z)')
    expect(await status(patch(pool, { budget_usd: '1500', effective: '[2026-07-01T00:00:00Z,2027-05-01T00:00:00Z)' }))).toBe(409)
    expect((await rowsOf(id)).map((r) => [r.usd, r.from_at, r.to_at])).toEqual([
      ['1000.00', '2026-07-01T00:00:00Z', '2027-03-01T00:00:00Z'],
      ['700.00', '2027-03-01T00:00:00Z', '2027-09-01T00:00:00Z'],
    ])
  })
})

describe('a budget changed along the way is still one budget to the readers', () => {
  const YEAR = '[2026-01-01T00:00:00Z,2027-01-01T00:00:00Z)'
  const FROM_NOV = '[2026-11-01T00:00:00Z,2027-01-01T00:00:00Z)'
  const renewal = async (id: string) => (await loadBudgetEndAlert(t.db, id, resolveServerClock(new Date('2026-12-20T10:00:00Z'))))?.renewal
  const twelveMonths = { from: '2027-01-01T00:00:00.000000Z', until: '2028-01-01T00:00:00.000000Z', months: 12 }
  const twoMonths = { from: '2027-01-01T00:00:00.000000Z', until: '2027-03-01T00:00:00.000000Z', months: 2 }

  it('raised once in November, a January to December budget renews for twelve months at the new amount', async () => {
    const id = await mkProject('BCM-N1')
    const pool = await allocate(id, 1000, YEAR)
    const out = await patch(pool, { budget_usd: '1500', effective: YEAR }, '2026-11-10T12:00:00.000Z')
    expect(out.continued_by).not.toBeNull()
    expect(await renewal(id)).toMatchObject({ ...twelveMonths, monthly_usd: '1500.00', total_usd: '18000.00' })
  })

  it('raised in October and again in November, it still renews for twelve months, and the first row leads to the latest', async () => {
    const id = await mkProject('BCM-N2')
    const pool = await allocate(id, 1000, YEAR)
    const oct = await patch(pool, { budget_usd: '1200', effective: YEAR }, '2026-10-10T12:00:00.000Z')
    const nov = await patch(oct.continued_by!, { budget_usd: '1500', effective: '[2026-10-01T00:00:00Z,2027-01-01T00:00:00Z)' }, '2026-11-10T12:00:00.000Z')
    expect(await renewal(id)).toMatchObject({ ...twelveMonths, monthly_usd: '1500.00' })
    const latest = { id: nov.continued_by, from_day: '2026-11-01' }
    expect((await editor(pool)).continued_by).toEqual(latest)
    expect((await editor(oct.continued_by!)).continued_by).toEqual(latest)
    expect((await editor(nov.continued_by!)).continued_by).toBeNull()
  })

  it('a baseline that merely follows another, even one that was edited, renews for its own two months', async () => {
    const id = await mkProject('BCM-N3')
    const first = await allocate(id, 1000, '[2026-01-01T00:00:00Z,2026-10-01T00:00:00Z)')
    await patch(first, { budget_usd: '1000.00', effective: '[2026-01-01T00:00:00Z,2026-11-01T00:00:00Z)' }, '2026-09-10T12:00:00.000Z')
    await allocate(id, 1500, FROM_NOV)
    expect(await renewal(id)).toMatchObject({ ...twoMonths, monthly_usd: '1500.00' })
    expect((await editor(first)).continued_by).toBeNull()
  })

  it('the walk stops at a budget created on its own, so a raised budget never takes in the one before it', async () => {
    const id = await mkProject('BCM-N4')
    await allocate(id, 700, '[2026-01-01T00:00:00Z,2026-10-01T00:00:00Z)')
    const pool = await allocate(id, 1000, '[2026-10-01T00:00:00Z,2027-01-01T00:00:00Z)')
    await patch(pool, { budget_usd: '1500', effective: '[2026-10-01T00:00:00Z,2027-01-01T00:00:00Z)' }, '2026-11-10T12:00:00.000Z')
    expect(await renewal(id)).toMatchObject({ until: '2027-04-01T00:00:00.000000Z', months: 3, monthly_usd: '1500.00' })
  })

  it('rows whose dates were pulled apart, or whose link is missing, fall back to the last row alone', async () => {
    const id = await mkProject('BCM-N5')
    const pool = await allocate(id, 1000, YEAR)
    const out = await patch(pool, { budget_usd: '1500', effective: YEAR }, '2026-11-10T12:00:00.000Z')
    await patch(pool, { budget_usd: '1000.00', effective: '[2026-01-01T00:00:00Z,2026-10-01T00:00:00Z)' }, '2026-11-11T12:00:00.000Z')
    expect(await renewal(id)).toMatchObject(twoMonths)
    await patch(pool, { budget_usd: '1000.00', effective: '[2026-01-01T00:00:00Z,2026-11-01T00:00:00Z)' }, '2026-11-12T12:00:00.000Z')
    expect(await renewal(id)).toMatchObject(twelveMonths)
    await t.client`UPDATE allocation SET created_event_id = NULL WHERE id = ${out.continued_by!}::uuid`
    expect(await renewal(id)).toMatchObject(twoMonths)
  })

  it('a top-up whose amount was changed takes one place under the top-up limit, not two', async () => {
    const id = await mkProject('BCM-N6')
    const pool = await allocate(id, 1000, LONG)
    const topup = await allocate(id, 100, LONG, { kind: 'top-up' })
    expect((await patch(topup, { budget_usd: '150', effective: LONG })).continued_by).not.toBeNull()
    for (let n = 1; n < MAX_LIVE_TOPUPS_PER_PROJECT - 1; n++) await allocate(id, 1, LONG, { kind: 'top-up' })
    const add = () =>
      t.db.transaction((tx) =>
        appendProjectTopup(tx as never, {
          projectId: id, focusedAllocationId: pool, budgetUsd: '1', effective: LONG, actorTeammateId: PM, at: DEC_10, reason: null, ipAddress: null, userAgent: null,
        }))
    expect(await status(add())).toBe(200)
    expect(await status(add())).toBe(409)
  })
})
