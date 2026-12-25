// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import activityGet from '../../../server/api/v1/me/activity.get'
import sessionGet from '../../../server/api/v1/me/sessions/[sid]/index.get'
import dayGet from '../../../server/api/v1/me/unaccounted/[id]/index.get'
import untaggedGet from '../../../server/api/v1/me/sessions/untagged.get'
import defaultPut from '../../../server/api/v1/me/default-project.put'
import exportGet from '../../../server/api/v1/me/activity/export.get'
import { fetchActivityPage } from '../../../server/usage/activity-list'
import { fetchCountsTowards, countsTowardsKey } from '../../../server/usage/counts-towards'
import { getUnallocatedSummary } from '../../../server/utils/me-queries'
import { fetchUntaggedPressure } from '../../../server/usage/project-detail'
import { ActivityFilterQuery, type ActivityListResponse, type ActivityRow } from '../../../shared/schemas/activity'
import type { CountsTowards } from '../../../shared/usage/counts-towards'

type Handler = (e: H3Event) => unknown

let t: TestDb
let region = ''
let unitId = ''
const who: Record<'dev' | 'other' | 'admin', string> = { dev: '', other: '', admin: '' }
const proj: Record<string, string> = {}
const dayId: Record<string, string> = {}
const savedOffer = process.env.NUXT_PREVIEW_FEATURES

const day = (offset: number) => {
  const d = new Date()
  d.setUTCHours(0, 0, 0, 0)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

const S = {
  tagged: '6c000001-0000-4000-8000-000000000001',
  old: '6c000002-0000-4000-8000-000000000002',
  assigned: '6c000003-0000-4000-8000-000000000003',
  answered: '6c000004-0000-4000-8000-000000000004',
  partFrozen: '6c000005-0000-4000-8000-000000000005',
  nothing: '6c000006-0000-4000-8000-000000000006',
  today: '6c000007-0000-4000-8000-000000000007',
  other: '6c000008-0000-4000-8000-000000000008',
  twoTools: '6c000009-0000-4000-8000-000000000009',
}

const sess = (key: 'dev' | 'other'): Session =>
  ({ teammateId: who[key], email: `${key}@ct.test`, displayName: key, role: 'developer', regionId: region, orgPath: 'ct.eng', issuedAt: new Date().toISOString() }) as Session

async function get<T>(h: Handler, key: 'dev' | 'other', o: { params?: Record<string, string>; query?: Record<string, string> } = {}): Promise<T> {
  return (await h(routeEvent({ method: 'GET', session: sess(key), ...o }))) as T
}
async function status(h: Handler, key: 'dev' | 'other', params: Record<string, string>): Promise<number | null> {
  try {
    await h(routeEvent({ method: 'GET', session: sess(key), params }))
    return null
  } catch (e) {
    return (e as { statusCode?: number }).statusCode ?? -1
  }
}

async function ledgerRow(
  key: 'dev' | 'other',
  conv: string,
  offset: number,
  usd: string,
  project: string | null = null,
  basis: string | null = null,
  tool = 'claude-code',
): Promise<void> {
  const inst = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${inst}','oid-${inst}','${key}@ct.test','${who[key]}','claude-code','tok-${inst}', now(), '${region}','${unitId}','unassigned')`)
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId: inst, claudeSessionId: conv, teammateId: who[key], projectId: project, projectBasis: basis, regionId: region,
    orgUnitId: unitId, costOwningUnitId: null, tool, model: 'claude-sonnet-4-6', tokenType: 'output',
    tokens: 1000n, costUsd: usd, rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2',
    costBasis: 'telemetry-only', tsEvent: new Date(`${day(offset)}T10:00:00.000Z`),
  })
}

async function restOfDay(key: string, owner: 'dev' | 'other', offset: number, usd: number): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens)
    VALUES (${who[owner]}::uuid, ${region}::uuid, ${unitId}::uuid, ${day(offset)}::date, 'claude-code', ${usd}, 1000)
    RETURNING id::text AS id`
  dayId[key] = r!.id
}

async function assign(shares: Array<[string, number]>, from: number, to: number | null): Promise<void> {
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${who.admin}::uuid, ${day(from)}::date, ${to === null ? null : day(to)}::date)
      RETURNING id::text AS id`
    for (const [code, pct] of shares) {
      await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${proj[code]}::uuid, ${pct})`
    }
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${who.dev}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
}

async function activityOf(key: 'dev' | 'other', withCountsTowards: boolean): Promise<Map<string, ActivityRow>> {
  const page = await fetchActivityPage(t.db, who[key], ActivityFilterQuery.parse({}), { limit: 100, withCountsTowards })
  return new Map(page.rows.map((r) => [r.id, r]))
}
const shape = (ct: CountsTowards | undefined) =>
  (ct?.parts ?? []).map((p) => `${p.pct}% ${p.basis}${p.project_code ? ` ${p.project_code}` : ''}${p.project_ended ? ' (ended)' : ''}`)

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'counts-towards-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'counts-towards-test-hmac-key-padded-well-beyond-32-chars'
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`

  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('ct', 'Counts towards') RETURNING id::text AS id`
  region = r!.id
  const [root] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, NULL, 'ct'::ltree, 'ct', 'Region', 'region', false) RETURNING id::text AS id`
  const [u] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, ${root!.id}::uuid, 'ct.eng'::ltree, 'ct-eng', 'Engineering', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const [key, role] of [['dev', 'developer'], ['other', 'developer'], ['admin', 'platform-admin']] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES (${'oid-ct-' + key}, ${key + '@ct.test'}, ${key}, ${role}, ${region}::uuid, ${unitId}::uuid, true, now())
      RETURNING id::text AS id`
    who[key] = p!.id
  }
  for (const code of ['P', 'Q', 'R', 'M']) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, ${'h-ct-' + code}, ${'Project ' + code}, 'internal', ${region}::uuid, ${unitId}::uuid)
      RETURNING id::text AS id`
    proj[code] = p!.id
  }
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.M}::uuid, ${who.dev}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`

  await ledgerRow('dev', S.tagged, -3, '1.00', proj.M!, 'person-tag')
  await ledgerRow('dev', S.old, -3, '1.00', proj.M!, null)
  await ledgerRow('dev', S.assigned, -3, '1.00')
  await ledgerRow('dev', S.answered, -2, '1.00', null, 'person-none')
  await ledgerRow('dev', S.partFrozen, -9, '10.00')
  await ledgerRow('dev', S.nothing, -25, '1.00')
  await ledgerRow('dev', S.today, 0, '1.00')
  await ledgerRow('other', S.other, -3, '1.00')
  await restOfDay('devCovered', 'dev', -2, 3)
  await restOfDay('otherDay', 'other', -2, 3)

  await assign([['Q', 60], ['R', 40]], -20, -6)
  await assign([['P', 100]], -5, null)
  await t.client`UPDATE project SET end_date = ${day(-12) + 'T12:00:00.000Z'}::timestamptz WHERE id = ${proj.R}::uuid`
  await t.client`UPDATE project SET end_date = ${day(-6) + 'T12:00:00.000Z'}::timestamptz WHERE id = ${proj.Q}::uuid`
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
})

describe('counts towards, on the person\'s own activity list', () => {
  it('says the rung of the ladder that placed each row', async () => {
    const rows = await activityOf('dev', true)
    expect(shape(rows.get(S.tagged)?.counts_towards)).toEqual(['100% own-tag M'])
    expect(shape(rows.get(S.old)?.counts_towards)).toEqual(['100% before-basis M'])
    expect(shape(rows.get(S.assigned)?.counts_towards)).toEqual(['100% assigned P'])
    expect(shape(rows.get(S.answered)?.counts_towards)).toEqual(['100% own-none'])
    expect(shape(rows.get(S.nothing)?.counts_towards)).toEqual(['100% none'])
    expect(shape(rows.get(dayId.devCovered!)?.counts_towards)).toEqual(['100% assigned P'])
    for (const id of [S.tagged, S.old, S.assigned, S.answered, S.nothing]) {
      expect(rows.get(id)?.counts_towards?.frozen_project, id).toBeNull()
    }
  })

  it('says the repository placed a session, as the session list does, and not that the person tagged it', async () => {
    const REPO = '6c000099-0000-4000-8000-000000000099'
    await ledgerRow('dev', REPO, -3, '1.00', proj.M!, 'repo-binding')
    try {
      expect(shape((await activityOf('dev', true)).get(REPO)?.counts_towards)).toEqual(['100% own-repo M'])
    } finally {
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${REPO}`
    }
  })

  it('a split says each part with its percentage, and names the ended project that fixes the row', async () => {
    const row = (await activityOf('dev', true)).get(S.partFrozen)
    expect(shape(row?.counts_towards)).toEqual(['60% assigned Q (ended)', '40% none'])
    expect(row?.counts_towards?.frozen_project).toEqual({ code: 'Q', display_name: 'Project Q' })
  })

  it('is not asked for, and not sent, unless the caller says so', async () => {
    const rows = await activityOf('dev', false)
    expect(rows.size).toBeGreaterThan(0)
    for (const r of rows.values()) expect(r.counts_towards, r.id).toBeUndefined()
  })
})

describe('the routes carry it only while the ai-budget preview is on', () => {
  it('on: the list and both detail reads say where the usage counts', async () => {
    const list = await get<ActivityListResponse>(activityGet, 'dev', { query: { limit: '100' } })
    const assigned = list.rows.find((r) => r.id === S.assigned)
    expect(shape(assigned?.counts_towards)).toEqual(['100% assigned P'])

    const detail = await get<{ counts_towards?: CountsTowards }>(sessionGet, 'dev', { params: { sid: S.partFrozen } })
    expect(shape(detail.counts_towards)).toEqual(['60% assigned Q (ended)', '40% none'])
    expect(detail.counts_towards?.frozen_project?.code).toBe('Q')

    const dayDetail = await get<{ counts_towards?: CountsTowards }>(dayGet, 'dev', { params: { id: dayId.devCovered! } })
    expect(shape(dayDetail.counts_towards)).toEqual(['100% assigned P'])
  })

  it('off: the same reads answer without the field', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      const list = await get<ActivityListResponse>(activityGet, 'dev', { query: { limit: '100' } })
      expect(list.rows.length).toBeGreaterThan(0)
      for (const r of list.rows) expect(r.counts_towards, r.id).toBeUndefined()
      const detail = await get<Record<string, unknown>>(sessionGet, 'dev', { params: { sid: S.assigned } })
      expect('counts_towards' in detail).toBe(false)
      const dayDetail = await get<Record<string, unknown>>(dayGet, 'dev', { params: { id: dayId.devCovered! } })
      expect('counts_towards' in dayDetail).toBe(false)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })
})

describe('the needs-tagging list and its figures', () => {
  it('leaves out the frozen row and the answered row, and keeps what nothing places', async () => {
    const list = await get<{ sessions: { session_id: string }[]; dismissed: { sessions: { session_id: string }[] } }>(untaggedGet, 'dev')
    const ids = list.sessions.map((s) => s.session_id)
    expect(ids).toContain(S.nothing)
    expect(ids).not.toContain(S.partFrozen)
    expect(ids).not.toContain(S.answered)
    expect(ids).not.toContain(S.assigned)
  })

  it('the frozen leftover is its own figure, and the answered usage is decided, not needs-tagging', async () => {
    const { unallocated } = await getUnallocatedSummary(t.db, who.dev, `${day(-40)}T00:00:00.000Z`, 0, `${day(1)}T00:00:00.000Z`)
    expect(Number(unallocated.frozen_cost_usd)).toBeCloseTo(4, 2)
    expect(unallocated.frozen_count).toBe(1)
    expect(Number(unallocated.dismissed_cost_usd)).toBeCloseTo(1, 2)
    expect(Number(unallocated.untagged_cost_usd)).toBeCloseTo(1, 2)
    expect(Number(unallocated.total_cost_usd)).toBeCloseTo(
      Number(unallocated.tagged_cost_usd) + Number(unallocated.untagged_cost_usd) + Number(unallocated.dismissed_cost_usd)
        + Number(unallocated.untaggable_cost_usd) + Number(unallocated.frozen_cost_usd),
      2,
    )
  })

  it("a project page's untagged figure for its members follows the same rule", async () => {
    const window = { startIso: `${day(-40)}T00:00:00.000Z`, endIso: `${day(1)}T00:00:00.000Z` }
    expect(await fetchUntaggedPressure(t.db, proj.M!, window)).toEqual({ conversations: 1, cost_usd: '1.00', tokens: 1000 })
  })

  it('a person with nothing frozen gets no such figure', async () => {
    const { unallocated } = await getUnallocatedSummary(t.db, who.other, `${day(-40)}T00:00:00.000Z`, 0, `${day(1)}T00:00:00.000Z`)
    expect('frozen_cost_usd' in unallocated).toBe(false)
    expect('frozen_count' in unallocated).toBe(false)
  })
})

describe('a second person sees none of the first person\'s assignment', () => {
  it('their own rows on the same days say "nothing"', async () => {
    const rows = await activityOf('other', true)
    expect([...rows.keys()].sort()).toEqual([S.other, dayId.otherDay!].sort())
    expect(shape(rows.get(S.other)?.counts_towards)).toEqual(['100% none'])
    expect(shape(rows.get(dayId.otherDay!)?.counts_towards)).toEqual(['100% none'])
  })

  it('asking for the first person\'s rows by id finds nothing', async () => {
    const found = await fetchCountsTowards(t.db, who.other, { sessionIds: [S.assigned, S.partFrozen], dayIds: [dayId.devCovered!] })
    expect(found.size).toBe(0)
    expect(await status(sessionGet, 'other', { sid: S.assigned })).toBe(404)
    expect(await status(dayGet, 'other', { id: dayId.devCovered! })).toBe(404)
  })
})

describe('the "on a budget" and project filters say what the column says', () => {
  const listed = async (key: 'dev' | 'other', query: Record<string, string>): Promise<string[]> =>
    (await get<ActivityListResponse>(activityGet, key, { query: { limit: '100', ...query } })).rows.map((r) => r.id).sort()
  const inFile = async (key: 'dev' | 'other', query: Record<string, string>): Promise<string[]> =>
    (await get<string>(exportGet, key, { query }))
      .split('\n')
      .slice(1)
      .filter((l) => l.length > 0)
      .map((l) => l.split(',')[1]!.replace(/^"|"$/g, ''))
      .sort()
  const sorted = (...ids: string[]) => [...ids].sort()

  it('on a budget: the person\'s own tags and everything a default or an assignment places', async () => {
    expect(await listed('dev', { tagged: 'tagged' })).toEqual(
      sorted(S.tagged, S.old, S.assigned, S.partFrozen, S.today, dayId.devCovered!),
    )
    expect(await listed('dev', { tagged: 'tagged', kind: 'provider-day' })).toEqual([dayId.devCovered!])
  })

  it('not on a budget: what nothing places, the person\'s own "not on a project", and the part a dead share leaves', async () => {
    expect(await listed('dev', { tagged: 'untagged' })).toEqual(sorted(S.answered, S.partFrozen, S.nothing))
    expect(await listed('dev', { tagged: 'untagged', kind: 'provider-day' })).toEqual([])
  })

  it('a project lists what counts towards it, by tag or by assignment, and nothing after its share died', async () => {
    expect(await listed('dev', { project: 'P' })).toEqual(sorted(S.assigned, S.today, dayId.devCovered!))
    expect(await listed('dev', { project: 'M' })).toEqual(sorted(S.tagged, S.old))
    expect(await listed('dev', { project: 'Q' })).toEqual([S.partFrozen])
    expect(await listed('dev', { project: 'R' })).toEqual([])
  })

  it('pages the filtered list without losing or repeating a row', async () => {
    const seen: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 10; i++) {
      const page = await get<ActivityListResponse>(activityGet, 'dev', {
        query: { limit: '2', tagged: 'tagged', ...(cursor ? { cursor } : {}) },
      })
      seen.push(...page.rows.map((r) => r.id))
      if (!page.has_more || !page.next_cursor) break
      cursor = page.next_cursor
    }
    expect(seen.length).toBe(6)
    expect([...seen].sort()).toEqual(sorted(S.tagged, S.old, S.assigned, S.partFrozen, S.today, dayId.devCovered!))
  })

  it('the CSV holds the rows the page lists under the same filter', async () => {
    const filters: Record<string, string>[] = [{ tagged: 'tagged' }, { tagged: 'untagged' }, { project: 'P' }, { project: 'Q' }]
    for (const query of filters) {
      expect(await inFile('dev', query), JSON.stringify(query)).toEqual(await listed('dev', query))
    }
  })

  it('a second person, whom nothing places, is on no budget and on no project', async () => {
    expect(await listed('other', { tagged: 'tagged' })).toEqual([])
    expect(await listed('other', { project: 'P' })).toEqual([])
    expect(await listed('other', { tagged: 'untagged' })).toEqual(sorted(S.other, dayId.otherDay!))
    expect(await inFile('other', { tagged: 'tagged' })).toEqual([])
  })

  it('off: the filters test the row\'s own tag, as they always did, on the page and in the CSV', async () => {
    await t.client`UPDATE preview_feature_setting SET ai_budget = false WHERE key = 'policy'`
    try {
      const untagged = sorted(S.assigned, S.answered, S.partFrozen, S.nothing, S.today, dayId.devCovered!)
      expect(await listed('dev', { tagged: 'tagged' })).toEqual(sorted(S.tagged, S.old))
      expect(await listed('dev', { tagged: 'untagged' })).toEqual(untagged)
      expect(await listed('dev', { project: 'P' })).toEqual([])
      expect(await inFile('dev', { tagged: 'tagged' })).toEqual(sorted(S.tagged, S.old))
      expect(await inFile('dev', { tagged: 'untagged' })).toEqual(untagged)
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true WHERE key = 'policy'`
    }
  })

  it('the reader keeps the two meanings apart by its option, not by the switch', async () => {
    const f = ActivityFilterQuery.parse({ tagged: 'untagged' })
    const own = await fetchActivityPage(t.db, who.dev, f, { limit: 100 })
    expect(own.rows.map((r) => r.id)).toContain(S.assigned)
    const resolved = await fetchActivityPage(t.db, who.dev, f, { limit: 100, resolvedFilters: true })
    expect(resolved.rows.map((r) => r.id)).not.toContain(S.assigned)
    const withColumn = await fetchActivityPage(t.db, who.dev, f, { limit: 100, withCountsTowards: true })
    expect(withColumn.rows.map((r) => r.id).sort()).toEqual(resolved.rows.map((r) => r.id).sort())
  })
})

describe('a tool filter narrows a row\'s parts to the money the row shows', () => {
  beforeAll(async () => {
    await ledgerRow('dev', S.twoTools, -3, '1.00', proj.M!, 'person-tag')
    await ledgerRow('dev', S.twoTools, -3, '3.00', null, null, 'copilot-cli')
  })
  const row = async (query: Record<string, string>) =>
    (await get<ActivityListResponse>(activityGet, 'dev', { query: { limit: '100', ...query } })).rows.find((r) => r.id === S.twoTools)

  it('unfiltered, the conversation is weighted across both tools', async () => {
    const r = await row({})
    expect(r?.cost_usd).toBe('4.00')
    expect(shape(r?.counts_towards)).toEqual(['75% assigned P', '25% own-tag M'])
    const detail = await get<{ counts_towards?: CountsTowards }>(sessionGet, 'dev', { params: { sid: S.twoTools } })
    expect(shape(detail.counts_towards)).toEqual(['75% assigned P', '25% own-tag M'])
  })

  it('filtered to one tool, the parts are of that tool\'s dollars only', async () => {
    const code = await row({ tool: 'claude-code' })
    expect(code?.cost_usd).toBe('1.00')
    expect(shape(code?.counts_towards)).toEqual(['100% own-tag M'])
    const cli = await row({ tool: 'copilot-cli' })
    expect(cli?.cost_usd).toBe('3.00')
    expect(shape(cli?.counts_towards)).toEqual(['100% assigned P'])
  })

  it('the tool filter and the budget filter read the same rows of the conversation', async () => {
    expect((await row({ tool: 'copilot-cli', project: 'P' }))?.id).toBe(S.twoTools)
    expect(await row({ tool: 'claude-code', project: 'P' })).toBeUndefined()
    expect(await row({ tool: 'copilot-cli', tagged: 'untagged' })).toBeUndefined()
  })
})

describe('the person\'s own default comes before an assignment', () => {
  it('today\'s untagged usage moves from the assignment to the default once one is saved', async () => {
    const key = countsTowardsKey('session', S.today)
    const before = await fetchCountsTowards(t.db, who.dev, { sessionIds: [S.today], dayIds: [] })
    expect(shape(before.get(key))).toEqual(['100% assigned P'])

    await defaultPut(routeEvent({ method: 'PUT', session: sess('dev'), body: { shares: [{ projectId: proj.M, pct: 100 }], tool: '*' } }))

    const after = await fetchCountsTowards(t.db, who.dev, { sessionIds: [S.today], dayIds: [] })
    expect(shape(after.get(key))).toEqual(['100% own-default M'])
    const earlier = await fetchCountsTowards(t.db, who.dev, { sessionIds: [S.assigned], dayIds: [] })
    expect(shape(earlier.get(countsTowardsKey('session', S.assigned)))).toEqual(['100% assigned P'])
  })
})
