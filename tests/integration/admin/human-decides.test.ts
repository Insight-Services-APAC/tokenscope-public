// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import splitPost from '../../../server/api/v1/allocations/[id]/split.post'
import topupsPost from '../../../server/api/v1/allocations/[id]/topups.post'
import allocationGet from '../../../server/api/v1/allocations/[id].get'
import topupWarnPut from '../../../server/api/v1/admin/settings/topup-warning.put'
import topupWarnGet from '../../../server/api/v1/admin/settings/topup-warning.get'
import lifecyclePut from '../../../server/api/v1/admin/settings/project-lifecycle.put'
import regionLifecyclePut from '../../../server/api/v1/admin/regions/[id]/project-lifecycle.put'

let t: TestDb
let regionId: string
let ouId: string
let adminId: string
let otherRegionId: string
let otherAdminId: string
let devId: string
let projectId: string
let poolId: string
const devs: string[] = []
const PERIOD = '[2030-01-01T00:00:00Z,2030-02-01T00:00:00Z)'
const TOPUP_PERIOD = '[2030-01-05T00:00:00Z,2030-01-20T00:00:00Z)'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  delete process.env.NUXT_TOPUP_WARN_USD
  const [r] = await t.db.insert(schema.region).values({ code: 'hd-r', displayName: 'HD R' }).returning()
  regionId = r!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'hd-r2', displayName: 'HD R2' }).returning()
  otherRegionId = r2!.id
  const [o2] = await t.db.insert(schema.orgUnit).values({ regionId: otherRegionId, path: 'hd2.svc', code: 'hd2-svc', displayName: 'Svc2', unitType: 'bu' }).returning()
  const [oa] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-hd-other', email: 'hd-other@x.test', displayName: 'Olga Other', role: 'admin', regionId: otherRegionId, orgUnitId: o2!.id })
    .returning()
  otherAdminId = oa!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'hd.svc', code: 'hd-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-hd-admin', email: 'hd-admin@x.test', displayName: 'Ada Admin', role: 'platform-admin', regionId, orgUnitId: ouId })
    .returning()
  adminId = a!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({ code: 'HD-PRJ', codeHash: 'h-hd-prj', displayName: 'Human Decides', type: 'billable', regionId, costOwningUnitId: ouId })
    .returning()
  projectId = p!.id
  const [evt] = await t.db
    .insert(schema.auditEvent)
    .values({ eventType: 'allocation-created', actorTeammateId: adminId, subjectKind: 'project', subjectId: projectId, payload: { seed: true } })
    .returning({ id: schema.auditEvent.id })
  const [pool] = await t.db
    .insert(schema.allocation)
    .values({ scopeType: 'project', scopeId: projectId, budgetUsd: '1000.00', effective: PERIOD, allocationKind: 'baseline', auditEventId: evt!.id })
    .returning({ id: schema.allocation.id })
  poolId = pool!.id
  for (const n of ['a', 'b']) {
    const [d] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-hd-dev-${n}`, email: `hd-dev-${n}@x.test`, role: 'developer', regionId, orgUnitId: ouId })
      .returning()
    devs.push(d!.id)
    devId = d!.id
    await t.db.insert(schema.projectAssignment).values({ projectId, teammateId: d!.id, effective: '[2020-01-01T00:00:00+00,)' })
  }
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const admin = (): Session => ({ teammateId: adminId, email: 'hd-admin@x.test', displayName: 'Ada Admin', role: 'platform-admin', regionId, orgPath: 'hd.svc' })
const otherRegionAdmin = (): Session => ({ teammateId: otherAdminId, email: 'hd-other@x.test', displayName: 'Olga Other', role: 'admin', regionId: otherRegionId, orgPath: 'hd2.svc' })
const developer = (): Session => ({ teammateId: devId, email: 'hd-dev-b@x.test', displayName: 'Dev B', role: 'developer', regionId, orgPath: 'hd.svc' })
const plainAdmin = (): Session => ({ teammateId: adminId, email: 'hd-admin@x.test', displayName: 'Ada Admin', role: 'admin', regionId, orgPath: 'hd.svc' })

function ev(opts: { method: string; id?: string; body?: unknown; session: Session }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.id ? { id: opts.id } : {} },
    node: {
      req: {
        method: opts.method,
        url: '/x',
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
  return e as unknown as Parameters<typeof splitPost>[0]
}

const overrides = async (area: string) =>
  [
    ...(await t.db.execute<{ payload: { area: string; choice: string; warning: string; sentence: string }; actor: string | null }>(sql`
      SELECT payload, actor_teammate_id::text AS actor FROM audit_event
      WHERE event_type = 'human-override' AND payload->>'area' = ${area} ORDER BY ts_recorded, id`)),
  ]

describe('item 1: per-developer caps over the project budget', () => {
  const CAPS_WARNING =
    'These caps add up to $1,600, more than the project budget of $1,000, so the budget would be used up before every cap is reached.'
  const split = (caps: string[], extra: Record<string, unknown> = {}, session: Session = admin()) =>
    splitPost(ev({ method: 'POST', id: poolId, body: { mode: 'per_dev_fixed', caps: devs.map((id, i) => ({ teammate_id: id, budget_usd: caps[i]! })), ...extra }, session })) as Promise<{ warning: string | null }>
  const savedTotal = async () =>
    Number([...(await t.db.execute<{ n: string | null }>(sql`SELECT COALESCE(SUM(budget_usd), 0)::text AS n FROM allocation WHERE scope_id = ${projectId}::uuid AND teammate_id IS NOT NULL`))][0]!.n)

  it('caps within the pool save with no warning and no override row, and an acknowledgement is ignored', async () => {
    expect((await split(['400.00', '400.00'], { acknowledged_warning: 'Not a warning that applies.' })).warning).toBeNull()
    expect(await overrides('split-caps')).toHaveLength(0)
  })

  it('caps over the pool are refused with the current warning when nothing, or a stale warning, is acknowledged', async () => {
    await expect(split(['800.00', '800.00'])).rejects.toMatchObject({ statusCode: 409, data: { warning: CAPS_WARNING } })
    await expect(split(['800.00', '800.00'], { acknowledged_warning: 'Caps add up to $9, more than the pool.' })).rejects.toMatchObject({ statusCode: 409, data: { warning: CAPS_WARNING } })
    expect(await savedTotal()).toBe(800)
    expect(await overrides('split-caps')).toHaveLength(0)
  })

  it('caps over the pool save with the right acknowledgement, and write one audit sentence', async () => {
    const r = await split(['800.00', '800.00'], { acknowledged_warning: CAPS_WARNING })
    expect(r.warning).toBe(CAPS_WARNING)
    expect(await savedTotal()).toBe(1600)
    const rows = await overrides('split-caps')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actor).toBe(adminId)
    expect(rows[0]!.payload.sentence).toBe(
      `Ada Admin chose per-developer caps of $1,600 on a project budget of $1,000 after seeing this warning: "${r.warning}"`,
    )
  })

  it('a developer and an admin of another region are still refused', async () => {
    await expect(split(['10.00', '10.00'], {}, developer())).rejects.toMatchObject({ statusCode: 403 })
    await expect(split(['10.00', '10.00'], {}, otherRegionAdmin())).rejects.toMatchObject({ statusCode: 403 })
  })

  it('the cap target must still be assigned to the project (authorisation-style check stays)', async () => {
    await expect(
      splitPost(ev({ method: 'POST', id: poolId, body: { mode: 'per_dev_fixed', caps: [{ teammate_id: adminId, budget_usd: '10.00' }] }, session: admin() })),
    ).rejects.toMatchObject({ statusCode: 422 })
  })

  it('the allocation read carries the pool total the screen warns against', async () => {
    const g = (await allocationGet(ev({ method: 'GET', id: poolId, session: admin() }))) as { pool_total_usd: number | null; topup_warn_usd: number }
    expect(g.pool_total_usd).toBe(1000)
    expect(g.topup_warn_usd).toBe(50000)
  })
})

describe('item 2: top-up amount warning, with a setting', () => {
  const topup = (amount: string, extra: Record<string, unknown> = {}, session: Session = admin()) =>
    topupsPost(ev({ method: 'POST', id: poolId, body: { budget_usd: amount, effective: TOPUP_PERIOD, ...extra }, session })) as Promise<{ id: string; warning: string | null }>
  const warn = (usd: string) => `This top-up is ${usd}. Check the amount.`
  const topupCount = async () =>
    Number([...(await t.db.execute<{ n: string }>(sql`SELECT COUNT(*)::text AS n FROM allocation WHERE scope_id = ${projectId}::uuid AND allocation_kind = 'top-up'`))][0]!.n)

  it('shows the install default of 50000 and saves at or below it without a warning', async () => {
    const g = (await topupWarnGet(ev({ method: 'GET', session: plainAdmin() }))) as { warn_usd: number; source: string }
    expect(g).toMatchObject({ warn_usd: 50000, source: 'install-default' })
    expect((await topup('50000.00')).warning).toBeNull()
    expect(await overrides('topup')).toHaveLength(0)
  })

  it('above the default it is refused without the acknowledgement, or with a stale one, and nothing is saved', async () => {
    const before = await topupCount()
    await expect(topup('60000.00')).rejects.toMatchObject({ statusCode: 409, data: { warning: warn('$60,000') } })
    await expect(topup('60000.00', { acknowledged_warning: warn('$600') })).rejects.toMatchObject({ statusCode: 409, data: { warning: warn('$60,000') } })
    expect(await topupCount()).toBe(before)
    expect(await overrides('topup')).toHaveLength(0)
  })

  it('above the default it saves with the right acknowledgement, warns, and writes one audit sentence', async () => {
    const before = await topupCount()
    const r = await topup('60000.00', { acknowledged_warning: warn('$60,000') })
    expect(r.id).toBeTruthy()
    expect(await topupCount()).toBe(before + 1)
    expect(r.warning).toBe(warn('$60,000'))
    const rows = await overrides('topup')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.payload.sentence).toBe(`Ada Admin chose a top-up of $60,000 after seeing this warning: "${r.warning}"`)
  })

  it('a developer and an admin of another region are still refused, with or without the acknowledgement', async () => {
    await expect(topup('10.00', {}, developer())).rejects.toMatchObject({ statusCode: 403 })
    // why(security): out of scope answers 404 like a missing id, so the id space is not an existence oracle.
    await expect(topup('60000.00', { acknowledged_warning: warn('$60,000') }, otherRegionAdmin())).rejects.toMatchObject({ statusCode: 404, statusMessage: 'Focused allocation not found' })
  })

  it('the code maximum stays: more than 1,000,000 is still refused', async () => {
    await expect(topup('1000000.01')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('the install default can come from the environment, and a saved admin value wins over it', async () => {
    process.env.NUXT_TOPUP_WARN_USD = '2000'
    try {
      expect((await topup('3000.00', { acknowledged_warning: warn('$3,000') })).warning).toBe(warn('$3,000'))
      await topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 5000 }, session: admin() }))
      expect((await topup('3000.00')).warning).toBeNull()
      await expect(topup('6000.00')).rejects.toMatchObject({ statusCode: 409, data: { warning: warn('$6,000') } })
    } finally {
      delete process.env.NUXT_TOPUP_WARN_USD
    }
  })

  it('changing the setting moves where the warning appears, and the change is audited', async () => {
    await expect(topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 100 }, session: plainAdmin() }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 0 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 1000001 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 0.001 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 99.5 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    await topupWarnPut(ev({ method: 'PUT', body: { warn_usd: 500 }, session: admin() }))
    const g = (await topupWarnGet(ev({ method: 'GET', session: plainAdmin() }))) as { warn_usd: number; source: string }
    expect(g).toMatchObject({ warn_usd: 500, source: 'admin' })
    expect((await topup('400.00')).warning).toBeNull()
    expect((await topup('600.00', { acknowledged_warning: warn('$600') })).warning).toBe(warn('$600'))
    const [changed] = [...(await t.db.execute<{ payload: { from: number; to: number } }>(sql`SELECT payload FROM audit_event WHERE event_type = 'topup-warning-setting-updated' ORDER BY ts_recorded DESC, id DESC LIMIT 1`))]
    expect(changed!.payload).toEqual({ from: 5000, to: 500 })
  })
})

describe('item 5: project lifecycle settings beyond the old bound', () => {
  const put = (grace: number, warn: number, extra: Record<string, unknown> = {}) =>
    lifecyclePut(ev({ method: 'PUT', body: { grace_hours: grace, warn_days: warn, ...extra }, session: admin() })) as Promise<{ grace_hours: number; warn_days: number; warning: string | null }>

  it('values inside the old bounds save with no warning', async () => {
    expect((await put(168, 90)).warning).toBeNull()
    expect(await overrides('project-lifecycle')).toHaveLength(0)
  })

  it('a longer grace period and warning window save, say what they mean, and write one audit sentence', async () => {
    const WARN =
      'Spend can arrive for 30 days after a project ends. People on a project will be warned 120 days before it ends, longer than the usual 90.'
    await expect(put(720, 120)).rejects.toMatchObject({ statusCode: 409, data: { warning: WARN } })
    await expect(put(720, 120, { acknowledged_warning: 'Spend can arrive for 3 days after a project ends.' })).rejects.toMatchObject({ statusCode: 409 })
    expect(await overrides('project-lifecycle')).toHaveLength(0)
    const r = await put(720, 120, { acknowledged_warning: WARN })
    expect(r).toMatchObject({ grace_hours: 720, warn_days: 120 })
    expect(r.warning).toBe(
      'Spend can arrive for 30 days after a project ends. People on a project will be warned 120 days before it ends, longer than the usual 90.',
    )
    const [row] = [...(await t.db.execute<{ grace_hours: number; warn_days: number }>(sql`SELECT grace_hours, warn_days FROM project_lifecycle_policy WHERE scope_type = 'platform'`))]
    expect(row).toMatchObject({ grace_hours: 720, warn_days: 120 })
    const rows = await overrides('project-lifecycle')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.payload.sentence).toBe(
      `Ada Admin chose a company grace period of 720 hours and a warning of 120 days after seeing this warning: "${r.warning}"`,
    )
  })

  it('a region override takes the same longer values and is audited too', async () => {
    const WARN = 'Spend can arrive for 8.3 days after a project ends.'
    const region = (body: Record<string, unknown>, session: Session = admin(), id = regionId) =>
      regionLifecyclePut(ev({ method: 'PUT', id, body, session })) as Promise<{ warning: string | null }>
    await expect(region({ grace_hours: 200, warn_days: 10 })).rejects.toMatchObject({ statusCode: 409, data: { warning: WARN } })
    expect(await overrides('project-lifecycle')).toHaveLength(1)
    await expect(region({ grace_hours: 200, warn_days: 10, acknowledged_warning: WARN }, otherRegionAdmin())).rejects.toMatchObject({ statusCode: 403 })
    await expect(region({ grace_hours: 200, warn_days: 10, acknowledged_warning: WARN }, developer())).rejects.toMatchObject({ statusCode: 403 })
    const r = await region({ grace_hours: 200, warn_days: 10, acknowledged_warning: WARN })
    expect(r.warning).toBe(WARN)
    expect(await overrides('project-lifecycle')).toHaveLength(2)
  })

  it('negative values, a zero warning and fractions stay refused on the server', async () => {
    await expect(put(-1, 7)).rejects.toMatchObject({ statusCode: 400 })
    await expect(put(2, 0)).rejects.toMatchObject({ statusCode: 400 })
    await expect(put(2.5, 7)).rejects.toMatchObject({ statusCode: 400 })
    await expect(regionLifecyclePut(ev({ method: 'PUT', id: regionId, body: { grace_hours: -1, warn_days: 7 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(regionLifecyclePut(ev({ method: 'PUT', id: regionId, body: { grace_hours: 2, warn_days: 0 }, session: admin() }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a region admin still cannot set the company default', async () => {
    await expect(lifecyclePut(ev({ method: 'PUT', body: { grace_hours: 720, warn_days: 7 }, session: plainAdmin() }))).rejects.toMatchObject({ statusCode: 403 })
  })
})
