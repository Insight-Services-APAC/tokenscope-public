// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import activityGet from '../../../server/api/v1/me/activity.get'
import activityExport from '../../../server/api/v1/me/activity/export.get'
import untaggedGet from '../../../server/api/v1/me/sessions/untagged.get'
import bulkPost from '../../../server/api/v1/me/worklist/bulk.post'
import assignPost from '../../../server/api/v1/me/m365/sessions/[id]/assign.post'
import type { ActivityListResponse, ActivityRow } from '../../../shared/schemas/activity'

let t: TestDb
let regionId = ''
let ouId = ''
let devId = ''
let otherId = ''
let projMine = ''
let projTheirs = ''
let projEnded = ''
const saved = { ...process.env }

const S_TIMED = '9a1e0000-0000-4000-8000-0000000009a1'
const S_UNTIMED = '9a1e0000-0000-4000-8000-0000000009a2'
const S_OVERRUN = '9a1e0000-0000-4000-8000-0000000009a3'
const S_OTHER = '9a1e0000-0000-4000-8000-0000000009a4'
const S_EARLY = '9a1e0000-0000-4000-8000-0000000009a5'
const DAY_PROVIDER = '9a1e0000-0000-4000-8000-0000000009b1'

const D_BUSY = '2026-03-12'
const D_EARLY = '2026-03-10'
const D_OVERRUN = '2026-03-09'

const dev = (): Session => ({ teammateId: devId, email: 'm365s-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'm365s.svc' })

const list = async (query: Record<string, string> = {}) =>
  (await activityGet(routeEvent({ method: 'GET', session: dev(), query }))) as ActivityListResponse
const walk = async (limit: number, query: Record<string, string> = {}): Promise<ActivityRow[]> => {
  const out: ActivityRow[] = []
  let cursor: string | undefined
  for (let i = 0; i < 20; i++) {
    const page = await list({ ...query, limit: String(limit), ...(cursor ? { cursor } : {}) })
    out.push(...page.rows)
    if (!page.has_more || !page.next_cursor) break
    cursor = page.next_cursor
  }
  return out
}
const assign = (id: string, body: unknown) =>
  assignPost(routeEvent({ method: 'POST', session: dev(), params: { id }, body }))
const bulk = (body: unknown) => bulkPost(routeEvent({ method: 'POST', session: dev(), body }))
const worklist = async () =>
  (await untaggedGet(routeEvent({ method: 'GET', session: dev() }))) as unknown as {
    m365_sessions?: { id: string; assign_url: string; first_at: string | null; credits: string }[]
    dismissed: { m365_sessions?: { id: string }[] }
  }
const state = async (id: string) =>
  (
    await t.client<
      { project_id: string | null; project_basis: string | null; dismissed_at: Date | null; dismissed_credits: string | null; dismissed_cost_usd: string | null; activity: string | null }[]
    >`SELECT project_id::text, project_basis, dismissed_at, dismissed_credits::text, dismissed_cost_usd::text, activity FROM m365_session WHERE id = ${id}::uuid`
  )[0]!

async function seedSession(id: string, teammateId: string, day: string, credits: number, at: { first: string; last: string } | null) {
  await t.client`
    INSERT INTO m365_session (id, teammate_id, day, ms_row_id, credits, first_at, last_at)
    VALUES (${id}::uuid, ${teammateId}::uuid, ${day}::date, ${'row-' + id}, ${credits}, ${at?.first ?? null}, ${at?.last ?? null})`
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  const [r] = await t.db.insert(schema.region).values({ code: 'm365s-r', displayName: 'M365S R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'm365s.svc', code: 'm365s-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const [d] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-m365s-dev', email: 'm365s-dev@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  devId = d!.id
  const [x] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-m365s-other', email: 'm365s-other@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  otherId = x!.id
  const mk = async (code: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: ouId }).returning()
    return p!.id
  }
  projMine = await mk('M365S-MINE')
  projTheirs = await mk('M365S-THEIRS')
  projEnded = await mk('M365S-ENDED')
  await t.client`UPDATE project SET end_date = '2026-03-01T00:00:00Z'::timestamptz WHERE id = ${projEnded}::uuid`
  for (const p of [projMine, projEnded]) {
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${p}','${devId}','[2026-01-01,2099-01-01)'::tstzrange)`)
  }
}, 120_000)

afterAll(async () => {
  process.env = saved
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  for (const tbl of ['m365_session', 'm365_detail_fetch', 'm365_price', 'preview_feature_setting']) await t.client.unsafe(`DELETE FROM ${tbl}`)
  await t.client`DELETE FROM unaccounted_usage WHERE teammate_id IN (${devId}::uuid, ${otherId}::uuid)`
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES ('9a1e0000-0000-4000-8000-0000000000f1', 'Fixture') ON CONFLICT DO NOTHING`
  await seedSession(S_TIMED, devId, D_BUSY, 3000, { first: '2026-03-12T10:00:00Z', last: '2026-03-12T10:30:00Z' })
  await seedSession(S_UNTIMED, devId, D_BUSY, 2600, null)
  await seedSession(S_EARLY, devId, D_EARLY, 2500, { first: '2026-03-10T08:00:00Z', last: '2026-03-10T08:05:00Z' })
  await seedSession(S_OVERRUN, devId, D_OVERRUN, 5000, { first: '2026-03-09T08:00:00Z', last: '2026-03-09T09:00:00Z' })
  await t.client`INSERT INTO m365_detail_fetch (teammate_id, day, state, day_credits, ms_user_ids, overrun)
    VALUES (${devId}::uuid, ${D_OVERRUN}::date, 'done', 4000, ARRAY['u-1'], true)`
  await seedSession(S_OTHER, otherId, D_BUSY, 3500, null)
  await t.client`INSERT INTO unaccounted_usage (id, teammate_id, region_id, org_unit_id, day, tool, cost_usd, source)
    VALUES (${DAY_PROVIDER}::uuid, ${devId}::uuid, ${regionId}::uuid, ${ouId}::uuid, ${D_BUSY}::date, 'claude-code', 1, 'api-reconciled')`
})

describe('activity list: Microsoft sessions as a third kind', () => {
  it('lists the caller own usable sessions, ranked above the day other records, with Microsoft time or none', async () => {
    const rows = (await list({ limit: '50' })).rows
    expect(rows.map((r) => `${r.kind}:${r.id}`)).toEqual([
      `m365-session:${S_TIMED}`,
      `m365-session:${S_UNTIMED}`,
      `provider-day:${DAY_PROVIDER}`,
      `m365-session:${S_EARLY}`,
    ])
    const timed = rows[0]! as Extract<ActivityRow, { kind: 'm365-session' }>
    expect(timed).toMatchObject({ tool: 'm365-copilot', tokens: null, credits: '3000.0000', cost_usd: '0.00', ts_first: '2026-03-12T10:00:00.000Z', ts_last: '2026-03-12T10:30:00.000Z', dismissed: false, attributed: false })
    const untimed = rows[1]! as Extract<ActivityRow, { kind: 'm365-session' }>
    expect(untimed.ts_first).toBeNull()
    expect(untimed.ts_last).toBeNull()
    expect(rows.some((r) => r.id === S_OVERRUN || r.id === S_OTHER)).toBe(false)
  })

  it('pages across all three kinds with nothing skipped or repeated', async () => {
    const whole = (await walk(50)).map((r) => r.id)
    for (const limit of [1, 2, 3]) expect((await walk(limit)).map((r) => r.id)).toEqual(whole)
  })

  it('prices the credits at the month, and an unpriced month is $0 with the credits carrying it', async () => {
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-03-01', 0.01)`
    const priced = (await list({ kind: 'm365-session' })).rows.find((r) => r.id === S_TIMED)!
    expect(priced.cost_usd).toBe('30.00')
  })

  it('the export leaves an unpriced month dollar cell empty, never 0.00, and keeps its credits', async () => {
    const csv = async (): Promise<string[]> => {
      const body = (await activityExport(routeEvent({ method: 'GET', session: dev(), query: { kind: 'm365-session' } }))) as string
      const lines = body.trim().split('\n')
      const header = lines[0]!.split(',')
      const row = lines.find((l) => l.includes(S_TIMED))!.split(',')
      return [row[header.indexOf('cost_usd')]!, row[header.indexOf('credits')]!]
    }
    const [usd, credits] = await csv()
    expect(usd).toBe('')
    expect(Number(credits)).toBeGreaterThan(0)
    await t.client`INSERT INTO m365_price (kind, effective_month, usd_per_unit) VALUES ('credit', '2026-03-01', 0.01)`
    expect((await csv())[0]).toBe('30.00')
  })

  it('filters by kind, by a tool that is not Microsoft, and by placement', async () => {
    expect((await walk(50, { kind: 'm365-session' })).every((r) => r.kind === 'm365-session')).toBe(true)
    expect(await walk(50, { kind: 'm365-session', tool: 'claude-code' })).toEqual([])
    expect((await walk(50, { tool: 'm365-copilot' })).map((r) => r.id)).toEqual([S_TIMED, S_UNTIMED, S_EARLY])
    await assign(S_TIMED, { project_id: projMine })
    expect((await walk(50, { kind: 'm365-session', tagged: 'tagged' })).map((r) => r.id)).toEqual([S_TIMED])
    expect((await walk(50, { kind: 'm365-session', tagged: 'untagged' })).map((r) => r.id)).toEqual([S_UNTIMED, S_EARLY])
    expect((await walk(50, { kind: 'm365-session', project: 'M365S-MINE' })).map((r) => r.id)).toEqual([S_TIMED])
    expect((await walk(50, { kind: 'm365-session', from: '2026-03-11' })).map((r) => r.id)).toEqual([S_TIMED, S_UNTIMED])
  })

  it('switch off: no session in the list, and the kind filter matches nothing', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    expect((await walk(50)).some((r) => r.kind === 'm365-session')).toBe(false)
    expect(await walk(50, { kind: 'm365-session' })).toEqual([])
  })
})

describe('assign route', () => {
  it('tags the caller own session, with an activity, and stamps updated_at', async () => {
    const before = await t.client`SELECT updated_at FROM m365_session WHERE id = ${S_TIMED}::uuid`
    await assign(S_TIMED, { project_id: projMine, activity: 'Research' })
    expect(await state(S_TIMED)).toMatchObject({ project_id: projMine, project_basis: 'person-tag', activity: 'Research' })
    const after = await t.client`SELECT updated_at FROM m365_session WHERE id = ${S_TIMED}::uuid`
    expect(new Date(after[0]!.updated_at).getTime()).toBeGreaterThan(new Date(before[0]!.updated_at).getTime())
  })

  it('answers 404 for another person session and for a session of an overrun day', async () => {
    await expect(assign(S_OTHER, { project_id: projMine })).rejects.toMatchObject({ statusCode: 404 })
    await expect(assign(S_OVERRUN, { project_id: projMine })).rejects.toMatchObject({ statusCode: 404 })
    expect((await state(S_OTHER)).project_id).toBeNull()
  })

  it('refuses a project the person is not a member of, and one that has ended', async () => {
    await expect(assign(S_TIMED, { project_id: projTheirs })).rejects.toMatchObject({ statusCode: 403 })
    await expect(assign(S_TIMED, { project_id: projEnded })).rejects.toMatchObject({ statusCode: 409 })
    expect((await state(S_TIMED)).project_id).toBeNull()
  })

  it('answers 404 while the switch is off', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    await expect(assign(S_TIMED, { project_id: projMine })).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('worklist: untagged list and bulk decisions', () => {
  it('lists untagged, undismissed sessions with their assign route; none of an overrun day or another person', async () => {
    const w = await worklist()
    expect((w.m365_sessions ?? []).map((s) => s.id).sort()).toEqual([S_EARLY, S_TIMED, S_UNTIMED].sort())
    const untimed = w.m365_sessions!.find((s) => s.id === S_UNTIMED)!
    expect(untimed).toMatchObject({ first_at: null, assign_url: `/api/v1/me/m365/sessions/${S_UNTIMED}/assign`, credits: '2600.0000' })
    await assign(S_TIMED, { project_id: projMine })
    expect(((await worklist()).m365_sessions ?? []).some((s) => s.id === S_TIMED)).toBe(false)
  })

  it('bulk dismiss records what it was about, and restore clears it', async () => {
    const res = (await bulk({ action: 'dismiss', m365_sessions: [S_TIMED, S_UNTIMED] })) as { m365_sessions?: number; total: number }
    expect(res).toMatchObject({ m365_sessions: 2, total: 2 })
    expect(await state(S_TIMED)).toMatchObject({ project_basis: 'person-none', dismissed_credits: '3000.0000', dismissed_cost_usd: '0.000000' })
    expect((await state(S_TIMED)).dismissed_at).not.toBeNull()
    const w = await worklist()
    expect((w.m365_sessions ?? []).map((s) => s.id)).toEqual([S_EARLY])
    expect((w.dismissed.m365_sessions ?? []).map((s) => s.id).sort()).toEqual([S_TIMED, S_UNTIMED].sort())

    await bulk({ action: 'restore', m365_sessions: [S_TIMED] })
    expect(await state(S_TIMED)).toMatchObject({ project_basis: null, dismissed_credits: null, dismissed_cost_usd: null, dismissed_at: null })
    expect(((await worklist()).m365_sessions ?? []).map((s) => s.id).sort()).toEqual([S_EARLY, S_TIMED].sort())
  })

  it('bulk tag goes through the same gates; a session already tagged cannot be dismissed (409)', async () => {
    await bulk({ action: 'tag', m365_sessions: [S_EARLY], project_id: projMine })
    expect((await state(S_EARLY)).project_id).toBe(projMine)
    await expect(bulk({ action: 'dismiss', m365_sessions: [S_EARLY] })).rejects.toMatchObject({ statusCode: 409 })
  })

  it('only_undecided skips a Microsoft session decided elsewhere and tags the open one', async () => {
    await t.client`UPDATE m365_session SET activity = 'research' WHERE id = ${S_EARLY}::uuid`
    const res = (await bulk({ action: 'tag', m365_sessions: [S_EARLY, S_UNTIMED], project_id: projMine, only_undecided: true })) as {
      m365_sessions?: number
      skipped_decided?: number
    }
    expect(res).toMatchObject({ m365_sessions: 1, skipped_decided: 1 })
    expect((await state(S_EARLY)).project_id).toBeNull()
    expect((await state(S_UNTIMED)).project_id).toBe(projMine)
  })

  it('refuses another person session whole, changing nothing', async () => {
    await expect(bulk({ action: 'dismiss', m365_sessions: [S_TIMED, S_OTHER] })).rejects.toMatchObject({ statusCode: 403 })
    expect((await state(S_TIMED)).dismissed_at).toBeNull()
  })

  it('switch off: no key on the worklist, and a bulk naming one is refused', async () => {
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    const w = await worklist()
    expect('m365_sessions' in w).toBe(false)
    expect('m365_sessions' in w.dismissed).toBe(false)
    await expect(bulk({ action: 'dismiss', m365_sessions: [S_TIMED] })).rejects.toMatchObject({ statusCode: 403 })
  })
})
