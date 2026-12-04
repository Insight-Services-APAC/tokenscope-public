// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { H3Event } from 'h3'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import sessionAssign from '../../../server/api/v1/me/sessions/[sid]/assign.post'
import dayAssign from '../../../server/api/v1/me/unaccounted/[id]/assign.post'
import bulkPost from '../../../server/api/v1/me/worklist/bulk.post'
import tagProjectsGet from '../../../server/api/v1/me/tag-projects.get'
import myProjectsGet from '../../../server/api/v1/me/projects.get'
import { sweepStaleDismissals } from '../../../server/utils/stale-dismissals'

type Handler = (e: H3Event) => unknown

let t: TestDb
let region = ''
let unitId = ''
let dev = ''
let admin = ''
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
  covered: '6a000001-0000-4000-8000-000000000001',
  partly: '6a000002-0000-4000-8000-000000000002',
  frozen: '6a000003-0000-4000-8000-000000000003',
  mixed: '6a000004-0000-4000-8000-000000000004',
  none: '6a000005-0000-4000-8000-000000000005',
  dismissed: '6a000006-0000-4000-8000-000000000006',
  swept: '6a000007-0000-4000-8000-000000000007',
  bulk: '6a000008-0000-4000-8000-000000000008',
  part: '6a000009-0000-4000-8000-000000000009',
}
const UNKNOWN_PROJECT = '6b000000-0000-4000-8000-00000000dead'

const devSession = (): Session =>
  ({ teammateId: dev, email: 'dev@oa.test', displayName: 'Dev', role: 'developer', regionId: region, orgPath: 'oa.eng', issuedAt: new Date().toISOString() }) as Session

async function call<T>(h: Handler, o: Omit<Parameters<typeof routeEvent>[0], 'session' | 'method'>): Promise<T> {
  return (await h(routeEvent({ method: 'POST', session: devSession(), ...o }))) as T
}
interface TagAnswer {
  project_id: string | null
  kept_on_ended: { project_code: string; days: number } | null
}
const tagSession = (sid: string, body: unknown) => call<TagAnswer>(sessionAssign, { params: { sid }, body })
const tagDay = (id: string, body: unknown) => call<{ tagged: true }>(dayAssign, { params: { id }, body })
interface BulkAnswer {
  sessions: number
  unaccounted: number
  total: number
  kept_on_ended: number
}
const bulk = (body: unknown) => call<BulkAnswer>(bulkPost, { body })

interface PickerProject {
  id: string
  code: string
  display_name: string
  type: string
}
async function offered(query?: Record<string, string>, session: Session = devSession()): Promise<PickerProject[]> {
  const out = (await tagProjectsGet(routeEvent({ method: 'GET', session, ...(query ? { query } : {}) }))) as { projects: PickerProject[] }
  return out.projects
}
async function memberships(): Promise<PickerProject[]> {
  const out = (await myProjectsGet(routeEvent({ method: 'GET', session: devSession() }))) as { projects: PickerProject[] }
  return out.projects
}

async function ledgerRow(conv: string, offset: number, usd: string, basis: string | null = null): Promise<void> {
  const inst = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${inst}','oid-${inst}','dev@oa.test','${dev}','claude-code','tok-${inst}', now(), '${region}','${unitId}','unassigned')`)
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  await t.db.insert(schema.attributionRecord).values({
    instanceId: inst, claudeSessionId: conv, teammateId: dev, projectId: null, projectBasis: basis, regionId: region,
    orgUnitId: unitId, costOwningUnitId: null, tool: 'claude-code', model: 'claude-sonnet-4-6', tokenType: 'output',
    tokens: 1000n, costUsd: usd, rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2',
    costBasis: 'telemetry-only', tsEvent: new Date(`${day(offset)}T10:00:00.000Z`),
  })
}

async function restOfDay(key: string, offset: number, usd: number, project: string | null = null): Promise<void> {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens, project_id, project_basis)
    VALUES (${dev}::uuid, ${region}::uuid, ${unitId}::uuid, ${day(offset)}::date, 'claude-code', ${usd}, 1000,
            ${project}::uuid, ${project === null ? null : 'person-tag'})
    RETURNING id::text AS id`
  dayId[key] = r!.id
}

async function assign(project: string, from: number, to: number | null): Promise<void> {
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${admin}::uuid, ${day(from)}::date, ${to === null ? null : day(to)}::date)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${project}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${dev}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })
}

async function rowsOf(conv: string) {
  return [
    ...(await t.client<{ day: string; project: string | null; basis: string | null }[]>`
      SELECT (ar.ts_event AT TIME ZONE 'UTC')::date::text AS day, p.code AS project, ar.project_basis AS basis
        FROM attribution_record ar LEFT JOIN project p ON p.id = ar.project_id
       WHERE ar.claude_session_id = ${conv} AND ar.teammate_id = ${dev}::uuid
       ORDER BY ar.ts_event, ar.cost_usd`),
  ]
}
async function dayRow(key: string) {
  const [r] = await t.client<{ project: string | null; basis: string | null; dismissed: boolean }[]>`
    SELECT p.code AS project, uu.project_basis AS basis, uu.dismissed_at IS NOT NULL AS dismissed
      FROM unaccounted_usage uu LEFT JOIN project p ON p.id = uu.project_id
     WHERE uu.id = ${dayId[key]}::uuid`
  return r!
}
async function decision(conv: string) {
  const [r] = await t.client<{ project: string | null; no_project: boolean; dismissed: boolean; activity: string | null }[]>`
    SELECT p.code AS project, sa.no_project, sa.dismissed_at IS NOT NULL AS dismissed, sa.activity
      FROM session_assignment sa LEFT JOIN project p ON p.id = sa.project_id
     WHERE sa.claude_session_id = ${conv} AND sa.teammate_id = ${dev}::uuid`
  return r ?? null
}
async function laneOn(offset: number): Promise<Record<string, number>> {
  const rows = await t.client<{ code: string; usd: number }[]>`
    SELECT COALESCE(p.code, 'none') AS code, SUM(u.cost_usd)::float8 AS usd
      FROM v_resolved_usage u LEFT JOIN project p ON p.id = u.project_id
     WHERE u.teammate_id = ${dev}::uuid AND (u.ts_event AT TIME ZONE 'UTC')::date = ${day(offset)}::date
     GROUP BY 1`
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.usd)]))
}

const FROZEN = { statusCode: 409, data: { type: 'https://tokenscope.example.com/errors/on-ended-project', project_code: 'Q' } }

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'own-answer-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'own-answer-test-hmac-key-padded-well-beyond-32-chars'
  process.env.NUXT_PREVIEW_FEATURES = 'ai-budget'
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`

  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO region (code, display_name) VALUES ('oa', 'Own answer') RETURNING id::text AS id`
  region = r!.id
  const [root] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, NULL, 'oa'::ltree, 'oa', 'Region', 'region', false) RETURNING id::text AS id`
  const [u] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, parent_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${region}::uuid, ${root!.id}::uuid, 'oa.eng'::ltree, 'oa-eng', 'Engineering', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  for (const [key, role] of [['dev', 'developer'], ['admin', 'platform-admin']] as const) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, is_active, signed_in_at)
      VALUES (${'oid-oa-' + key}, ${key + '@oa.test'}, ${key}, ${role}, ${region}::uuid, ${unitId}::uuid, true, now())
      RETURNING id::text AS id`
    if (key === 'dev') dev = p!.id
    else admin = p!.id
  }
  for (const code of ['P', 'Q', 'M', 'R']) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES (${code}, ${'h-oa-' + code}, ${'Project ' + code}, 'internal', ${region}::uuid, ${unitId}::uuid)
      RETURNING id::text AS id`
    proj[code] = p!.id
  }
  await t.client`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${proj.M}::uuid, ${dev}::uuid, tstzrange(now() - interval '60 days', NULL), 'member')`

  await ledgerRow(S.covered, -9, '1.00')
  await ledgerRow(S.covered, -8, '1.00')
  await ledgerRow(S.partly, -7, '1.00')
  await ledgerRow(S.partly, -35, '1.00')
  await ledgerRow(S.frozen, -12, '1.00')
  await ledgerRow(S.mixed, -11, '1.00')
  await ledgerRow(S.mixed, -6, '2.00')
  await ledgerRow(S.none, -5, '1.00')
  await ledgerRow(S.dismissed, -4, '1.00')
  await ledgerRow(S.swept, -3, '1.00')
  await ledgerRow(S.bulk, -8, '1.00')
  await ledgerRow(S.part, -16, '1.00')
  await ledgerRow(S.part, -40, '1.00')

  await restOfDay('frozen', -13, 3)
  await restOfDay('frozenBulk', -17, 3)
  await restOfDay('covered', -2, 3)
  await restOfDay('uncovered', -36, 3)
  await restOfDay('dismissed', -1, 3)
  await restOfDay('none', 0, 3)

  await assign(proj.Q!, -30, -10)
  await assign(proj.P!, -9, null)
  await restOfDay('ownEnded', -14, 3, proj.Q!)
  await t.client`UPDATE project SET end_date = ${day(-10) + 'T12:00:00.000Z'}::timestamptz WHERE id = ${proj.Q}::uuid`
}, 180_000)

afterAll(async () => {
  if (savedOffer === undefined) delete process.env.NUXT_PREVIEW_FEATURES
  else process.env.NUXT_PREVIEW_FEATURES = savedOffer
  await stopTestDb(t)
}, 30_000)

describe('the fixture is what the header says', () => {
  it('untagged usage counts where the assignments put it', async () => {
    expect(await laneOn(-12)).toEqual({ Q: 1 })
    expect(await laneOn(-13)).toEqual({ Q: 3 })
    expect(await laneOn(-5)).toEqual({ P: 1 })
    expect(await laneOn(-35)).toEqual({ none: 1 })
  })
})

describe('the picker offers what the second tag gate accepts', () => {
  const P = () => ({ id: proj.P, code: 'P', display_name: 'Project P', type: 'internal' })

  it('a session an assignment covers whole: the assigned project, and only it', async () => {
    expect(await offered({ session: S.covered })).toEqual([P()])
  })

  it('a session with a day the assignment does not cover: nothing, as the tag would be refused', async () => {
    expect(await offered({ session: S.partly })).toEqual([])
  })

  it('a day frozen on an ended project is not asked about: the tag would not move it', async () => {
    expect(await offered({ session: S.mixed })).toEqual([P()])
  })

  it('a provider-recorded day: by its own day and tool', async () => {
    expect(await offered({ day: dayId.covered! })).toEqual([P()])
    expect(await offered({ day: dayId.uncovered! })).toEqual([])
    expect(await offered({ day: dayId.frozen! })).toEqual([])
  })

  it('no item (several at once): every project an assignment covers the person on', async () => {
    expect(await offered()).toEqual([P()])
  })

  it('a session and a day together is a bad request', async () => {
    await expect(offered({ session: S.covered, day: dayId.covered! })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('a person no assignment covers is offered nothing, whatever they ask about', async () => {
    const other = { ...devSession(), teammateId: admin, email: 'admin@oa.test', role: 'platform-admin' } as Session
    expect(await offered(undefined, other)).toEqual([])
    expect(await offered({ session: S.covered }, other)).toEqual([])
    expect(await offered({ day: dayId.covered! }, other)).toEqual([])
  })

  it('the membership list is not widened: a repository still binds to memberships only', async () => {
    expect((await memberships()).map((p) => p.code)).toEqual(['M'])
  })

  it('preview off: the route is not there, and the membership list answers as it did', async () => {
    const on = await memberships()
    await t.client`UPDATE preview_feature_setting SET ai_budget = false, updated_at = now() WHERE key = 'policy'`
    try {
      await expect(offered({ session: S.covered })).rejects.toMatchObject({ statusCode: 404 })
      await expect(offered()).rejects.toMatchObject({ statusCode: 404 })
      expect(await memberships()).toEqual(on)
      await expect(tagSession(S.covered, { project_id: proj.P })).rejects.toMatchObject({
        statusCode: 403,
        data: { type: 'https://tokenscope.example.com/errors/not-a-member' },
      })
    } finally {
      await t.client`UPDATE preview_feature_setting SET ai_budget = true, updated_at = now() WHERE key = 'policy'`
    }
  })
})

describe('the second tag gate: a day and tool an assignment to the project covers', () => {
  it('a person who is not a member tags a covered session to the assigned project', async () => {
    const [pick] = await offered({ session: S.covered })
    expect(pick?.id).toBe(proj.P)
    const out = await tagSession(S.covered, { project_id: pick!.id })
    expect(out.project_id).toBe(proj.P)
    expect(out.kept_on_ended).toBeNull()
    expect(await rowsOf(S.covered)).toEqual([
      { day: day(-9), project: 'P', basis: 'person-tag' },
      { day: day(-8), project: 'P', basis: 'person-tag' },
    ])
    expect(await decision(S.covered)).toMatchObject({ project: 'P', no_project: false })
  })

  it('a session with a day the assignment does not cover is refused whole, naming the day', async () => {
    await expect(tagSession(S.partly, { project_id: proj.P })).rejects.toMatchObject({
      statusCode: 403,
      data: {
        type: 'https://tokenscope.example.com/errors/not-covered',
        uncovered: [{ tool: 'claude-code', day: day(-35) }],
        uncovered_count: 1,
      },
    })
    expect(await rowsOf(S.partly)).toEqual([
      { day: day(-35), project: null, basis: null },
      { day: day(-7), project: null, basis: null },
    ])
    expect(await decision(S.partly)).toBeNull()
  })

  it('a covered day row is tagged; one outside the assignment is refused', async () => {
    await tagDay(dayId.covered!, { project_id: proj.P })
    expect(await dayRow('covered')).toMatchObject({ project: 'P', basis: 'person-tag' })
    await expect(tagDay(dayId.uncovered!, { project_id: proj.P })).rejects.toMatchObject({
      statusCode: 403,
      data: { type: 'https://tokenscope.example.com/errors/not-covered' },
    })
    expect(await dayRow('uncovered')).toMatchObject({ project: null, basis: null })
  })

  it('a project nothing connects the person to answers exactly as an unknown one', async () => {
    const real = await tagSession(S.partly, { project_id: proj.R }).catch((e: unknown) => e as { statusCode: number; data: unknown })
    const unknown = await tagSession(S.partly, { project_id: UNKNOWN_PROJECT }).catch((e: unknown) => e as { statusCode: number; data: unknown })
    expect((real as { statusCode: number }).statusCode).toBe(403)
    expect((real as { data: unknown }).data).toEqual((unknown as { data: unknown }).data)
    await expect(tagSession(S.partly, { project_id: proj.Q })).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('the freeze covers the resolved result', () => {
  it('tag an assigned day after its project has ended: the day stays, and the answer says why', async () => {
    const err = await tagDay(dayId.frozen!, { project_id: proj.M }).catch((e: unknown) => e as { data: { detail: string } })
    expect(err).toMatchObject(FROZEN)
    expect((err as { data: { detail: string } }).data.detail).toContain("counts towards 'Q', which has ended")
    expect(await dayRow('frozen')).toMatchObject({ project: null, basis: null })
    expect(await laneOn(-13)).toEqual({ Q: 3 })
  })

  it('"not on a project" does not take it off the ended project either', async () => {
    await expect(tagDay(dayId.frozen!, { project_id: null })).rejects.toMatchObject(FROZEN)
    await expect(tagSession(S.frozen, { project_id: null })).rejects.toMatchObject(FROZEN)
    expect(await rowsOf(S.frozen)).toEqual([{ day: day(-12), project: null, basis: null }])
    expect(await laneOn(-12)).toEqual({ Q: 1 })
  })

  it('a day the person tagged to a project that has since ended does not move', async () => {
    await expect(tagDay(dayId.ownEnded!, { project_id: proj.M })).rejects.toMatchObject(FROZEN)
    expect(await dayRow('ownEnded')).toMatchObject({ project: 'Q', basis: 'person-tag' })
  })

  it('an activity is still theirs to set on frozen usage: it moves no money', async () => {
    await tagDay(dayId.frozen!, { activity: 'research' })
    expect(await dayRow('frozen')).toMatchObject({ project: null, basis: null })
    expect(await laneOn(-13)).toEqual({ Q: 3 })
  })

  it('a session partly on an ended project is tagged for the rest, and the answer names what stayed', async () => {
    const out = await tagSession(S.mixed, { project_id: proj.M })
    expect(out.kept_on_ended).toEqual({ project_code: 'Q', days: 1 })
    expect(await rowsOf(S.mixed)).toEqual([
      { day: day(-11), project: null, basis: null },
      { day: day(-6), project: 'M', basis: 'person-tag' },
    ])
    expect(await laneOn(-11)).toEqual({ Q: 1 })
    expect(await laneOn(-6)).toEqual({ M: 2 })
  })
})

describe('"not on a project" is the person\'s own answer', () => {
  it('"No budget" takes covered usage off the assignment, and the session keeps saying so', async () => {
    const out = await tagSession(S.none, { project_id: null })
    expect(out.project_id).toBeNull()
    expect(await rowsOf(S.none)).toEqual([{ day: day(-5), project: null, basis: 'person-none' }])
    expect(await laneOn(-5)).toEqual({ none: 1 })
    expect(await decision(S.none)).toMatchObject({ project: null, no_project: true, dismissed: false })

    await tagSession(S.none, { activity: 'research' })
    expect(await decision(S.none)).toMatchObject({ no_project: true, activity: 'research' })
    expect(await laneOn(-5)).toEqual({ none: 1 })
    await tagSession(S.none, { activity: null })
    expect(await decision(S.none)).toMatchObject({ no_project: true, activity: null })
  })

  it('the same on a day row', async () => {
    expect(await laneOn(0)).toEqual({ P: 3 })
    await tagDay(dayId.none!, { project_id: null })
    expect(await dayRow('none')).toMatchObject({ project: null, basis: 'person-none' })
    expect(await laneOn(0)).toEqual({ none: 3 })
  })

  it('a dismissal says it too, and a restore hands the usage back to the ladder', async () => {
    expect(await laneOn(-4)).toEqual({ P: 1 })
    expect(await laneOn(-1)).toEqual({ P: 3 })
    const out = await bulk({ action: 'dismiss', sessions: [S.dismissed], unaccounted: [dayId.dismissed] })
    expect(out).toMatchObject({ sessions: 1, unaccounted: 1, total: 2, kept_on_ended: 0 })
    expect(await rowsOf(S.dismissed)).toEqual([{ day: day(-4), project: null, basis: 'person-none' }])
    expect(await dayRow('dismissed')).toMatchObject({ basis: 'person-none', dismissed: true })
    expect(await laneOn(-4)).toEqual({ none: 1 })
    expect(await laneOn(-1)).toEqual({ none: 3 })
    const asked = await t.client`SELECT 1 FROM usage_rollup_rebuild WHERE dedupe_key = ${'own-answer:' + dev}`
    expect(asked.length).toBe(1)

    await bulk({ action: 'restore', sessions: [S.dismissed], unaccounted: [dayId.dismissed] })
    expect(await rowsOf(S.dismissed)).toEqual([{ day: day(-4), project: null, basis: null }])
    expect(await dayRow('dismissed')).toMatchObject({ basis: null, dismissed: false })
    expect(await laneOn(-4)).toEqual({ P: 1 })
    expect(await laneOn(-1)).toEqual({ P: 3 })
  })

  it('a restore of a session that said "No budget" does not undo that answer', async () => {
    await bulk({ action: 'restore', sessions: [S.none], unaccounted: [] })
    expect(await rowsOf(S.none)).toEqual([{ day: day(-5), project: null, basis: 'person-none' }])
    expect(await decision(S.none)).toMatchObject({ no_project: true })
  })

  it('a dismissal the usage outgrew is handed back to the ladder by the sweep', async () => {
    await bulk({ action: 'dismiss', sessions: [S.swept], unaccounted: [] })
    expect(await laneOn(-3)).toEqual({ none: 1 })
    await ledgerRow(S.swept, -3, '2.50', 'person-none')
    expect(await laneOn(-3)).toEqual({ none: 3.5 })

    const swept = await sweepStaleDismissals(t.db)
    expect(swept.sessions).toBe(1)
    expect(await decision(S.swept)).toBeNull()
    expect((await rowsOf(S.swept)).map((r) => r.basis)).toEqual([null, null])
    expect(await laneOn(-3)).toEqual({ P: 3.5 })
  })
})

describe('a bulk action skips what is frozen and says how many', () => {
  it('dismiss: a wholly frozen item is skipped, with no dismissal on record', async () => {
    const out = await bulk({ action: 'dismiss', sessions: [S.frozen], unaccounted: [dayId.frozenBulk!] })
    expect(out).toMatchObject({ sessions: 0, unaccounted: 0, total: 0, kept_on_ended: 2 })
    expect(await decision(S.frozen)).toBeNull()
    expect(await dayRow('frozenBulk')).toMatchObject({ project: null, basis: null, dismissed: false })
    expect(await rowsOf(S.frozen)).toEqual([{ day: day(-12), project: null, basis: null }])
    expect(await laneOn(-12)).toEqual({ Q: 1 })
    expect(await laneOn(-17)).toEqual({ Q: 3 })
    await bulk({ action: 'restore', sessions: [S.frozen], unaccounted: [dayId.frozenBulk!] })
    expect(await laneOn(-12)).toEqual({ Q: 1 })
    expect(await laneOn(-17)).toEqual({ Q: 3 })
  })

  it('dismiss: an item frozen in part is dismissed for the rest, and counted', async () => {
    const out = await bulk({ action: 'dismiss', sessions: [S.part], unaccounted: [] })
    expect(out).toMatchObject({ sessions: 1, unaccounted: 0, total: 1, kept_on_ended: 1 })
    expect(await decision(S.part)).toMatchObject({ dismissed: true, no_project: false })
    expect(await rowsOf(S.part)).toEqual([
      { day: day(-40), project: null, basis: 'person-none' },
      { day: day(-16), project: null, basis: null },
    ])
    expect(await laneOn(-16)).toEqual({ Q: 1 })
    expect(await laneOn(-40)).toEqual({ none: 1 })
  })

  it('tag: the batch goes through for the rest', async () => {
    const out = await bulk({ action: 'tag', sessions: [S.frozen, S.bulk], unaccounted: [], project_id: proj.M })
    expect(out).toMatchObject({ sessions: 1, unaccounted: 0, total: 1, kept_on_ended: 1 })
    expect(await rowsOf(S.bulk)).toEqual([{ day: day(-8), project: 'M', basis: 'person-tag' }])
    expect(await rowsOf(S.frozen)).toEqual([{ day: day(-12), project: null, basis: null }])
  })

  it('any other refusal still fails the whole batch', async () => {
    await expect(
      bulk({ action: 'tag', sessions: [S.partly], unaccounted: [dayId.uncovered], project_id: proj.R }),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(await rowsOf(S.partly)).toEqual([
      { day: day(-35), project: null, basis: null },
      { day: day(-7), project: null, basis: null },
    ])
  })
})
