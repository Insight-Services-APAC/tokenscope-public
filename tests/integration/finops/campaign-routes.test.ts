// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { H3Event } from 'h3'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock, type ServerClock } from '../../../shared/reports/clock'
import listHandler from '../../../server/api/v1/finops/campaigns/index.get'
import createHandler from '../../../server/api/v1/finops/campaigns/index.post'
import optionsHandler from '../../../server/api/v1/finops/campaigns/options.get'
import detailHandler from '../../../server/api/v1/finops/campaigns/[id].get'
import patchHandler from '../../../server/api/v1/finops/campaigns/[id].patch'
import archiveHandler from '../../../server/api/v1/finops/campaigns/[id]/archive.post'
import restoreHandler from '../../../server/api/v1/finops/campaigns/[id]/restore.post'
import addNoteHandler from '../../../server/api/v1/finops/annotations/index.post'
import removeNoteHandler from '../../../server/api/v1/finops/annotations/[id].delete'
import myCampaignsHandler from '../../../server/api/v1/me/campaigns.get'
import { AUDIENCE_GONE, NOT_STORED_BEFORE_ARCHIVE, UNKNOWN_AUDIENCE, UNREADABLE_RESULT } from '../../../server/finops/campaign-views'
import { computeCampaignResult, storeCampaignResult } from '../../../server/finops/campaign-result'
import { readCampaign } from '../../../server/finops/campaign-rows'
import type {
  CampaignAnnotation,
  CampaignDetailBody,
  CampaignListBody,
  MyCampaignsBody,
} from '../../../shared/finops/campaigns'

const failCompute = vi.hoisted(() => ({ on: false }))
vi.mock('../../../server/finops/campaign-audience', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../server/finops/campaign-audience')>()
  return {
    ...real,
    resolveAudience: async (...args: Parameters<typeof real.resolveAudience>) => {
      if (failCompute.on) await args[0].execute(sql`SELECT 1 / 0`)
      return real.resolveAudience(...args)
    },
  }
})

const CLOCK: ServerClock = resolveServerClock(new Date('2026-12-18T10:00:00.000Z'))
const PAST_START = '2026-11-10'
const FUTURE_START = '2027-01-05'
const MISSING = '9a1e0000-0000-4000-8000-00000000dead'

let t: TestDb
let regionId = ''
let otherRegionId = ''
let unitId = ''
let tinyUnitId = ''
const ids: Record<string, string> = {}
const people: { key: string; role: string; unit: 'main' | 'tiny' | 'other' }[] = [
  ...['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((key) => ({ key, role: 'developer', unit: 'main' as const })),
  { key: 'fin', role: 'developer', unit: 'main' },
  { key: 'plat', role: 'platform-admin', unit: 'main' },
  { key: 'reg', role: 'admin', unit: 'main' },
  { key: 'mgr', role: 'manager', unit: 'main' },
  { key: 'dev', role: 'developer', unit: 'main' },
  { key: 't1', role: 'developer', unit: 'tiny' },
  { key: 't2', role: 'developer', unit: 'tiny' },
  { key: 'o1', role: 'developer', unit: 'other' },
  { key: 'lapsed', role: 'developer', unit: 'other' },
]

const sess = (key: string, role: string): Session =>
  ({
    teammateId: ids[key]!,
    email: `${key}@c.test`,
    displayName: `Person ${key}`,
    role,
    regionId: key === 'o1' ? otherRegionId : regionId,
    orgPath: 'c',
    issuedAt: CLOCK.now,
  }) as unknown as Session
const finops = () => sess('fin', 'developer')
const admin = () => sess('plat', 'platform-admin')

type Handler = (e: H3Event) => Promise<unknown>
const call = async <T>(
  h: unknown,
  s: Session,
  opts: { method?: string; params?: Record<string, string>; body?: unknown } = {},
): Promise<T> => {
  const event = routeEvent({ method: opts.method ?? 'GET', session: s, params: opts.params, body: opts.body })
  event.context.serverClock = CLOCK
  return (await (h as Handler)(event)) as T
}
const status = async (p: Promise<unknown>): Promise<number> => {
  try {
    await p
    return 200
  } catch (err) {
    return (err as { statusCode?: number }).statusCode ?? 500
  }
}
const refusal = async (p: Promise<unknown>): Promise<{ status: number; detail: string }> => {
  try {
    await p
    return { status: 200, detail: '' }
  } catch (err) {
    const e = err as { statusCode?: number; data?: { detail?: string } }
    return { status: e.statusCode ?? 500, detail: String(e.data?.detail ?? '') }
  }
}

const campaignBody = (over: Record<string, unknown> = {}) => ({
  name: 'Cheaper models for routine work',
  ask: 'Keep the cost of each working day down.',
  ownerTeammateId: ids.fin!,
  lever: 'R4',
  measure: 'cost-per-active-day',
  target: { value: 8, byDay: 30 },
  startDay: PAST_START,
  decisionDay: '2027-02-08',
  audience: { kind: 'region', regionId },
  ...over,
})

const create = async (over: Record<string, unknown> = {}, s: Session = finops()) =>
  (await call<{ id: string }>(createHandler, s, { method: 'POST', body: campaignBody(over) })).id

const auditOf = async (subjectId: string) =>
  t.client<{ event_type: string; payload: Record<string, unknown>; actor: string }[]>`
    SELECT event_type, payload, actor_teammate_id::text AS actor FROM audit_event
     WHERE subject_id = ${subjectId}::uuid ORDER BY ts_recorded, id`

const usage = async (key: string, day: string, usd: number) => {
  const end = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString()
  await t.client`INSERT INTO attribution_aggregate
      (scope_type, scope_id, period_start, period_end, period_kind, tool, model, token_type, query_source, total_tokens, total_cost_usd, record_count)
    VALUES ('teammate', ${ids[key]!}::uuid, ${`${day}T00:00:00.000Z`}::timestamptz, ${end}::timestamptz, 'day',
            'claude-code', 'claude-opus-4', 'output', 'repl_main_thread', 1000, ${usd}, 1)`
}

let pastId = ''
let futureId = ''

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  regionId = (
    await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES ('cr', 'Campaign Region') RETURNING id::text AS id`
  )[0]!.id
  otherRegionId = (
    await t.client<{ id: string }[]>`
      INSERT INTO region (code, display_name) VALUES ('cr2', 'Campaign Other Region') RETURNING id::text AS id`
  )[0]!.id
  const unit = async (region: string, code: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
        VALUES (${region}::uuid, ${code}::ltree, ${code}, ${'Unit ' + code}, 'bu', true) RETURNING id::text AS id`
    )[0]!.id
  unitId = await unit(regionId, 'cmain')
  tinyUnitId = await unit(regionId, 'ctiny')
  const otherUnit = await unit(otherRegionId, 'cother')
  for (const [n, p] of people.entries()) {
    const id = `9a1e0000-0000-4000-8000-0000000c${String(n + 1).padStart(4, '0')}`
    const region = p.unit === 'other' ? otherRegionId : regionId
    const u = p.unit === 'main' ? unitId : p.unit === 'tiny' ? tinyUnitId : otherUnit
    await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
      VALUES (${id}::uuid, ${'oid-' + p.key}, ${p.key + '@c.test'}, ${'Person ' + p.key}, ${region}::uuid, ${u}::uuid, ${p.role}, true)`
    ids[p.key] = id
  }
  await grantReportAccess(t.client, ids.fin!, 'finops')
  await t.client`INSERT INTO report_access_grant (teammate_id, permission, granted_at, expires_at)
    VALUES (${ids.lapsed!}::uuid, 'finops', now() - interval '2 days', now() - interval '1 day')`
  for (const key of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
    await usage(key, '2026-11-01', 10)
    await usage(key, '2026-12-05', 5)
  }
  pastId = await create()
  futureId = await create({
    name: 'Cache reuse before the new year',
    lever: 'R3',
    measure: 'cache-reuse',
    target: { value: 0.6, byDay: 60 },
    startDay: FUTURE_START,
    decisionDay: '2027-03-06',
  })
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('FinOps campaign route guards', () => {
  const routes: [string, unknown, () => { method: string; params?: Record<string, string>; body?: unknown }][] = [
    ['list', listHandler, () => ({ method: 'GET' })],
    ['create', createHandler, () => ({ method: 'POST', body: campaignBody() })],
    ['options', optionsHandler, () => ({ method: 'GET' })],
    ['detail', detailHandler, () => ({ method: 'GET', params: { id: pastId } })],
    ['change', patchHandler, () => ({ method: 'PATCH', params: { id: pastId }, body: { name: 'Hijacked' } })],
    ['archive', archiveHandler, () => ({ method: 'POST', params: { id: pastId } })],
    ['restore', restoreHandler, () => ({ method: 'POST', params: { id: pastId } })],
    ['add note', addNoteHandler, () => ({ method: 'POST', body: { day: '2026-11-20', title: 'x', campaignId: null } })],
    ['remove note', removeNoteHandler, () => ({ method: 'DELETE', params: { id: MISSING } })],
  ]
  for (const [name, handler, opts] of routes) {
    it(`${name}: refuses developers, managers and region admins, and writes nothing`, async () => {
      const [before] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_event WHERE event_type <> 'report-scope-denied'`
      for (const [key, role] of [
        ['dev', 'developer'],
        ['mgr', 'manager'],
        ['reg', 'admin'],
      ] as const) {
        expect(await status(call(handler, sess(key, role), opts()))).toBe(403)
      }
      const [after] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM audit_event WHERE event_type <> 'report-scope-denied'`
      expect(after!.n).toBe(before!.n)
    })
  }

  it('lets a FinOps grant holder and an Admin read the list and the form options', async () => {
    for (const s of [finops(), admin()]) {
      const list = await call<CampaignListBody>(listHandler, s)
      expect(list.clock).toEqual({ today: '2026-12-18', settledThrough: '2026-12-17' })
      expect(list.campaigns.map((c) => c.campaign.id)).toContain(pastId)
      expect(await status(call(optionsHandler, s))).toBe(200)
    }
  })

  it('lets an Admin create a campaign too', async () => {
    const id = await create({ name: 'Admin campaign' }, admin())
    expect((await auditOf(id)).map((a) => [a.event_type, a.actor])).toEqual([['finops-campaign-created', ids.plat]])
    await call(archiveHandler, admin(), { method: 'POST', params: { id } })
  })
})

describe('creating a campaign', () => {
  it('stores the campaign and its first result, and audits who created it', async () => {
    const [stored] = await t.client<{ computed_through: string }[]>`
      SELECT computed_through::text FROM finops_campaign_result WHERE campaign_id = ${pastId}::uuid`
    expect(stored!.computed_through).toBe(CLOCK.settledThrough)
    const audit = await auditOf(pastId)
    expect(audit).toEqual([
      { event_type: 'finops-campaign-created', payload: { name: 'Cheaper models for routine work' }, actor: ids.fin },
    ])
  })

  it.each([
    ['a measure the lever does not move', { lever: 'R1', measure: 'cache-reuse' }, 'lever R1 is measured by'],
    [
      'a decision day before the target checkpoint',
      { target: { value: 8, byDay: 90 }, decisionDay: '2027-01-20' },
      'on or after the target checkpoint',
    ],
    ['an owner without FinOps access', { ownerTeammateId: '__dev' }, 'FinOps access or an Admin'],
    ['an owner whose FinOps grant has ended', { ownerTeammateId: '__lapsed' }, 'FinOps access or an Admin'],
    ['an owner who does not exist', { ownerTeammateId: MISSING }, 'FinOps access or an Admin'],
    ['an audience under five people', { audience: { kind: 'unit', unitId: '__tiny' } }, 'at least 5'],
    ['an audience that does not exist', { audience: { kind: 'unit', unitId: MISSING } }, 'audience was not found'],
  ])('refuses %s with 422 and a sentence that says why', async (_what, over, says) => {
    const resolved = JSON.parse(
      JSON.stringify(over).replace('__dev', ids.dev!).replace('__lapsed', ids.lapsed!).replace('__tiny', tinyUnitId),
    ) as Record<string, unknown>
    const r = await refusal(call(createHandler, finops(), { method: 'POST', body: campaignBody(resolved) }))
    expect(r.status).toBe(422)
    expect(r.detail).toContain(says)
  })

  it('refuses a malformed body with 400 and stores nothing', async () => {
    const [before] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM finops_campaign`
    expect(await status(call(createHandler, finops(), { method: 'POST', body: { ...campaignBody(), name: undefined } }))).toBe(400)
    expect(await status(call(createHandler, finops(), { method: 'POST', body: { ...campaignBody(), lever: 'R7' } }))).toBe(400)
    const [after] = await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM finops_campaign`
    expect(after!.n).toBe(before!.n)
  })
})

describe('changing a campaign', () => {
  it('before the start: changes the target, audits the changed field and works the result out again', async () => {
    await t.client`UPDATE finops_campaign_result SET computed_through = '2026-01-01' WHERE campaign_id = ${futureId}::uuid`
    const r = await call<{ changed: string[] }>(patchHandler, finops(), {
      method: 'PATCH',
      params: { id: futureId },
      body: { target: { value: 0.7, byDay: 60 } },
    })
    expect(r.changed).toEqual(['target'])
    const [row] = await t.client<{ target_value: string; computed_through: string }[]>`
      SELECT c.target_value::text, r.computed_through::text FROM finops_campaign c
        JOIN finops_campaign_result r ON r.campaign_id = c.id WHERE c.id = ${futureId}::uuid`
    expect(Number(row!.target_value)).toBe(0.7)
    expect(row!.computed_through).toBe(CLOCK.settledThrough)
    expect((await auditOf(futureId)).at(-1)).toEqual({
      event_type: 'finops-campaign-changed',
      payload: { name: 'Cache reuse before the new year', changed: ['target'] },
      actor: ids.fin,
    })
  })

  it('after the start: refuses a locked field with 409 and changes nothing', async () => {
    for (const body of [
      { lever: 'R1', measure: 'frontier-share' },
      { startDay: '2026-11-09' },
      { decisionDay: '2027-03-01' },
      { target: { value: 7, byDay: 30 } },
      { audience: { kind: 'unit', unitId } },
    ]) {
      expect(await status(call(patchHandler, finops(), { method: 'PATCH', params: { id: pastId }, body }))).toBe(409)
    }
    const r = await refusal(
      call(patchHandler, finops(), { method: 'PATCH', params: { id: pastId }, body: { startDay: '2026-11-09' } }),
    )
    expect(r.detail).toBe(
      'The campaign started on 2026-11-10, so its start day can no longer change. Its name, ask and owner still can.',
    )
    expect((await auditOf(pastId)).map((a) => a.event_type)).toEqual(['finops-campaign-created'])
  })

  it('after the start: still changes the name and the owner, and audits both', async () => {
    const r = await call<{ changed: string[] }>(patchHandler, finops(), {
      method: 'PATCH',
      params: { id: pastId },
      body: { name: 'Cheaper working days', ownerTeammateId: ids.plat },
    })
    expect(r.changed).toEqual(['name', 'ownerTeammateId'])
    expect((await auditOf(pastId)).at(-1)).toEqual({
      event_type: 'finops-campaign-changed',
      payload: { name: 'Cheaper working days', changed: ['name', 'ownerTeammateId'] },
      actor: ids.fin,
    })
  })

  it('refuses a new owner without FinOps access with 422', async () => {
    expect(
      await status(call(patchHandler, finops(), { method: 'PATCH', params: { id: pastId }, body: { ownerTeammateId: ids.dev } })),
    ).toBe(422)
  })

  it('answers 404 for an unknown campaign and 400 for a bad id', async () => {
    expect(await status(call(patchHandler, finops(), { method: 'PATCH', params: { id: MISSING }, body: { name: 'x' } }))).toBe(404)
    expect(await status(call(detailHandler, finops(), { params: { id: 'not-a-uuid' } }))).toBe(400)
  })
})

describe('a result that cannot be worked out on save', () => {
  const resultRows = async (id: string) =>
    (await t.client<{ n: number }[]>`SELECT count(*)::int AS n FROM finops_campaign_result WHERE campaign_id = ${id}::uuid`)[0]!.n

  it('keeps the create and the change, with no stored result, when the database refuses the computation', async () => {
    failCompute.on = true
    const id = await create({ name: 'Saved without a result', startDay: FUTURE_START }).finally(() => {
      failCompute.on = false
    })
    expect(await resultRows(id)).toBe(0)
    expect((await auditOf(id)).map((a) => a.event_type)).toEqual(['finops-campaign-created'])
    await call(patchHandler, finops(), { method: 'PATCH', params: { id }, body: { name: 'Saved once' } })
    expect(await resultRows(id)).toBe(1)
    failCompute.on = true
    try {
      const out = await call<{ changed: string[] }>(patchHandler, finops(), { method: 'PATCH', params: { id }, body: { name: 'Saved twice' } })
      expect(out.changed).toEqual(['name'])
      expect(await resultRows(id)).toBe(0)
    } finally {
      failCompute.on = false
    }
    const detail = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id } })
    expect(detail.campaign.name).toBe('Saved twice')
    expect(detail.result).not.toBeNull()
    await call(archiveHandler, finops(), { method: 'POST', params: { id } })
  })
})

describe('a campaign past its start', () => {
  it('returns its baseline, the checkpoints it reached and the ones still ahead', async () => {
    const body = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })
    expect(body.campaign).toMatchObject({ id: pastId, locked: true, owner: { teammateId: ids.plat, name: 'Person plat' } })
    expect(body.resultUnknown).toBeNull()
    const r = body.result!
    expect(r.windows.baselineComplete).toBe(true)
    expect(r.windows.dayIndex).toBe(37)
    expect(r.checkpoints.map((c) => [c.day, c.date, c.reached])).toEqual([
      [30, '2026-12-10', true],
      [60, '2027-01-09', false],
      [90, '2027-02-08', false],
    ])
    expect(r.baseline.primary.audience).toBeCloseTo(10, 4)
    expect(r.checkpoints[0]!.primary!.audience.after).toBeCloseTo(5, 4)
    expect(r.checkpoints[1]!.primary).toBeNull()
  })

  it('works the result out without storing it when there is no stored result', async () => {
    await t.client`DELETE FROM finops_campaign_result WHERE campaign_id = ${pastId}::uuid`
    const body = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })
    expect(body.result?.computedThrough).toBe(CLOCK.settledThrough)
    const rows = await t.client`SELECT 1 FROM finops_campaign_result WHERE campaign_id = ${pastId}::uuid`
    expect(rows.length).toBe(0)
    const list = await call<CampaignListBody>(listHandler, finops())
    const listed = list.campaigns.find((c) => c.campaign.id === pastId)!
    expect(listed).toMatchObject({ computedThrough: null, latest: null })
    expect(listed.members).toBeGreaterThanOrEqual(5)
  })

  it('never works out a result for an archived campaign that has none stored: it says so instead', async () => {
    await t.client`DELETE FROM finops_campaign_result WHERE campaign_id = ${pastId}::uuid`
    await t.client`UPDATE finops_campaign SET archived_at = now(), archived_by = ${ids.fin!}::uuid WHERE id = ${pastId}::uuid`
    try {
      const body = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })
      expect(body.campaign.archivedAt).not.toBeNull()
      expect(body.result).toBeNull()
      expect(body.resultUnknown).toBe(NOT_STORED_BEFORE_ARCHIVE)
    } finally {
      await t.client`UPDATE finops_campaign SET archived_at = NULL, archived_by = NULL WHERE id = ${pastId}::uuid`
    }
    expect((await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })).result).not.toBeNull()
  })

  it('says its result is unknown, never zeros, when the stored result cannot be read', async () => {
    await t.client`INSERT INTO finops_campaign_result (campaign_id, computed_through, body)
      VALUES (${pastId}::uuid, '2026-12-17', '{"audience": {"members": "many"}}'::jsonb)`
    const body = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })
    expect(body.result).toBeNull()
    expect(body.resultUnknown).toBe(UNREADABLE_RESULT)
    const listed = (await call<CampaignListBody>(listHandler, finops())).campaigns.find((c) => c.campaign.id === pastId)!
    expect(listed.computedThrough).toBeNull()
    const mine = await call<MyCampaignsBody>(myCampaignsHandler, sess('p1', 'developer'))
    expect(mine.campaigns.find((c) => c.id === pastId)).toMatchObject({ group: null, groupWithheld: 'no-result' })
  })
})

describe('notes on the campaign charts', () => {
  it('shows a note for this campaign and an all-campaigns note inside the chart, and leaves out one outside it', async () => {
    const own = await call<CampaignAnnotation>(addNoteHandler, finops(), {
      method: 'POST',
      body: { day: '2026-11-20', title: 'Sonnet made default', note: 'Rolled out to the region.', campaignId: pastId },
    })
    const all = await call<CampaignAnnotation>(addNoteHandler, finops(), {
      method: 'POST',
      body: { day: '2026-10-01', title: 'Price change', campaignId: null },
    })
    const outside = await call<CampaignAnnotation>(addNoteHandler, finops(), {
      method: 'POST',
      body: { day: '2026-06-01', title: 'Long before', campaignId: null },
    })
    const other = await call<CampaignAnnotation>(addNoteHandler, finops(), {
      method: 'POST',
      body: { day: '2026-11-21', title: 'Another campaign', campaignId: futureId },
    })
    expect(own).toMatchObject({ campaignId: pastId, createdBy: { teammateId: ids.fin, name: 'Person fin' } })
    const body = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: pastId } })
    expect(body.annotations.map((a) => a.id)).toEqual([all.id, own.id])
    expect(body.annotations.map((a) => a.id)).not.toContain(outside.id)
    expect(body.annotations.map((a) => a.id)).not.toContain(other.id)
    expect((await auditOf(own.id)).map((a) => a.payload)).toEqual([
      { title: 'Sonnet made default', campaignName: 'Cheaper working days' },
    ])
    expect((await auditOf(all.id)).map((a) => a.payload)).toEqual([{ title: 'Price change' }])
  })

  it('removes a note and audits the removal; an unknown note is 404', async () => {
    const note = await call<CampaignAnnotation>(addNoteHandler, finops(), {
      method: 'POST',
      body: { day: '2026-11-25', title: 'Short-lived', campaignId: pastId },
    })
    await call(removeNoteHandler, admin(), { method: 'DELETE', params: { id: note.id } })
    expect((await auditOf(note.id)).map((a) => [a.event_type, a.payload, a.actor])).toEqual([
      ['finops-annotation-added', { title: 'Short-lived', campaignName: 'Cheaper working days' }, ids.fin],
      ['finops-annotation-removed', { title: 'Short-lived', campaignName: 'Cheaper working days' }, ids.plat],
    ])
    expect(await status(call(removeNoteHandler, finops(), { method: 'DELETE', params: { id: note.id } }))).toBe(404)
  })

  it('refuses a note naming a campaign that does not exist with 422', async () => {
    expect(
      await status(call(addNoteHandler, finops(), { method: 'POST', body: { day: '2026-11-25', title: 'x', campaignId: MISSING } })),
    ).toBe(422)
  })
})

describe('My usage campaign cards', () => {
  let tinyId = ''

  beforeAll(async () => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO finops_campaign (name, ask, owner_teammate_id, lever, measure, target_value, target_day,
                                   start_day, decision_day, audience_kind, audience_unit_id, created_by)
      VALUES ('Tiny unit trial', 'Clear between tasks.', ${ids.fin!}::uuid, 'R4', 'cost-per-active-day', 8, 30,
              ${PAST_START}::date, '2027-02-08', 'unit', ${tinyUnitId}::uuid, ${ids.fin!}::uuid)
      RETURNING id::text AS id`
    tinyId = row!.id
    await t.client`DELETE FROM finops_campaign_result WHERE campaign_id = ${pastId}::uuid`
    for (const id of [pastId, tinyId]) {
      const r = await readCampaign(t.db, id)
      await storeCampaignResult(t.db, id, await computeCampaignResult(t.db, r!, CLOCK))
    }
  })

  it("shows a member the campaign with the group's figures and the next checkpoint", async () => {
    const body = await call<MyCampaignsBody>(myCampaignsHandler, sess('p1', 'developer'))
    const card = body.campaigns.find((c) => c.id === pastId)!
    expect(card).toMatchObject({
      name: 'Cheaper working days',
      dayIndex: 37,
      groupWithheld: null,
      nextCheckpoint: { day: 60, date: '2027-01-09' },
    })
    expect(card.audienceLabel).toMatch(/^Your region/)
    expect(card.group!.baseline).toBeCloseTo(10, 4)
    expect(body.campaigns.map((c) => c.id)).toContain(futureId)
  })

  it('shows a non-member nothing', async () => {
    const body = await call<MyCampaignsBody>(myCampaignsHandler, sess('o1', 'developer'))
    expect(body.campaigns).toEqual([])
  })

  it("names nobody: no audience member's or owner's name, email or id anywhere in the answer", async () => {
    const json = JSON.stringify(await call<MyCampaignsBody>(myCampaignsHandler, sess('p1', 'developer')))
    for (const p of people) {
      expect(json, p.key).not.toContain(`Person ${p.key}`)
      expect(json, p.key).not.toContain(`${p.key}@c.test`)
      expect(json, p.key).not.toContain(ids[p.key]!)
      expect(json, p.key).not.toContain(`oid-${p.key}`)
    }
  })

  it('withholds the group figures from an audience under five people', async () => {
    const body = await call<MyCampaignsBody>(myCampaignsHandler, sess('t1', 'developer'))
    const card = body.campaigns.find((c) => c.id === tinyId)!
    expect(card).toMatchObject({ group: null, groupWithheld: 'under-five' })
  })

  it("judges five people by the audience's size today, whatever count the stored result holds", async () => {
    await t.client`UPDATE finops_campaign_result SET body = jsonb_set(body, '{audience,members}', '40'::jsonb)
                    WHERE campaign_id = ${tinyId}::uuid`
    const body = await call<MyCampaignsBody>(myCampaignsHandler, sess('t1', 'developer'))
    expect(body.campaigns.find((c) => c.id === tinyId)).toMatchObject({ group: null, groupWithheld: 'under-five' })
  })

  it('stops showing a campaign once it is archived', async () => {
    await call(archiveHandler, finops(), { method: 'POST', params: { id: tinyId } })
    const body = await call<MyCampaignsBody>(myCampaignsHandler, sess('t1', 'developer'))
    expect(body.campaigns.map((c) => c.id)).not.toContain(tinyId)
  })
})

describe('archiving and restoring', () => {
  it('archives once, refuses a second archive and any change, keeps the page readable, and restores once', async () => {
    const archived = await call<{ archivedAt: string }>(archiveHandler, finops(), { method: 'POST', params: { id: futureId } })
    expect(archived.archivedAt).toBe(CLOCK.now)
    expect(await status(call(archiveHandler, finops(), { method: 'POST', params: { id: futureId } }))).toBe(409)
    expect(await status(call(patchHandler, finops(), { method: 'PATCH', params: { id: futureId }, body: { name: 'x' } }))).toBe(409)
    expect(
      await status(call(addNoteHandler, finops(), { method: 'POST', body: { day: '2027-01-10', title: 'x', campaignId: futureId } })),
    ).toBe(409)
    const page = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: futureId } })
    expect(page.campaign.archivedAt).toBe(CLOCK.now)
    const list = await call<CampaignListBody>(listHandler, finops())
    expect(list.archived.map((c) => c.campaign.id)).toContain(futureId)
    expect(list.campaigns.map((c) => c.campaign.id)).not.toContain(futureId)

    await call(restoreHandler, admin(), { method: 'POST', params: { id: futureId } })
    expect(await status(call(restoreHandler, finops(), { method: 'POST', params: { id: futureId } }))).toBe(409)
    const [row] = await t.client<{ archived_at: Date | null; archived_by: string | null }[]>`
      SELECT archived_at, archived_by FROM finops_campaign WHERE id = ${futureId}::uuid`
    expect(row).toEqual({ archived_at: null, archived_by: null })
    expect((await auditOf(futureId)).slice(-2).map((a) => [a.event_type, a.payload, a.actor])).toEqual([
      ['finops-campaign-archived', { name: 'Cache reuse before the new year' }, ids.fin],
      ['finops-campaign-restored', { name: 'Cache reuse before the new year' }, ids.plat],
    ])
  })
})

describe('a campaign whose audience is gone', () => {
  let goneId = ''

  beforeAll(async () => {
    const [u] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${regionId}::uuid, 'cgone'::ltree, 'cgone', 'Unit cgone', 'bu', true) RETURNING id::text AS id`
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO finops_campaign (name, ask, owner_teammate_id, lever, measure, target_value, target_day,
                                   start_day, decision_day, audience_kind, audience_unit_id, created_by)
      VALUES ('Gone unit trial', 'Clear between tasks.', ${ids.fin!}::uuid, 'R4', 'cost-per-active-day', 8, 30,
              ${PAST_START}::date, '2027-02-08', 'unit', ${u!.id}::uuid, ${ids.fin!}::uuid)
      RETURNING id::text AS id`
    goneId = row!.id
    await t.client`UPDATE org_unit SET retired_at = '2026-12-01T00:00:00Z' WHERE id = ${u!.id}::uuid`
  })

  afterAll(async () => {
    await call(archiveHandler, finops(), { method: 'POST', params: { id: goneId } })
  })

  it('says why on the page and gives no member count on the list, worked out or stored, never zero people', async () => {
    for (const stored of [false, true]) {
      if (stored) {
        const r = await readCampaign(t.db, goneId)
        await storeCampaignResult(t.db, goneId, await computeCampaignResult(t.db, r!, CLOCK))
      }
      const detail = await call<CampaignDetailBody>(detailHandler, finops(), { params: { id: goneId } })
      expect(detail.result, `stored ${stored}`).toBeNull()
      expect(detail.resultUnknown, `stored ${stored}`).toBe(AUDIENCE_GONE)
      const listed = (await call<CampaignListBody>(listHandler, finops())).campaigns.find((c) => c.campaign.id === goneId)!
      expect(listed, `stored ${stored}`).toMatchObject({ members: null, audienceName: UNKNOWN_AUDIENCE, latest: null, computedThrough: null })
    }
  })
})

describe('reporting-line audiences', () => {
  const MANAGER = 'Manager Mira'
  let groupId = ''

  beforeAll(async () => {
    const line = ['p1', 'p2', 'p3', 'p4', 'p5']
    await t.client`INSERT INTO reporting_line (oid, parent_oid, display_name) VALUES ('oid-mgr', NULL, ${MANAGER})`
    for (const key of line)
      await t.client`INSERT INTO reporting_line (oid, parent_oid, display_name) VALUES (${'oid-' + key}, 'oid-mgr', ${'Person ' + key})`
    await t.client`INSERT INTO reporting_line_chain (ancestor_oid, descendant_oid, depth) VALUES ('oid-mgr', 'oid-mgr', 0)`
    for (const key of line)
      await t.client`INSERT INTO reporting_line_chain (ancestor_oid, descendant_oid, depth) VALUES ('oid-mgr', ${'oid-' + key}, 1), (${'oid-' + key}, ${'oid-' + key}, 0)`
    await t.client`INSERT INTO reporting_line (oid, parent_oid, display_name) VALUES ('oid-ghost', 'oid-mgr', 'Not a teammate')`
    await t.client`INSERT INTO reporting_line_chain (ancestor_oid, descendant_oid, depth) VALUES ('oid-mgr', 'oid-ghost', 1), ('oid-ghost', 'oid-ghost', 0)`
    groupId = await create({ name: 'Reporting line trial', audience: { kind: 'group', managerOid: 'oid-mgr' } })
  })

  afterAll(async () => {
    await call(archiveHandler, finops(), { method: 'POST', params: { id: groupId } })
  })

  it('offers the reporting line and labels it by its manager, to FinOps and to an Admin', async () => {
    for (const s of [finops(), admin()]) {
      const options = await call<{ groups: { oid: string; name: string; people: number }[] }>(optionsHandler, s)
      expect(options.groups).toContainEqual({ oid: 'oid-mgr', name: MANAGER, people: 6 })
      const list = await call<CampaignListBody>(listHandler, s)
      expect(list.campaigns.find((c) => c.campaign.id === groupId)!.audienceName).toBe(`Reporting line of ${MANAGER}`)
      const detail = await call<CampaignDetailBody>(detailHandler, s, { params: { id: groupId } })
      expect(detail.campaign.audience).toEqual({ kind: 'group', managerOid: 'oid-mgr' })
      expect(detail.result!.audience).toMatchObject({ kind: 'group', id: 'oid-mgr', name: `Reporting line of ${MANAGER}`, members: 6 })
    }
  })

  it('never names the manager to the people in the line, on My usage', async () => {
    const mine = await call<MyCampaignsBody>(myCampaignsHandler, sess('p2', 'developer'))
    expect(mine.campaigns.find((c) => c.id === groupId)!.audienceLabel).toBe('Your reporting line')
    expect(JSON.stringify(mine)).not.toContain(MANAGER)
    expect(JSON.stringify(mine)).not.toContain('oid-mgr')
  })
})
