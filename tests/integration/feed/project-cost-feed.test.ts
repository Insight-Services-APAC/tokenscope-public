// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { Session } from '../../../server/utils/auth'
import type { ProjectCostFeed } from '../../../shared/system-access/types'
import { fetchProjectChargebackSeries } from '../../../server/reporting/project-chargeback'
import { completeOneProjectSpend } from '../../../server/usage/complete-spend'
import { withRlsContext } from '../../../server/db/rls'
import { getActivityTypes } from '../../../server/utils/me-queries'
import feedHandler from '../../../server/api/v1/feed/project-costs.get'
import listHandler from '../../../server/api/v1/admin/system-clients/index.get'
import createHandler from '../../../server/api/v1/admin/system-clients/index.post'
import revokeHandler from '../../../server/api/v1/admin/system-clients/[id]/revoke.post'

let t: TestDb
let regionA = ''
let regionB = ''
let unitA = ''
let unitB = ''
let alice = ''
let bob = ''
let carol = ''
let adminId = ''
let regionAdminId = ''
let devId = ''
let projA1 = ''
let projA2 = ''
let projB1 = ''

const CLOCK = '2026-06-10T12:00:00.000Z'
const WINDOW = 'from=2026-05-01&to=2026-06-01'

interface Hdrs {
  [k: string]: unknown
}

function rawEvent(opts: { method: string; path: string; headers?: Record<string, string>; params?: Record<string, string>; body?: unknown }) {
  const resHeaders: Hdrs = {}
  const e = {
    method: opts.method,
    path: opts.path,
    context: { params: opts.params ?? {}, serverClock: resolveServerClock(new Date(CLOCK)) },
    node: {
      req: {
        method: opts.method,
        url: opts.path,
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', 'content-type': 'application/json', ...(opts.headers ?? {}) }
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
  return { event: e as unknown as Parameters<typeof feedHandler>[0], resHeaders }
}

const feed = (token: string | null, query = WINDOW) =>
  rawEvent({ method: 'GET', path: `/x?${query}`, headers: token ? { authorization: `Bearer ${token}` } : {} })

const callFeed = (token: string | null, query = WINDOW) => feedHandler(feed(token, query).event) as unknown as Promise<ProjectCostFeed>

const statusOf = (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: { statusCode?: number }) => e.statusCode,
  )

const sess = (teammateId: string, role: string): Session =>
  ({ teammateId, email: 'x@x.test', displayName: 'X', role, regionId: regionA, orgPath: 'fa', issuedAt: new Date().toISOString() }) as unknown as Session

function adminEvent(session: Session, method: string, body?: unknown, id?: string) {
  const { event } = rawEvent({
    method,
    path: '/x',
    headers: { origin: 'http://localhost:3450' },
    params: id ? { id } : {},
    body,
  })
  injectTestSession(event, session)
  return event
}

interface Created {
  id: string
  token: string
  token_hint: string
}
const createClient = async (body: Record<string, unknown>) =>
  (await createHandler(adminEvent(sess(adminId, 'platform-admin'), 'POST', body))) as unknown as Created

async function bill(tm: string, day: string, usd: number) {
  await t.db.insert(schema.actualSpend).values({
    teammateId: tm,
    date: day,
    tool: 'claude-code',
    inputTokens: 0n,
    outputTokens: 0n,
    costUsd: usd.toFixed(6),
    chargebackExempt: false,
  })
}

async function otel(tm: string, unit: string, region: string, day: string, usd: number, project: string | null, activity: string | null) {
  const instanceId = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId,
    principalOid: `oid-${instanceId}`,
    teammateId: tm,
    projectCodeHash: 'h-feed',
    rawProjectCode: 'FEED',
    tool: 'claude-code',
    tsStart: new Date(`${day}T00:00:00.000Z`),
    regionId: region,
    orgUnitId: unit,
    costOwningUnitId: unit,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId,
    teammateId: tm,
    projectId: project,
    regionId: region,
    orgUnitId: unit,
    costOwningUnitId: unit,
    tool: 'claude-code',
    model: 'opus',
    tokenType: 'output',
    tokens: 1000n,
    costUsd: usd.toFixed(6),
    fidelityTier: 'tier-1',
    costBasis: 'estimated',
    billingLane: 'provider-billed',
    activity,
    tsEvent: new Date(`${day}T10:00:00.000Z`),
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'feed-test-hmac-key-padded-well-beyond-32-chars'

  const [ra] = await t.db.insert(schema.region).values({ code: 'fa', displayName: 'Feed A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'fb', displayName: 'Feed B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const unit = async (region: string, path: string) => {
    const [u] = await t.db
      .insert(schema.orgUnit)
      .values({ regionId: region, path, code: path, displayName: path, unitType: 'bu', isCostOwningUnit: true })
      .returning()
    return u!.id
  }
  unitA = await unit(regionA, 'fa')
  unitB = await unit(regionB, 'fb')
  const mate = async (name: string, region: string, unitId: string, role = 'developer') => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-feed-${name}`, email: `${name}@feed.test`, displayName: name, role, regionId: region, orgUnitId: unitId, isActive: true })
      .returning()
    return tm!.id
  }
  alice = await mate('alice', regionA, unitA)
  bob = await mate('bob', regionA, unitA)
  carol = await mate('carol', regionB, unitB)
  adminId = await mate('admin', regionA, unitA, 'platform-admin')
  regionAdminId = await mate('regionadmin', regionA, unitA, 'admin')
  devId = await mate('dev', regionA, unitA)

  const proj = async (code: string, region: string, unitId: string) => {
    const [p] = await t.db
      .insert(schema.project)
      .values({ code, codeHash: `h-${code}`, displayName: `Project ${code}`, type: 'billable', regionId: region, costOwningUnitId: unitId })
      .returning()
    return p!.id
  }
  projA1 = await proj('FEED-A1', regionA, unitA)
  projA2 = await proj('FEED-A2', regionA, unitA)
  projB1 = await proj('FEED-B1', regionB, unitB)

  await bill(alice, '2026-05-05', 200)
  await otel(alice, unitA, regionA, '2026-05-05', 30, projA1, 'research')
  await otel(alice, unitA, regionA, '2026-05-05', 10, projA2, null)
  await otel(alice, unitA, regionA, '2026-05-05', 20, null, null)
  await bill(bob, '2026-05-06', 90)
  await otel(bob, unitA, regionA, '2026-05-06', 45, projA1, 'Research')
  await bill(bob, '2026-05-07', 70)
  await bill(carol, '2026-05-05', 60)
  await otel(carol, unitB, regionB, '2026-05-05', 25, projB1, 'support and operations')
  await otel(alice, unitA, regionA, '2026-05-08', 3, projA2, 'Notes about Jane at Acme')
  await bill(carol, '2026-04-03', 70)
  await otel(carol, unitB, regionB, '2026-04-03', 7, projA2, 'research')
  await bill(carol, '2026-04-10', 40)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('the system identity admin routes', () => {
  it('refuse everyone but a platform admin', async () => {
    for (const s of [sess(devId, 'developer'), sess(regionAdminId, 'admin')]) {
      expect(await statusOf(Promise.resolve(listHandler(adminEvent(s, 'GET'))))).toBe(403)
      expect(
        await statusOf(Promise.resolve(createHandler(adminEvent(s, 'POST', { name: 'x', scope_kind: 'regions', region_ids: [regionA] })))),
      ).toBe(403)
      expect(await statusOf(Promise.resolve(revokeHandler(adminEvent(s, 'POST', undefined, randomUUID()))))).toBe(403)
    }
  })

  it('creates an identity, shows the token once, and stores only its hash', async () => {
    const c = await createClient({ name: 'Timesheets', scope_kind: 'regions', region_ids: [regionA] })
    expect(c.token).toMatch(/^tsk_[A-Za-z0-9_-]{43}$/)
    expect(c.token_hint).toBe(c.token.slice(-4))
    const [row] = await t.client`SELECT token_hash, token_hint FROM system_client WHERE id = ${c.id}::uuid`
    expect(row!.token_hash).not.toContain(c.token)
    expect(row!.token_hash).toMatch(/^[0-9a-f]{64}$/)
    const list = (await listHandler(adminEvent(sess(adminId, 'platform-admin'), 'GET'))) as unknown as { clients: Array<Record<string, unknown>> }
    const mine = list.clients.find((x) => x.id === c.id)!
    expect(JSON.stringify(list)).not.toContain(c.token)
    expect(JSON.stringify(list)).not.toContain(row!.token_hash as string)
    expect(mine.token_hint).toBe(c.token_hint)
    const [aud] = await t.client`SELECT payload::text AS p FROM audit_event WHERE event_type = 'system-client-created' AND subject_id = ${c.id}::uuid`
    expect(aud!.p).not.toContain(c.token)
  })

  it('refuses a scope that names nothing, both kinds, or a region that does not exist', async () => {
    const admin = sess(adminId, 'platform-admin')
    for (const body of [
      { name: 'x', scope_kind: 'regions', region_ids: [] },
      { name: 'x', scope_kind: 'regions', region_ids: [regionA], project_ids: [projA1] },
      { name: 'x', scope_kind: 'regions', region_ids: ['9a1e0000-0000-4000-8000-000000000999'] },
      { name: 'x', scope_kind: 'projects', project_ids: ['9a1e0000-0000-4000-8000-000000000998'] },
    ]) {
      expect(await statusOf(Promise.resolve(createHandler(adminEvent(admin, 'POST', body))))).toBe(400)
    }
  })

  it('revokes, audits once, and answers 404 for an unknown id', async () => {
    const c = await createClient({ name: 'To revoke', scope_kind: 'regions', region_ids: [regionA] })
    const admin = sess(adminId, 'platform-admin')
    const first = (await revokeHandler(adminEvent(admin, 'POST', undefined, c.id))) as unknown as { already_revoked: boolean }
    const again = (await revokeHandler(adminEvent(admin, 'POST', undefined, c.id))) as unknown as { already_revoked: boolean }
    expect(first.already_revoked).toBe(false)
    expect(again.already_revoked).toBe(true)
    const rows = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'system-client-revoked' AND subject_id = ${c.id}::uuid`
    expect(rows.length).toBe(1)
    expect(await statusOf(Promise.resolve(revokeHandler(adminEvent(admin, 'POST', undefined, randomUUID()))))).toBe(404)
  })
})

describe('GET /api/v1/feed/project-costs', () => {
  it('refuses a missing, malformed or unknown token with 401', async () => {
    expect(await statusOf(callFeed(null))).toBe(401)
    expect(await statusOf(callFeed('tsk_short'))).toBe(401)
    expect(await statusOf(callFeed(`tsk_${'A'.repeat(43)}`))).toBe(401)
  })

  it('gives a region scope its own projects only, by day, tool and kind of work', async () => {
    const c = await createClient({ name: 'Region A', scope_kind: 'regions', region_ids: [regionA] })
    const body = await callFeed(c.token)
    expect(body.projects.map((p) => p.code)).toEqual(['FEED-A1', 'FEED-A2'])
    expect(JSON.stringify(body)).not.toContain('FEED-B1')
    const a1 = body.projects[0]!
    expect(a1.region_code).toBe('fa')
    expect(a1.days.map((d) => d.day)).toEqual(['2026-05-05', '2026-05-06'])
    const d5 = a1.days[0]!
    expect(d5.attributed).toEqual([{ tool: 'claude-code', kind_of_work: 'research', cost_usd: '30.000000' }])
    expect(a1.days[1]!.attributed).toEqual([{ tool: 'claude-code', kind_of_work: 'research', cost_usd: '45.000000' }])
    expect(body.projects[1]!.days[0]!.attributed[0]!.kind_of_work).toBeNull()
  })

  it('sends a label that is not an activity type as other, and never the free text', async () => {
    const c = await createClient({ name: 'Free text', scope_kind: 'regions', region_ids: [regionA] })
    const body = await callFeed(c.token)
    const a2 = body.projects.find((p) => p.code === 'FEED-A2')!
    expect(a2.days.find((d) => d.day === '2026-05-08')!.attributed).toEqual([{ tool: 'claude-code', kind_of_work: 'other', cost_usd: '3.000000' }])
    expect(JSON.stringify(body).toLowerCase()).not.toContain('jane')
    expect(JSON.stringify(body).toLowerCase()).not.toContain('acme')
  })

  it('a person of another region on this region project: projects are homed by project region, unspread money by the person region (PO ruling, issue 711 Q1)', async () => {
    const a = await createClient({ name: 'Cross A', scope_kind: 'regions', region_ids: [regionA] })
    const b = await createClient({ name: 'Cross B', scope_kind: 'regions', region_ids: [regionB] })
    const q = 'from=2026-04-01&to=2026-05-01'
    const bodyA = await callFeed(a.token, q)
    const bodyB = await callFeed(b.token, q)
    const a2 = bodyA.projects.find((p) => p.code === 'FEED-A2')!
    expect(a2.days.map((d) => d.day)).toContain('2026-04-03')
    expect(a2.days.find((d) => d.day === '2026-04-03')!.attributed).toEqual([{ tool: 'claude-code', kind_of_work: 'research', cost_usd: '7.000000' }])
    expect(bodyB.projects.find((p) => p.code === 'FEED-A2')).toBeUndefined()
    const window = { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z' }
    const ctx = { userRegionId: regionA, userOrgPath: 'fa', userRole: 'global-finops' as const, userTeammateId: adminId }
    const page = await withRlsContext(t.db, ctx, (tx) => fetchProjectChargebackSeries(tx, projA2, window))
    const mine = a2.days.flatMap((d) => d.billed).reduce((s, r) => s + Number(r.cost_usd), 0)
    expect(mine).toBeCloseTo(page.totalUsd, 4)
    const notOnA = bodyA.not_on_a_project!
    const notOnB = bodyB.not_on_a_project!
    expect(Number(notOnA.anthropic_usd)).toBe(0)
    expect(Number(notOnB.anthropic_usd)).toBeGreaterThanOrEqual(40)
    expect(bodyB.projects.flatMap((p) => p.days.map((d) => d.day))).not.toContain('2026-04-03')
  })

  it('a project that shares a person with another gets the same billed cells on a page of both as on its own', async () => {
    const c = await createClient({ name: 'Shared person', scope_kind: 'regions', region_ids: [regionA] })
    const both = await callFeed(c.token)
    for (const code of ['FEED-A1', 'FEED-A2']) {
      const alone = await callFeed(c.token, `${WINDOW}&project=${code}`)
      expect(alone.projects.map((p) => p.code)).toEqual([code])
      const pick = (b: ProjectCostFeed) => b.projects.find((p) => p.code === code)!.days.map((d) => ({ day: d.day, billed: d.billed }))
      expect(pick(both)).toEqual(pick(alone))
    }
  })

  it('says settled through the end of the unbroken run from the window start, and null when the first day is not settled', async () => {
    const c = await createClient({ name: 'Settled', scope_kind: 'regions', region_ids: [regionA] })
    await t.client`DELETE FROM billed_day_coverage`
    try {
      for (let day = 1; day <= 20; day++) {
        const d = `2026-05-${String(day).padStart(2, '0')}`
        if (day !== 11) await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('anthropic', ${d}::date, now())`
        if (day >= 3) await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at) VALUES ('github', ${d}::date, now())`
      }
      const body = await callFeed(c.token)
      expect(body.settled_through.billed.anthropic).toBe('2026-05-10')
      expect(body.settled_through.billed.github).toBeNull()
    } finally {
      await t.client`DELETE FROM billed_day_coverage`
    }
  })

  it('carries no person-level field anywhere', async () => {
    const c = await createClient({ name: 'No people', scope_kind: 'regions', region_ids: [regionA] })
    const text = JSON.stringify(await callFeed(c.token))
    for (const forbidden of ['alice', 'bob', 'teammate', '@feed.test', 'email', 'hours', 'rate']) {
      expect(text.toLowerCase()).not.toContain(forbidden)
    }
  })

  it('billed project rows equal the project page chargeback figures, and rows plus not-on-a-project equal the Finance total', async () => {
    const c = await createClient({ name: 'Finance check', scope_kind: 'regions', region_ids: [regionA] })
    const body = await callFeed(c.token)
    const window = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }
    const ctx = { userRegionId: regionA, userOrgPath: 'fa', userRole: 'global-finops' as const, userTeammateId: adminId }
    let rowsTotal = 0
    for (const p of body.projects) {
      const id = p.code === 'FEED-A1' ? projA1 : projA2
      const page = await withRlsContext(t.db, ctx, (tx) => fetchProjectChargebackSeries(tx, id, window))
      const mine = p.days.flatMap((d) => d.billed).reduce((a, r) => a + Number(r.cost_usd), 0)
      expect(mine).toBeCloseTo(page.totalUsd, 4)
      rowsTotal += mine
    }
    expect(body.not_on_a_project).not.toBeNull()
    const [fin] = await t.client`SELECT COALESCE(SUM(charge_usd), 0)::float8 AS usd FROM v_finance_chargeback_month
      WHERE region_id = ${regionA}::uuid AND period_month = '2026-05-01'`
    expect(rowsTotal + Number(body.not_on_a_project!.anthropic_usd)).toBeCloseTo(fin!.usd as number, 4)
    expect(Number(body.not_on_a_project!.anthropic_usd)).toBeCloseTo(200 / 3 + 70, 4)
    expect(body.not_on_a_project!.github_usd).toBe('0.000000')
  })

  it('attributed rows sum to the project page spend', async () => {
    const c = await createClient({ name: 'Attributed check', scope_kind: 'regions', region_ids: [regionA] })
    const body = await callFeed(c.token)
    const window = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }
    for (const [code, id] of [['FEED-A1', projA1], ['FEED-A2', projA2]] as const) {
      const spend = await completeOneProjectSpend(t.db, id, window)
      const p = body.projects.find((x) => x.code === code)!
      const mine = p.days.flatMap((d) => d.attributed).reduce((a, r) => a + Number(r.cost_usd), 0)
      expect(mine).toBeCloseTo(spend.costUsd, 4)
    }
  })

  it('a project scope reads only its named project and gets no not-on-a-project amount', async () => {
    const c = await createClient({ name: 'One project', scope_kind: 'projects', project_ids: [projA1] })
    const body = await callFeed(c.token)
    expect(body.projects.map((p) => p.code)).toEqual(['FEED-A1'])
    expect(body.not_on_a_project).toBeNull()
    expect(body.not_on_a_project_reason).toBe('project_scope')
    expect('not_on_a_project' in body).toBe(true)
    const other = await callFeed(c.token, `${WINDOW}&project=FEED-A2`)
    expect(other.projects).toEqual([])
    const foreign = await callFeed(c.token, `${WINDOW}&project=FEED-B1`)
    expect(foreign.projects).toEqual([])
  })

  it('a second region has a separate scope (it never sees region A)', async () => {
    const b = await createClient({ name: 'Region B', scope_kind: 'regions', region_ids: [regionB] })
    const body = await callFeed(b.token)
    expect(body.projects.map((p) => p.code)).toEqual(['FEED-B1'])
    expect(body.projects[0]!.days[0]!.attributed[0]!.kind_of_work).toBe('support and operations')
    expect(JSON.stringify(body)).not.toContain('FEED-A')
  })

  it('pages by project code', async () => {
    const c = await createClient({ name: 'Paged', scope_kind: 'regions', region_ids: [regionA] })
    const first = await callFeed(c.token, `${WINDOW}&limit=1`)
    expect(first.projects.map((p) => p.code)).toEqual(['FEED-A1'])
    expect(first.next_after).toBe('FEED-A1')
    expect(first.not_on_a_project).not.toBeNull()
    expect(first.not_on_a_project_reason).toBeNull()
    const second = await callFeed(c.token, `${WINDOW}&limit=1&after=FEED-A1`)
    expect(second.projects.map((p) => p.code)).toEqual(['FEED-A2'])
    expect(second.next_after).toBeNull()
    expect(second.not_on_a_project).toBeNull()
    expect(second.not_on_a_project_reason).toBe('see_first_page')
    const filtered = await callFeed(c.token, `${WINDOW}&project=FEED-A1`)
    expect(filtered.not_on_a_project).toBeNull()
    expect(filtered.not_on_a_project_reason).toBe('filtered')
  })

  it('rejects an impossible day, an inverted window and a window over 62 days with 400', async () => {
    const c = await createClient({ name: 'Windows', scope_kind: 'regions', region_ids: [regionA] })
    expect(await statusOf(callFeed(c.token, 'from=2026-02-31&to=2026-03-05'))).toBe(400)
    expect(await statusOf(callFeed(c.token, 'from=2026-05-10&to=2026-05-10'))).toBe(400)
    expect(await statusOf(callFeed(c.token, 'from=2026-01-01&to=2026-06-01'))).toBe(400)
    expect(await statusOf(callFeed(c.token, ''))).toBe(400)
  })

  it('stops at once on revoke', async () => {
    const c = await createClient({ name: 'Revoked', scope_kind: 'regions', region_ids: [regionA] })
    expect(await statusOf(callFeed(c.token))).toBe(200)
    await revokeHandler(adminEvent(sess(adminId, 'platform-admin'), 'POST', undefined, c.id))
    expect(await statusOf(callFeed(c.token))).toBe(401)
    const denied = await t.client`SELECT payload::text AS p FROM audit_event WHERE event_type = 'system-client-denied' AND subject_id = ${c.id}::uuid`
    expect(denied.some((r) => (r.p as string).includes('revoked'))).toBe(true)
  })

  it('rate limits a revoked token too, and writes no audit row for it once over the limit', async () => {
    const c = await createClient({ name: 'Revoked and hammered', scope_kind: 'regions', region_ids: [regionA], rate_limit_per_minute: 2 })
    await revokeHandler(adminEvent(sess(adminId, 'platform-admin'), 'POST', undefined, c.id))
    const statuses: Array<number | undefined> = []
    for (let i = 0; i < 5; i++) statuses.push(await statusOf(callFeed(c.token)))
    expect(statuses).toEqual([401, 401, 429, 429, 429])
    const rows = await t.client`SELECT payload::text AS p FROM audit_event WHERE event_type = 'system-client-denied' AND subject_id = ${c.id}::uuid`
    expect(rows.length).toBe(2)
    expect(rows.every((r) => (r.p as string).includes('revoked'))).toBe(true)
  })

  it('rate limits per identity with 429 and Retry-After, and audits the refusal', async () => {
    const c = await createClient({ name: 'Limited', scope_kind: 'regions', region_ids: [regionA], rate_limit_per_minute: 2 })
    expect(await statusOf(callFeed(c.token))).toBe(200)
    expect(await statusOf(callFeed(c.token))).toBe(200)
    const e = feed(c.token)
    const err = await (feedHandler(e.event) as unknown as Promise<unknown>).catch((x: { statusCode?: number }) => x)
    expect((err as { statusCode?: number }).statusCode).toBe(429)
    expect(Number(e.resHeaders['retry-after'])).toBeGreaterThanOrEqual(1)
    const other = await createClient({ name: 'Unlimited by neighbour', scope_kind: 'regions', region_ids: [regionA] })
    expect(await statusOf(callFeed(other.token))).toBe(200)
    const denied = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'system-client-denied' AND subject_id = ${c.id}::uuid AND payload::text LIKE '%rate-limited%'`
    expect(denied.length).toBeGreaterThan(0)
  })

  it('audits every successful call against the identity, never with the token', async () => {
    const c = await createClient({ name: 'Audited', scope_kind: 'regions', region_ids: [regionA] })
    await callFeed(c.token)
    const rows = await t.client`SELECT actor_system, payload::text AS p FROM audit_event WHERE event_type = 'system-client-read' AND subject_id = ${c.id}::uuid`
    expect(rows.length).toBe(1)
    expect(rows[0]!.actor_system).toBe(`system-client:${c.id}`)
    expect(rows[0]!.p).not.toContain(c.token)
    const [used] = await t.client`SELECT last_used_at FROM system_client WHERE id = ${c.id}::uuid`
    expect(used!.last_used_at).not.toBeNull()
  })
})

describe('system_client_lookup and the standard kind of work', () => {
  it('returns nothing for a hash that matches no identity', async () => {
    const rows = await t.client`SELECT * FROM system_client_lookup(${'0'.repeat(64)})`
    expect(rows.length).toBe(0)
  })

  it('Support and operations is a standard global kind of work', async () => {
    const ctx = { userRegionId: regionA, userOrgPath: 'fa', userRole: 'developer' as const, userTeammateId: devId }
    const types = await withRlsContext(t.db, ctx, (tx) => getActivityTypes(tx, regionA, devId))
    expect(JSON.stringify(types).toLowerCase()).toContain('support and operations')
  })
})
