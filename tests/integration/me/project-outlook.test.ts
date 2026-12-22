// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import { grantReportAccess } from '../helpers/report-access'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { createCapturingDb, type CapturingDb } from '../volume/harness'
import outlookHandler from '../../../server/api/v1/me/projects/[code]/outlook.get'
import reportsOutlookHandler from '../../../server/api/v1/reports/project/[code]/outlook.get'
import type { ProjectOutlookResponse } from '../../../shared/schemas/project-outlook'
import { fetchProjectFrameBudget } from '../../../server/usage/project-outlook-reads'

const hoisted = vi.hoisted(() => ({ db: undefined as unknown }))
vi.mock('../../../server/db/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/index')>()
  return { ...actual, getDb: () => hoisted.db ?? actual.getDb() }
})

const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const DEV = U(1)
const MATE = U(2)
const BOSS = U(3)
const OUTSIDER = U(4)
const REGION_ADMIN = U(5)
const OTHER_ADMIN = U(6)
const GRANT_HOLDER = U(7)
const OTHER_GRANT = U(8)

const NOW = '2026-08-11T12:00:00Z'
const INSTANCE = randomUUID()

let t: TestDb
let regionId = ''
let otherRegionId = ''
let unitId = ''
let otherUnitId = ''
let timed = ''
let monthly = ''
let unbudgeted = ''
let ended = ''
let foreign = ''
let timedId = ''

const ROLE_OF: Record<string, { role: string; other?: true }> = {
  [DEV]: { role: 'developer' },
  [MATE]: { role: 'developer' },
  [BOSS]: { role: 'developer' },
  [OUTSIDER]: { role: 'developer' },
  [REGION_ADMIN]: { role: 'admin' },
  [OTHER_ADMIN]: { role: 'admin', other: true },
  [GRANT_HOLDER]: { role: 'developer' },
  [OTHER_GRANT]: { role: 'developer', other: true },
}

function sessionOf(id: string): Session {
  const r = ROLE_OF[id]!
  return {
    teammateId: id,
    email: `${id}@x.test`,
    displayName: id,
    role: r.role,
    regionId: r.other ? otherRegionId : regionId,
    orgPath: r.other ? 'brb' : 'bra',
    issuedAt: new Date().toISOString(),
  } as unknown as Session
}

function ev(who: string, code: string, at = NOW) {
  const e = {
    method: 'GET',
    path: `/api/v1/me/projects/${code}/outlook`,
    context: { params: { code }, serverClock: resolveServerClock(new Date(at)) },
    node: {
      req: { method: 'GET', url: '/x', socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450', cookie: '' } },
      res: {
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
  injectTestSession(e as never, sessionOf(who))
  return e as never
}

const getReports = (who: string, code: string) =>
  (reportsOutlookHandler as (e: never) => Promise<ProjectOutlookResponse>)(ev(who, code))

const get = (who: string, code: string, at?: string) =>
  (outlookHandler as (e: never) => Promise<ProjectOutlookResponse>)(ev(who, code, at))

async function statusOf(p: Promise<unknown>): Promise<number> {
  try {
    await p
    return 200
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? 500
  }
}

async function mkProject(code: string, createdAt: string, opts: { endDate?: string; region?: 'other' } = {}): Promise<string> {
  const region = opts.region ? otherRegionId : regionId
  const unit = opts.region ? otherUnitId : unitId
  const [p] = await t.client<{ id: string }[]>`
    INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at, end_date)
    VALUES (${code}, ${'h-' + code}, ${code + ' name'}, 'billable', ${region}::uuid, ${unit}::uuid,
            ${createdAt}::timestamptz, ${opts.endDate ?? null}::timestamptz)
    RETURNING id::text AS id`
  return p!.id
}

async function assign(projectId: string, teammateId: string, role: 'manager' | 'member') {
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${projectId}::uuid, ${teammateId}::uuid, '[2026-01-01T00:00:00Z,)', ${role})`
}

async function budget(projectId: string, usd: number) {
  const [evt] = await t.client<{ id: string }[]>`
    INSERT INTO audit_event (event_type, subject_kind, subject_id, payload)
    VALUES ('allocation-created', 'project', ${projectId}::uuid, '{}'::jsonb) RETURNING id::text AS id`
  await t.client`
    INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
    VALUES ('project', ${projectId}::uuid, NULL, ${usd}, '[2026-01-01T00:00:00Z,2099-01-01T00:00:00Z)', 'baseline', ${evt!.id}::uuid)`
}

async function spend(projectId: string, who: string, at: string, usd: string, activity: string | null, region: 'other' | null = null) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: INSTANCE,
    claudeSessionId: `conv-${randomUUID().slice(0, 8)}`,
    teammateId: who,
    projectId,
    regionId: region ? otherRegionId : regionId,
    orgUnitId: region ? otherUnitId : unitId,
    costOwningUnitId: region ? otherUnitId : unitId,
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

async function request(projectId: string, who: string, amount: number, reason: string) {
  await t.client`INSERT INTO quota_request (project_id, requester_teammate_id, amount_usd, reason)
    VALUES (${projectId}::uuid, ${who}::uuid, ${amount}, ${reason})`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('bra', 'BRA') RETURNING id::text AS id`
  regionId = r!.id
  const [r2] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('brb', 'BRB') RETURNING id::text AS id`
  otherRegionId = r2!.id
  const [u] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'bra', 'default', 'BRA', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  const [u2] = await t.client<{ id: string }[]>`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${otherRegionId}::uuid, 'brb', 'default', 'BRB', 'bu', true) RETURNING id::text AS id`
  otherUnitId = u2!.id
  for (const [id, rr] of Object.entries(ROLE_OF)) {
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, signed_in_at)
      VALUES (${id}::uuid, ${'oid-' + id}, ${id + '@x.test'}, ${'Name ' + id.slice(-2)}, ${(rr.other ? otherRegionId : regionId)}::uuid,
              ${(rr.other ? otherUnitId : unitId)}::uuid, ${rr.role}, now())`
  }
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: INSTANCE,
    principalOid: `oid-${DEV}`,
    teammateId: DEV,
    projectCodeHash: 'h-OUT-TIMED',
    rawProjectCode: 'OUT-TIMED',
    tool: 'claude-code',
    sessionTokenHash: `tok-${INSTANCE}`,
    tsStart: new Date('2026-05-01T00:00:00Z'),
    regionId,
    orgUnitId: unitId,
    costOwningUnitId: unitId,
  })

  timed = 'OUT-TIMED'
  // why(invariant): end_date is exclusive (the project has ended from that instant), so a project whose last day is 31 Oct ends at 1 Nov 00:00Z.
  timedId = await mkProject(timed, '2026-07-01T08:00:00Z', { endDate: '2026-11-01T00:00:00Z' })
  monthly = 'OUT-MONTH'
  const monthlyId = await mkProject(monthly, '2026-03-01T08:00:00Z')
  unbudgeted = 'OUT-NOBUDGET'
  const unbudgetedId = await mkProject(unbudgeted, '2026-06-01T08:00:00Z')
  ended = 'OUT-ENDED'
  const endedId = await mkProject(ended, '2026-05-01T08:00:00Z', { endDate: '2026-06-30T00:00:00Z' })
  foreign = 'OUT-FOREIGN'
  const foreignId = await mkProject(foreign, '2026-07-01T08:00:00Z', { endDate: '2026-11-01T00:00:00Z', region: 'other' })

  for (const p of [timedId, monthlyId, unbudgetedId, endedId]) {
    await assign(p, DEV, 'member')
    await assign(p, MATE, 'member')
    await assign(p, BOSS, 'manager')
  }
  for (const p of [timedId, monthlyId, endedId, foreignId]) await budget(p, 1000)

  await spend(timedId, DEV, '2026-07-05T10:00:00Z', '200.000000', 'Feature work')
  await spend(timedId, DEV, '2026-08-03T10:00:00Z', '300.000000', null)
  await spend(timedId, MATE, '2026-08-10T10:00:00Z', '100.000000', 'Feature work')
  await spend(timedId, DEV, '2026-08-11T09:00:00Z', '50.000000', 'Code review')
  await spend(foreignId, DEV, '2026-08-05T10:00:00Z', '900.000000', 'Feature work', 'other')
  await spend(monthlyId, DEV, '2026-07-09T10:00:00Z', '60.000000', 'Feature work')
  await spend(monthlyId, DEV, '2026-08-04T10:00:00Z', '400.000000', 'Feature work')
  await spend(unbudgetedId, DEV, '2026-08-04T10:00:00Z', '70.000000', 'Feature work')
  await spend(endedId, DEV, '2026-06-10T10:00:00Z', '500.000000', 'Feature work')

  const assignedId = await mkProject('OUT-ASSIGNED', '2026-08-01T08:00:00Z')
  await assign(assignedId, DEV, 'member')
  await spend(assignedId, DEV, '2026-08-05T10:00:00Z', '100.000000', 'Feature work')
  await t.client`INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, assignment_id, cost_usd, tokens, record_count)
    VALUES ('2026-08-06', ${MATE}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, ${assignedId}::uuid, 'copilot-cli', 'reconciled', 'assigned', ${randomUUID()}::uuid, 25, 10, 1)`

  await grantReportAccess(t.client, GRANT_HOLDER)
  await grantReportAccess(t.client, OTHER_GRANT)
  await request(timedId, DEV, 400, 'Cutover week')
  await request(timedId, MATE, 100, 'Extra research')
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('project outlook route', () => {
  it('answers a member with a project that has an end date: figures, sentence, chart and breakdowns come from one frame', async () => {
    const o = await get(DEV, timed)
    expect(o.frame).toMatchObject({ kind: 'project', from: '2026-07-01', to: '2026-10-31', today: '2026-08-11', days_total: 123, days_gone: 42 })
    expect(o.budget_usd).toBe('4000.00')
    expect(o.used_usd).toBe('650.00')
    expect(o.used_pct).toBe(16)
    expect(o.time_gone_pct).toBe(34)
    expect(o.forecast_end_usd).toBe('2964.29')
    expect(o.sentence).toBe('OUT-TIMED name has used 16% of its AI budget with 34% of its time gone. At this pace it ends at $2,964 of $4,000.')
    expect(o.chart.actual[0]).toEqual({ x: 0, usd: 0, partial: false })
    expect(o.chart.actual.at(-1)).toEqual({ x: 42, usd: 650, partial: true })
    expect(o.chart.actual.at(-2)).toMatchObject({ x: 41, usd: 600, partial: false })
    expect(o.chart.forecast).toEqual({ from: { x: 42, usd: 650 }, to: { x: 123, usd: 2964.29 } })
    expect(o.chart.pace_end_usd).toBe(4000)
    expect(o.chart.table.length).toBeGreaterThan(1)
    expect(o.chart.aria_label).toContain('$650')
  })

  it('shows spend with no kind of work as its own row and splits tools by how the spend got here', async () => {
    const o = await get(DEV, timed)
    expect(Object.fromEntries(o.by_kind.map((k) => [k.label, k.cost_usd]))).toEqual({
      'Kind of work not given': '300.00',
      'Feature work': '300.00',
      'Code review': '50.00',
    })
    expect(o.by_kind.find((k) => k.activity === null)?.cost_usd).toBe('300.00')
    expect(o.by_tool).toHaveLength(1)
    expect(o.by_tool[0]).toMatchObject({ tool: 'claude-code', label: 'Claude Code', total_usd: '650.00' })
    expect(o.by_tool[0]!.bases.map((b) => b.basis)).toEqual(['tagged'])
    expect(o.by_kind.reduce((a, k) => a + Number(k.cost_usd), 0)).toBe(650)
  })

  it('labels each tool and splits spend placed by an assignment from spend the person tagged', async () => {
    const o = await get(DEV, 'OUT-ASSIGNED')
    expect(o.by_tool.map((r) => [r.label, r.total_usd, r.bases.map((b) => b.basis)])).toEqual([
      ['Claude Code', '100.00', ['tagged']],
      ['GitHub Copilot', '25.00', ['assignment']],
    ])
    expect(o.used_usd).toBe('125.00')
  })

  it('hides the requests from a member and gives a project manager the count, the sum and what approving all leaves', async () => {
    const member = await get(DEV, timed)
    expect(member.requests).toBeNull()
    expect(member.viewer.can_decide).toBe(false)
    expect(member.sentence).not.toContain('wait')

    const boss = await get(BOSS, timed)
    expect(boss.viewer.can_decide).toBe(true)
    expect(boss.requests?.items.map((r) => r.reason)).toEqual(['Cutover week', 'Extra research'])
    expect(boss.requests?.total_usd).toBe('500.00')
    expect(boss.requests?.leaves_usd).toBe('4850.00')
    expect(boss.requests?.leaves_line).toBe('Approving all requests as asked adds $500 a month and leaves $4,850 to spend to the end.')
    expect(boss.sentence.endsWith('2 requests wait for you.')).toBe(true)
  })

  it('lets an admin of the project region decide requests too', async () => {
    const o = await get(REGION_ADMIN, timed)
    expect(o.viewer.can_decide).toBe(true)
    expect(o.requests?.items).toHaveLength(2)
  })

  it('frames the current month for a project with no end date, against that month budget', async () => {
    const o = await get(DEV, monthly)
    expect(o.frame).toMatchObject({ kind: 'month', from: '2026-08-01', to: '2026-08-31', days_total: 31, days_gone: 11 })
    expect(o.used_usd).toBe('400.00')
    expect(o.budget_usd).toBe('1000.00')
    expect(o.sentence.startsWith("OUT-MONTH name has used 40% of this month's AI budget with 35% of the month gone.")).toBe(true)
  })

  it('says so when a project has no budget and draws no budget or pace line', async () => {
    const o = await get(DEV, unbudgeted)
    expect(o.budget_usd).toBeNull()
    expect(o.used_pct).toBeNull()
    expect(o.sentence).toBe('OUT-NOBUDGET name has spent $70 this month. No AI budget is set for it.')
    expect(o.chart.budget_usd).toBeNull()
    expect(o.chart.pace_end_usd).toBeNull()
    expect(o.requests).toBeNull()
  })

  it('reports an ended project against its whole span and gives no forecast', async () => {
    const o = await get(DEV, ended)
    expect(o.project.ended).toBe(true)
    expect(o.forecast_end_usd).toBeNull()
    expect(o.chart.forecast).toBeNull()
    // why(invariant): end_date 30 Jun 00:00Z is exclusive, so the project's last day, and the frame's, is 29 Jun.
    expect(o.frame).toMatchObject({ from: '2026-05-01', to: '2026-06-29' })
    expect(o.sentence).toBe('OUT-ENDED name ended on Jun 29, 2026 having used 25% of its AI budget ($500 of $2,000).')
  })

  it('starts a project at its first day of spend when that is earlier than its creation', async () => {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at, end_date)
      VALUES ('OUT-EARLY', 'h-OUT-EARLY', 'early name', 'billable', ${regionId}::uuid, ${unitId}::uuid,
              '2026-08-01T08:00:00Z', '2026-12-31T00:00:00Z') RETURNING id::text AS id`
    await assign(p!.id, DEV, 'member')
    await t.client`INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, tool, usage_provenance, basis, cost_usd, tokens, record_count)
      VALUES ('2026-07-20', ${DEV}::uuid, ${regionId}::uuid, ${unitId}::uuid, ${unitId}::uuid, ${p!.id}::uuid, 'claude-code', 'otel-emitted', 'own-tag', 5, 10, 1)`
    const o = await get(DEV, 'OUT-EARLY')
    expect(o.frame.from).toBe('2026-07-20')
  })

  it('refuses a non-member, a member of another region, and an admin of another region with 404', async () => {
    expect(await statusOf(get(OUTSIDER, timed))).toBe(404)
    expect(await statusOf(get(DEV, foreign))).toBe(404)
    expect(await statusOf(get(REGION_ADMIN, foreign))).toBe(404)
    expect(await statusOf(get(OTHER_ADMIN, timed))).toBe(404)
  })

  it('refuses a report-grant holder who is not a member: the reports depth has its own route', async () => {
    expect(await statusOf(get(GRANT_HOLDER, timed))).toBe(404)
  })

  it('never carries another region project spend into a project it can read', async () => {
    const o = await get(DEV, timed)
    expect(o.used_usd).toBe('650.00')
    const other = await get(OTHER_ADMIN, foreign)
    expect(other.used_usd).toBe('900.00')
  })

  it('gives a reports-grant holder who is not a member the outlook, without requests or the requests clause', async () => {
    const o = await getReports(GRANT_HOLDER, timed)
    expect(o.used_usd).toBe('650.00')
    expect(o.sentence).toBe(
      'OUT-TIMED name has used 16% of its AI budget with 34% of its time gone. At this pace it ends at $2,964 of $4,000.',
    )
    expect(o.requests).toBeNull()
    expect(o.viewer.can_decide).toBe(false)
    expect(o.by_kind.length).toBe(3)
    expect(o.by_tool[0]!.tool).toBe('claude-code')
  })

  it('a report grant reaches the whole company on the reports route, and a caller with no grant is refused', async () => {
    expect(await statusOf(getReports(OTHER_GRANT, timed))).toBe(200)
    expect(await statusOf(getReports(OUTSIDER, timed))).toBe(403)
  })

  it('reads a project started nine months ago from the rollup, live only for the recent window', async () => {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id, created_at, end_date)
      VALUES ('OUT-LONG', 'h-OUT-LONG', 'OUT-LONG name', 'billable', ${regionId}::uuid, ${unitId}::uuid,
              '2025-11-11T08:00:00Z', '2027-01-01T00:00:00Z') RETURNING id::text AS id`
    await assign(p!.id, DEV, 'member')
    await spend(p!.id, DEV, '2025-11-15T10:00:00Z', '5.000000', 'Feature work')
    await spend(p!.id, DEV, '2025-12-05T10:00:00Z', '111.000000', 'Feature work')
    await spend(p!.id, DEV, '2026-03-10T10:00:00Z', '222.000000', null)
    await spend(p!.id, MATE, '2026-07-20T10:00:00Z', '33.000000', 'Feature work')
    await buildUsageRollup(t.db)

    const capture: CapturingDb = createCapturingDb(t.url)
    hoisted.db = capture.db
    let o: ProjectOutlookResponse
    try {
      capture.drain()
      o = await get(DEV, 'OUT-LONG')
    } finally {
      hoisted.db = undefined
    }
    const statements = capture.drain()
    await capture.end()

    // why(invariant): an end of 1 Jan 00:00Z is exclusive, so the last day is 31 Dec and January is not one of the frame's months.
    expect(o.frame).toMatchObject({ from: '2025-11-11', to: '2026-12-31' })
    expect(o.used_usd).toBe('371.00')
    expect(Object.fromEntries(o.by_kind.map((k) => [k.label, k.cost_usd]))).toEqual({
      'Feature work': '149.00',
      'Kind of work not given': '222.00',
    })
    // why(invariant): the first, partial month collapses onto the project's start, inside the frame, so its dollars open the cumulative line and stay in the total.
    expect(o.chart.actual.find((a) => a.usd === 5)).toBeDefined()
    expect(o.chart.actual.find((a) => a.usd === 116)).toBeDefined()
    expect(o.chart.actual.length).toBeLessThan(o.frame.days_gone)
    expect(statements.length).toBeLessThanOrEqual(9)
    const horizon = '2026-06-10T00:00:00.000Z'
    const isInstant = (x: unknown) => typeof x === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T00:00:00[.]000Z$/.test(x)
    // why(invariant): the two small corrections of the older months read the per-day ledger from the project's start (one row per person, tool and day), never the usage view; every other instant a statement carries starts at the horizon.
    const corrections = '2025-11-11T00:00:00.000Z'
    const liveStarts = statements.flatMap((st) => st.params.filter(isInstant) as string[]).filter((x) => x !== corrections)
    expect(liveStarts.every((x) => x >= horizon)).toBe(true)
    expect(statements.some((st) => st.text.includes('usage_rollup_daily') && st.params.includes('2025-11-11'))).toBe(true)
  })
})

describe('the frame budget reads every project budget as an amount a month', () => {
  let monthlyProject = ''
  const allocate = async (usd: number, range: string, kind: 'baseline' | 'top-up') => {
    const [evt] = await t.client<{ id: string }[]>`
      INSERT INTO audit_event (event_type, subject_kind, subject_id, payload)
      VALUES ('allocation-created', 'project', ${monthlyProject}::uuid, '{}'::jsonb) RETURNING id::text AS id`
    await t.client`
      INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${monthlyProject}::uuid, NULL, ${usd}, ${range}::tstzrange, ${kind}, ${evt!.id}::uuid)`
  }

  beforeAll(async () => {
    monthlyProject = await mkProject('OUT-MONTHLY-READ', '2026-06-01T08:00:00Z', { endDate: '2026-12-31T00:00:00Z' })
    await allocate(1000, '[2026-06-16T00:00:00Z,2027-01-01T00:00:00Z)', 'baseline')
    await allocate(500, '[2026-11-01T00:00:00Z,2026-12-01T00:00:00Z)', 'top-up')
  })

  const usdOf = async (fromDay: string, toDay: string) => (await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay, toDay }, NOW)).budgetUsd

  it('counts a $1,000 baseline from 16 Jun to 31 Dec once in every month the dates touch, and a one-month top-up only in its month', async () => {
    expect(await usdOf('2026-10-01', '2026-10-31')).toBe(1000)
    expect(await usdOf('2026-10-01', '2026-12-31')).toBe(3500)
    expect(await usdOf('2026-06-01', '2026-12-31')).toBe(7500)
    expect(await usdOf('2026-10-20', '2026-11-05')).toBe(2500)
  })

  it('reads a month by overlap: a baseline starting mid-month counts for that whole month, and a month before it has none', async () => {
    expect(await usdOf('2026-06-01', '2026-06-30')).toBe(1000)
    expect(await usdOf('2026-11-01', '2026-11-30')).toBe(1500)
    expect(await usdOf('2026-05-01', '2026-05-31')).toBe(0)
  })

  it('counts the frame months from the month of approval on that the baseline in force at approval covers: 5 of Mar to Dec (Aug to Dec), none of a frame before it', async () => {
    const at = '2026-08-11T12:00:00.000Z'
    expect((await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay: '2026-03-01', toDay: '2026-12-31' }, at)).approvalMonths).toBe(5)
    expect((await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay: '2026-03-01', toDay: '2026-07-31' }, at)).approvalMonths).toBe(0)
    expect((await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay: '2026-08-01', toDay: '2026-08-31' }, '2026-08-01T00:00:00.000Z')).approvalMonths).toBe(1)
    expect((await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay: '2026-03-01', toDay: '2026-05-31' }, at)).approvalMonths).toBe(0)
    expect((await fetchProjectFrameBudget(t.db, monthlyProject, { fromDay: '2026-03-01', toDay: '2026-12-31' }, '2026-05-15T00:00:00.000Z')).approvalMonths).toBe(0)
  })
})

describe('the frame budget counts one baseline a month, the one set last', () => {
  const allocate = async (projectId: string, usd: number, range: string, kind: 'baseline' | 'top-up') => {
    const [evt] = await t.client<{ id: string }[]>`
      INSERT INTO audit_event (event_type, subject_kind, subject_id, payload)
      VALUES ('allocation-created', 'project', ${projectId}::uuid, '{}'::jsonb) RETURNING id::text AS id`
    await t.client`
      INSERT INTO allocation (scope_type, scope_id, teammate_id, budget_usd, effective, allocation_kind, audit_event_id)
      VALUES ('project', ${projectId}::uuid, NULL, ${usd}, ${range}::tstzrange, ${kind}, ${evt!.id}::uuid)`
  }
  const usdOf = async (projectId: string, fromDay: string, toDay: string) => (await fetchProjectFrameBudget(t.db, projectId, { fromDay, toDay }, NOW)).budgetUsd

  it('$1,000 changed to $1,500 from 15 May makes May $1,500, not $2,500, and a May top-up still adds on top', async () => {
    const projectId = await mkProject('OUT-CHANGED-MID', '2026-04-01T08:00:00Z')
    await allocate(projectId, 1000, '[2026-04-01T00:00:00Z,2026-05-15T00:00:00Z)', 'baseline')
    await allocate(projectId, 1500, '[2026-05-15T00:00:00Z,2026-08-01T00:00:00Z)', 'baseline')
    expect(await usdOf(projectId, '2026-05-01', '2026-05-31')).toBe(1500)
    expect(await usdOf(projectId, '2026-04-01', '2026-06-30')).toBe(4000)
    await allocate(projectId, 200, '[2026-05-01T00:00:00Z,2026-06-01T00:00:00Z)', 'top-up')
    expect(await usdOf(projectId, '2026-05-01', '2026-05-31')).toBe(1700)
  })

  it('$50 to 15 May then $50 from 15 May is a $50 May', async () => {
    const projectId = await mkProject('OUT-SAME-MID', '2026-05-01T08:00:00Z')
    await allocate(projectId, 50, '[2026-05-01T00:00:00Z,2026-05-15T00:00:00Z)', 'baseline')
    await allocate(projectId, 50, '[2026-05-15T00:00:00Z,2026-06-01T00:00:00Z)', 'baseline')
    expect(await usdOf(projectId, '2026-05-01', '2026-05-31')).toBe(50)
  })
})
