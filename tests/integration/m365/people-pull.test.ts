// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import type { DirectoryUser } from '../../../server/azure/directory'
import type { DirectoryRoster } from '../../../server/reconciliation/directory-roster'
import { runM365PeoplePull } from '../../../server/workers/m365-people-pull'
import { listedPersonSql, m365OnlyPersonSql } from '../../../server/db/person-facts'

vi.mock('../../../server/azure/m365-cost', async (orig) => {
  const real = await orig<typeof import('../../../server/azure/m365-cost')>()
  return {
    ...real,
    userUsage: vi.fn(),
    userServices: vi.fn(),
    userSessions: vi.fn(),
    spendingPolicies: vi.fn(),
    policyServices: vi.fn(),
    policyGroups: vi.fn(),
    groupUserIds: vi.fn(),
  }
})
const graph = await import('../../../server/azure/m365-cost')

let t: TestDb
const saved = { ...process.env }
const T1 = '9a1e0000-0000-4000-8000-0000000000b1'
const REGION = '9a1e0000-0000-4000-8000-0000000007a1'
const UNIT = '9a1e0000-0000-4000-8000-0000000007b1'
const ANNA = '9a1e0000-0000-4000-8000-0000000007c1'
const BO = '9a1e0000-0000-4000-8000-0000000007c2'
const DAY = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)

const ok = <T>(rows: T[]) => ({ kind: 'ok' as const, rows, duplicates: 0 })
const person = (userId: string, consumedQuantity: number) => ({ userId, consumedQuantity, sessionCount: 1, unit: 'copilotCredit' as const })
const session = (id: string, consumedQuantity: number) => ({ id, sourceSessionId: null, consumedQuantity, unit: 'copilotCredit' as const, firstActivityDateTime: null, lastActivityDateTime: null })

function dirUser(oid: string, email: string): DirectoryUser {
  return {
    oid,
    email,
    displayName: email,
    mail: email,
    upn: email,
    department: null,
    jobTitle: null,
    companyName: null,
    country: null,
    officeLocation: null,
    state: null,
    costCenter: null,
    division: null,
  }
}

function roster(users: DirectoryUser[]): DirectoryRoster {
  const byOid = new Map(users.map((u) => [u.oid, u]))
  const byEmail = new Map(users.map((u) => [u.email, u]))
  return {
    readAt: new Date(),
    users: users.length,
    byOid: (oid) => byOid.get(oid) ?? null,
    byEmail: (email) => byEmail.get(email.toLowerCase()) ?? null,
    getManager: async () => null,
    has: (oid) => byOid.has(oid),
    hasEmail: (email) => byEmail.has(email.toLowerCase()),
  }
}

function answer(rows: ReturnType<typeof person>[]) {
  vi.mocked(graph.userUsage).mockImplementation(async (day) => ok(day === DAY ? rows : []))
}

const q = async <T = Record<string, unknown>>(text: string) => [...(await t.client.unsafe(text))] as T[]

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_PREVIEW_FEATURES = 'm365-copilot'
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'm365-people', 'M365 People') ON CONFLICT (id) DO NOTHING`
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'm365people'::ltree, 'm365-people', 'M365 People', 'business_unit', true)
    ON CONFLICT (id) DO NOTHING`
}, 120_000)

afterAll(async () => {
  process.env = saved
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  vi.mocked(graph.userUsage).mockReset()
  vi.mocked(graph.userServices).mockReset().mockImplementation(async () => ok([{ id: 'cowork', consumedQuantity: 1, unit: 'copilotCredit' as const }]))
  vi.mocked(graph.userSessions).mockReset().mockImplementation(async () => ok([]))
  vi.mocked(graph.spendingPolicies).mockReset().mockImplementation(async () => ok([]))
  vi.mocked(graph.policyServices).mockReset().mockImplementation(async () => ok([]))
  vi.mocked(graph.policyGroups).mockReset().mockImplementation(async () => ok([]))
  vi.mocked(graph.groupUserIds).mockReset().mockImplementation(async () => ok([]))
  for (const tbl of [
    'm365_session',
    'm365_detail_fetch',
    'm365_person_day',
    'm365_person_map',
    'm365_user_day',
    'm365_policy_member',
    'm365_policy_service',
    'm365_policy',
    'm365_policy_read',
    'm365_read_status',
    'm365_tenant',
    'preview_feature_setting',
  ]) {
    await t.client.unsafe(`DELETE FROM ${tbl}`)
  }
  await t.client`DELETE FROM unaccounted_usage WHERE tool = 'm365-copilot'`
  await t.client`DELETE FROM teammate WHERE source = 'm365' OR id IN (${ANNA}::uuid, ${BO}::uuid)`
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', true, false)`
  await t.client`INSERT INTO m365_tenant (tenant_id, display_name) VALUES (${T1}, 'Fixture')`
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, signed_in_at)
    VALUES (${ANNA}::uuid, 'oid-anna', 'anna@example.test', 'Anna', ${REGION}::uuid, ${UNIT}::uuid, now())`
  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, source, signed_in_at)
    VALUES (${BO}::uuid, ${'bill:' + BO}, 'bo@example.test', 'Bo', ${REGION}::uuid, ${UNIT}::uuid, 'bill', NULL)`
})

const R = roster([dirUser('oid-anna', 'anna@example.test'), dirUser('oid-bo', 'bo@example.test'), dirUser('oid-cy', 'cy@example.test')])

describe('the people pull', () => {
  it('a rest-of-day row and the larger sessions for a person who breaks usage down; a person-day only for anyone else', async () => {
    answer([person('oid-anna', 3000), person('oid-bo', 10)])
    vi.mocked(graph.userSessions).mockImplementation(async () => ok([session('s-big', 2600), session('s-small', 400)]))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.skipped).toBeUndefined()
    expect(r.people).toMatchObject({ named: 2, created: 0, notIngested: 0 })

    expect(await q(`SELECT teammate_id::text AS id, credits::float AS c FROM m365_person_day ORDER BY credits DESC`)).toEqual([
      { id: ANNA, c: 3000 },
      { id: BO, c: 10 },
    ])
    expect((await q<{ id: string }>(`SELECT ms_user_id AS id FROM m365_person_map ORDER BY 1`)).map((m) => m.id)).toEqual(['oid-anna', 'oid-bo'])
    expect(await q(`SELECT signed_in_at IS NULL AS s, device_confirmed_at IS NULL AS d, provisional AS p FROM teammate WHERE id = '${BO}'`)).toEqual([
      { s: true, d: true, p: false },
    ])
    expect(await q(`SELECT ms_row_id, credits::float AS c FROM m365_session`)).toEqual([{ ms_row_id: 's-big', c: 2600 }])
    expect(await q(`SELECT teammate_id::text AS id, credits::float AS c, cost_usd::float AS usd FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([
      { id: ANNA, c: 400, usd: 0 },
    ])
    expect(await q(`SELECT state, overrun FROM m365_detail_fetch`)).toEqual([{ state: 'done', overrun: false }])
  }, 60_000)

  it('an unchanged answer writes nothing and reads no session again', async () => {
    answer([person('oid-anna', 3000), person('oid-bo', 10)])
    await runM365PeoplePull(t.db as never, { roster: R })
    const before = await q(`SELECT teammate_id, pulled_at::text FROM m365_person_day ORDER BY 1`)
    vi.mocked(graph.userSessions).mockClear()
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.days.written).toBe(0)
    expect(graph.userSessions).not.toHaveBeenCalled()
    expect(await q(`SELECT teammate_id, pulled_at::text FROM m365_person_day ORDER BY 1`)).toEqual(before)
  }, 60_000)

  it('a person Microsoft no longer names for the day loses that day', async () => {
    answer([person('oid-anna', 3000), person('oid-bo', 10)])
    await runM365PeoplePull(t.db as never, { roster: R })
    answer([person('oid-bo', 10)])
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.people.removed).toBe(1)
    expect((await q<{ id: string }>(`SELECT teammate_id::text AS id FROM m365_person_day`)).map((x) => x.id)).toEqual([BO])
    expect(await q(`SELECT 1 FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([])
    expect(await q(`SELECT 1 FROM m365_session`)).toEqual([])
  }, 60_000)

  it('creates a person the roster knows (hidden while the switch is off); counts one it does not', async () => {
    answer([person('oid-cy', 50), person('oid-ghost', 20)])
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.people).toMatchObject({ created: 1, notIngested: 1 })
    const [cy] = await q<{ id: string; source: string }>(`SELECT id::text AS id, source FROM teammate WHERE lower(email) = 'cy@example.test'`)
    expect(cy?.source).toBe('m365')
    expect(await q(`SELECT not_ingested, not_ingested_credits::float AS c FROM m365_user_day WHERE day = '${DAY}'`)).toEqual([{ not_ingested: 1, c: 20 }])

    const listed = async () =>
      [...(await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM teammate x WHERE x.id = ${cy!.id}::uuid AND ${listedPersonSql(sql`x`)}`))][0]!.n
    const only = [...(await t.db.execute<{ m: boolean }>(sql`SELECT ${m365OnlyPersonSql(sql`x`)} AS m FROM teammate x WHERE x.id = ${cy!.id}::uuid`))][0]!.m
    expect(only).toBe(true)
    expect(await listed()).toBe(1)
    await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
    expect(await listed()).toBe(0)
  }, 60_000)

  it('sessions adding up to more than the day are not used: the rest is the whole day', async () => {
    answer([person('oid-anna', 3000)])
    vi.mocked(graph.userSessions).mockImplementation(async () => ok([session('s1', 2600), session('s2', 2600)]))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.sessions.overrun).toBe(1)
    expect(await q(`SELECT overrun FROM m365_detail_fetch`)).toEqual([{ overrun: true }])
    expect(await q(`SELECT credits::float AS c FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([{ c: 3000 }])
  }, 60_000)

  it('a day lowered under its held sessions stops counting them; detail Microsoft lacks keeps the last good ones and is asked again daily', async () => {
    answer([person('oid-anna', 3000)])
    vi.mocked(graph.userSessions).mockImplementation(async () => ok([session('s-big', 2600)]))
    await runM365PeoplePull(t.db as never, { roster: R })

    answer([person('oid-anna', 2550)])
    vi.mocked(graph.userSessions).mockImplementation(async () => ({ kind: 'missing' as const, status: 404 }))
    await runM365PeoplePull(t.db as never, { roster: R })
    expect(await q(`SELECT ms_row_id, credits::float AS c FROM m365_session`)).toEqual([{ ms_row_id: 's-big', c: 2600 }])
    expect(await q(`SELECT state, overrun FROM m365_detail_fetch`)).toEqual([{ state: 'missing', overrun: true }])
    expect(await q(`SELECT credits::float AS c FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([{ c: 2550 }])

    vi.mocked(graph.userSessions).mockClear()
    await runM365PeoplePull(t.db as never, { roster: R })
    expect(graph.userSessions).not.toHaveBeenCalled()

    await t.client`UPDATE m365_detail_fetch SET fetched_at = now() - interval '2 days'`
    vi.mocked(graph.userSessions).mockImplementation(async () => ok([session('s-big', 2500)]))
    await runM365PeoplePull(t.db as never, { roster: R })
    expect(await q(`SELECT state, overrun FROM m365_detail_fetch`)).toEqual([{ state: 'done', overrun: false }])
    expect(await q(`SELECT credits::float AS c FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([{ c: 50 }])
  }, 60_000)

  it('one failing day is passed over, counted and named; the older days still arrive', async () => {
    const older = new Date(Date.parse(DAY) - 86_400_000).toISOString().slice(0, 10)
    vi.mocked(graph.userUsage).mockImplementation(async (day) =>
      day === DAY ? { kind: 'failed' as const, detail: 'HTTP 500' } : ok(day === older ? [person('oid-bo', 10)] : []))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.days.failed).toBe(1)
    expect(await q(`SELECT day::text AS day FROM m365_person_day`)).toEqual([{ day: older }])
    expect(await q(`SELECT permission, last_error, last_good_at IS NOT NULL AS good FROM m365_read_status WHERE read = 'people'`)).toEqual([
      { permission: 'error', last_error: `${DAY}: HTTP 500`, good: true },
    ])
    answer([person('oid-anna', 3000)])
    await runM365PeoplePull(t.db as never, { roster: R })
    expect(await q(`SELECT permission, last_error FROM m365_read_status WHERE read = 'people'`)).toEqual([{ permission: 'granted', last_error: null }])
  }, 60_000)

  it('five failing days in a row stop the days', async () => {
    vi.mocked(graph.userUsage).mockImplementation(async () => ({ kind: 'failed' as const, detail: 'HTTP 503' }))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r).toMatchObject({ days: { asked: 5, failed: 5, written: 0 }, stoppedBy: 'failures in a row' })
    expect(await q(`SELECT last_good_at IS NOT NULL AS good FROM m365_read_status WHERE read = 'people'`)).toEqual([{ good: false }])
  }, 60_000)

  it.each(['failures in a row', 'deadline'] as const)('a first pull that stops part-way (%s) still counts as good for the days it got', async (stoppedBy) => {
    let clock = Date.now()
    let asked = 0
    vi.mocked(graph.userUsage).mockImplementation(async () => {
      asked++
      if (asked <= 2) return ok([person('oid-anna', 10)])
      if (stoppedBy === 'deadline') clock += 86_400_000
      return { kind: 'failed' as const, detail: 'HTTP 503' }
    })
    const r = await runM365PeoplePull(t.db as never, { roster: R, now: () => clock })
    expect(r.stoppedBy).toBe(stoppedBy)
    expect(r.days).toMatchObject({ written: 2, failed: stoppedBy === 'deadline' ? 1 : 5 })
    const [status] = await q(`SELECT permission, last_error, last_good_at IS NOT NULL AS good FROM m365_read_status WHERE read = 'people'`)
    expect(status).toMatchObject({ permission: 'error', good: true })
    expect(status!.last_error).toContain('HTTP 503')
  }, 60_000)

  it('one person whose sessions cannot be read does not hold up the next', async () => {
    await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${BO}::uuid`
    answer([person('oid-anna', 4000), person('oid-bo', 3000)])
    vi.mocked(graph.userSessions).mockImplementation(async (oid) => (oid === 'oid-anna' ? { kind: 'failed' as const, detail: 'HTTP 500' } : ok([session('s-bo', 2600)])))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.sessions).toMatchObject({ read: 1, failed: 1, pending: 1 })
    expect(await q(`SELECT ms_row_id FROM m365_session`)).toEqual([{ ms_row_id: 's-bo' }])
    expect(await q(`SELECT permission, last_error FROM m365_read_status WHERE read = 'sessions'`)).toEqual([
      { permission: 'error', last_error: `one person on ${DAY}: HTTP 500` },
    ])
  }, 60_000)

  it('six heavy days of one person who cannot be read do not stop the others', async () => {
    await t.client`UPDATE teammate SET signed_in_at = now() WHERE id = ${BO}::uuid`
    vi.mocked(graph.userUsage).mockImplementation(async (day) => {
      const age = Math.round((Date.parse(DAY) - Date.parse(day)) / 86_400_000)
      return ok(age >= 0 && age < 6 ? [person('oid-anna', 4000), ...(age === 0 ? [person('oid-bo', 3000)] : [])] : [])
    })
    vi.mocked(graph.userSessions).mockImplementation(async (oid) => (oid === 'oid-anna' ? { kind: 'failed' as const, detail: 'HTTP 500' } : ok([session('s-bo', 2600)])))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.stoppedBy).toBeUndefined()
    expect(r.sessions).toMatchObject({ read: 1, failed: 1, pending: 6 })
    expect(vi.mocked(graph.userSessions).mock.calls.filter(([oid]) => oid === 'oid-anna')).toHaveLength(1)
  }, 60_000)

  it('the switch turned off during the run leaves nothing written', async () => {
    vi.mocked(graph.userUsage).mockImplementation(async (day) => {
      await t.client`UPDATE preview_feature_setting SET m365_copilot = false`
      return ok(day === DAY ? [person('oid-anna', 3000)] : [])
    })
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.skipped).toBe('switch-off')
    expect(await q(`SELECT 1 FROM m365_person_day`)).toEqual([])
    expect(await q(`SELECT 1 FROM m365_user_day`)).toEqual([])
    expect(await q(`SELECT 1 FROM unaccounted_usage WHERE tool = 'm365-copilot'`)).toEqual([])
  }, 60_000)
})

describe('the limits read', () => {
  const limited = 500

  beforeEach(() => {
    answer([])
    vi.mocked(graph.spendingPolicies).mockImplementation(async () =>
      ok([
        { '@odata.type': '#microsoft.graph.selectedGroupsSpendingPolicy' as const, id: 'p1', displayName: 'Pilot', status: 'enabled', periodLimit: 10_000, perUserLimit: limited },
        { '@odata.type': '#microsoft.graph.allUsersSpendingPolicy' as const, id: 'p2', displayName: 'Baseline', status: 'enabled', periodLimit: null, perUserLimit: null },
      ]),
    )
    vi.mocked(graph.policyServices).mockImplementation(async (id) => ok([{ serviceId: id === 'p1' ? 'cowork' : 'workIQ', state: 'enabled' }]))
    vi.mocked(graph.policyGroups).mockImplementation(async () => ok([{ id: 'g1' }]))
    vi.mocked(graph.groupUserIds).mockImplementation(async () => ok([{ id: 'oid-anna' }, { id: 'oid-stranger' }]))
  })

  it('keeps both kinds, their services and the TokenScope members of selected groups; once a day', async () => {
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.limits).toBe('ok')
    expect(await q(`SELECT id, kind, per_user_limit::float AS l FROM m365_policy ORDER BY id`)).toEqual([
      { id: 'p1', kind: 'selected-groups', l: limited },
      { id: 'p2', kind: 'all-users', l: null },
    ])
    expect(await q(`SELECT policy_id, service_id FROM m365_policy_service ORDER BY 1`)).toEqual([
      { policy_id: 'p1', service_id: 'cowork' },
      { policy_id: 'p2', service_id: 'workIQ' },
    ])
    expect(await q(`SELECT policy_id, teammate_id::text AS id FROM m365_policy_member`)).toEqual([{ policy_id: 'p1', id: ANNA }])
    expect(await q(`SELECT policies, groups FROM m365_policy_read`)).toEqual([{ policies: 'ok', groups: 'ok' }])
    expect((await runM365PeoplePull(t.db as never, { roster: R })).limits).toBe('not-due')
  }, 60_000)

  it('a refused group read keeps the tenant-wide limits and marks the count partial', async () => {
    vi.mocked(graph.policyGroups).mockImplementation(async () => ({ kind: 'denied' as const, status: 403 }))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.limits).toBe('partial')
    expect(await q(`SELECT count(*)::int AS n FROM m365_policy`)).toEqual([{ n: 2 }])
    expect(await q(`SELECT 1 FROM m365_policy_member`)).toEqual([])
    expect(await q(`SELECT policies, groups FROM m365_policy_read`)).toEqual([{ policies: 'ok', groups: 'denied' }])
  }, 60_000)

  it('one policy whose group cannot be read keeps its members, and the others are read', async () => {
    const policy = (id: string) => ({ '@odata.type': '#microsoft.graph.selectedGroupsSpendingPolicy' as const, id, displayName: id, status: 'enabled', periodLimit: 10_000, perUserLimit: limited })
    vi.mocked(graph.spendingPolicies).mockImplementation(async () => ok([policy('p1'), policy('p3')]))
    vi.mocked(graph.policyGroups).mockImplementation(async (id) => ok([{ id: `g-${id}` }]))
    vi.mocked(graph.groupUserIds).mockImplementation(async (id) => ok([{ id: id === 'g-p1' ? 'oid-anna' : 'oid-stranger' }]))
    await runM365PeoplePull(t.db as never, { roster: R })
    await t.client`UPDATE m365_policy_read SET read_at = now() - interval '2 days'`
    vi.mocked(graph.groupUserIds).mockImplementation(async (id) => (id === 'g-p1' ? { kind: 'failed' as const, detail: 'HTTP 500' } : ok([{ id: 'oid-anna' }])))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.limits).toBe('partial')
    expect(await q(`SELECT policy_id, teammate_id::text AS id FROM m365_policy_member ORDER BY 1`)).toEqual([
      { policy_id: 'p1', id: ANNA },
      { policy_id: 'p3', id: ANNA },
    ])
    expect(await q(`SELECT permission FROM m365_read_status WHERE read = 'policy_groups'`)).toEqual([{ permission: 'error' }])
  }, 60_000)

  it('a refused policy read keeps what was there and says so', async () => {
    await runM365PeoplePull(t.db as never, { roster: R })
    await t.client`UPDATE m365_policy_read SET read_at = now() - interval '2 days'`
    vi.mocked(graph.spendingPolicies).mockImplementation(async () => ({ kind: 'denied' as const, status: 403 }))
    const r = await runM365PeoplePull(t.db as never, { roster: R })
    expect(r.limits).toBe('denied')
    expect(await q(`SELECT count(*)::int AS n FROM m365_policy`)).toEqual([{ n: 2 }])
    expect(await q(`SELECT policies FROM m365_policy_read`)).toEqual([{ policies: 'denied' }])
  }, 60_000)
})
