// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import suggestionsHandler from '../../../server/api/v1/me/sessions/suggestions.get'
import bulkHandler from '../../../server/api/v1/me/worklist/bulk.post'

let t: TestDb
let devId = ''
let otherId = ''
let regionA = ''
let regionB = ''
let ouA = ''
let ouB = ''
let projMain = ''
let projArchived = ''
let projLeft = ''
let projOther = ''
const DEV_DEVICE = randomUUID()
const DEV_DEVICE_ARCHIVED = randomUUID()
const DEV_DEVICE_LEFT = randomUUID()
const DEV_DEVICE_MIXED = randomUUID()
const DEV_DEVICE_AUTO = randomUUID()
const OTHER_DEVICE = randomUUID()

function ev(session: Session, method: string, body?: unknown) {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const e = {
    method,
    path: '/x',
    context: { params: {} },
    node: {
      req: { method, url: '/x', body, socket: { remoteAddress: '127.0.0.1' }, get headers() { return headers } },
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
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}
const devSession = (): Session => ({
  teammateId: devId, email: 'sg-dev@x.test', displayName: 'Dev', role: 'developer', regionId: regionA, orgPath: 'sg.a',
})
const otherSession = (): Session => ({
  teammateId: otherId, email: 'sg-other@x.test', displayName: 'Other', role: 'developer', regionId: regionB, orgPath: 'sg.b',
})
const suggestions = (s: Session) =>
  suggestionsHandler(ev(s, 'GET') as unknown as Parameters<typeof suggestionsHandler>[0])

async function seedDevice(instance: string, teammateId: string, regionId: string, orgUnitId: string) {
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instance}','oid-${instance}','sg@x.test','${teammateId}','claude-code','tok-${instance}', now(), '${regionId}','${orgUnitId}','unassigned')`)
}

async function seedSession(
  instance: string, teammateId: string, regionId: string, orgUnitId: string, projectId: string | null, ageDays = 1, basis: string | null = projectId ? 'person-tag' : null,
) {
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  const conv = randomUUID()
  await t.db.insert(schema.attributionRecord).values({
    instanceId: instance, claudeSessionId: conv, teammateId, projectId, projectBasis: basis, regionId, orgUnitId,
    costOwningUnitId: null, tool: 'claude-code', model: 'claude-sonnet-4-6', tokenType: 'output', tokens: 1000n,
    costUsd: '1.00', rateCardId: rc!.id, rateCardVersion: rc!.version, fidelityTier: 'tier-2',
    costBasis: 'telemetry-only', tsEvent: new Date(Date.now() - ageDays * 86_400_000),
  })
  return conv
}

async function member(projectId: string, teammateId: string, range: string) {
  await t.client.unsafe(
    `INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${projectId}','${teammateId}','${range}'::tstzrange)`,
  )
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'suggest-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'suggest-test-hmac-key-padded-well-beyond-32-chars'

  const [ra] = await t.db.insert(schema.region).values({ code: 'sg-a', displayName: 'SG A' }).returning()
  const [rb] = await t.db.insert(schema.region).values({ code: 'sg-b', displayName: 'SG B' }).returning()
  regionA = ra!.id
  regionB = rb!.id
  const [oa] = await t.db.insert(schema.orgUnit).values({ regionId: regionA, path: 'sg.a', code: 'sg-a', displayName: 'A', unitType: 'bu' }).returning()
  const [ob] = await t.db.insert(schema.orgUnit).values({ regionId: regionB, path: 'sg.b', code: 'sg-b', displayName: 'B', unitType: 'bu' }).returning()
  ouA = oa!.id
  ouB = ob!.id
  const [dev] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-sg-dev', email: 'sg-dev@x.test', role: 'developer', regionId: regionA, orgUnitId: ouA }).returning()
  const [oth] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-sg-other', email: 'sg-other@x.test', role: 'developer', regionId: regionB, orgUnitId: ouB }).returning()
  devId = dev!.id
  otherId = oth!.id

  const mk = async (code: string, regionId: string, ou: string, endDate?: Date) => {
    const [p] = await t.db.insert(schema.project).values({
      code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: ou, ...(endDate ? { endDate } : {}),
    }).returning()
    return p!.id
  }
  projMain = await mk('SG-MAIN', regionA, ouA)
  projArchived = await mk('SG-ARCHIVED', regionA, ouA, new Date(Date.now() - 86_400_000))
  projLeft = await mk('SG-LEFT', regionA, ouA)
  projOther = await mk('SG-OTHER', regionB, ouB)
  await member(projMain, devId, '[2026-01-01,2099-01-01)')
  await member(projArchived, devId, '[2026-01-01,2099-01-01)')
  await member(projLeft, devId, '[2026-01-01,2026-02-01)')
  await member(projOther, otherId, '[2026-01-01,2099-01-01)')

  for (const d of [DEV_DEVICE, DEV_DEVICE_ARCHIVED, DEV_DEVICE_LEFT, DEV_DEVICE_MIXED, DEV_DEVICE_AUTO]) await seedDevice(d, devId, regionA, ouA)
  await seedDevice(OTHER_DEVICE, otherId, regionB, ouB)

  for (let i = 0; i < 4; i++) await seedSession(DEV_DEVICE, devId, regionA, ouA, projMain)
  for (let i = 0; i < 4; i++) await seedSession(DEV_DEVICE_ARCHIVED, devId, regionA, ouA, projArchived)
  for (let i = 0; i < 4; i++) await seedSession(DEV_DEVICE_LEFT, devId, regionA, ouA, projLeft)
  for (let i = 0; i < 2; i++) await seedSession(DEV_DEVICE_MIXED, devId, regionA, ouA, projMain)
  await seedSession(DEV_DEVICE_MIXED, devId, regionA, ouA, projArchived)
  await seedSession(DEV_DEVICE_MIXED, devId, regionA, ouA, projMain, 45)
  for (let i = 0; i < 4; i++) await seedSession(DEV_DEVICE_AUTO, devId, regionA, ouA, projMain, 1, 'repo-claim')
  for (let i = 0; i < 5; i++) await seedSession(OTHER_DEVICE, otherId, regionB, ouB, projOther)
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('GET /api/v1/me/sessions/suggestions', () => {
  it('suggests the majority project of a device the person can still book to', async () => {
    const res = await suggestions(devSession())
    const d = res.devices.find((x: { instance_id: string }) => x.instance_id === DEV_DEVICE)
    expect(d).toMatchObject({ project_id: projMain, project_code: 'SG-MAIN', matched: 4, of: 4 })
  })

  it('never suggests an archived project or one the membership of which has ended', async () => {
    const res = await suggestions(devSession())
    const ids = res.devices.map((x: { instance_id: string }) => x.instance_id)
    expect(ids).not.toContain(DEV_DEVICE_ARCHIVED)
    expect(ids).not.toContain(DEV_DEVICE_LEFT)
  })

  it('needs 3 tags in the last 30 days and 70 percent: 2 of 3 inside the window is not enough, a 45-day-old tag is ignored', async () => {
    const res = await suggestions(devSession())
    expect(res.devices.map((x: { instance_id: string }) => x.instance_id)).not.toContain(DEV_DEVICE_MIXED)
  })

  it('counts only the person\'s own explicit tags: a device whose sessions were placed automatically gets no suggestion', async () => {
    const res = await suggestions(devSession())
    expect(res.devices.map((x: { instance_id: string }) => x.instance_id)).not.toContain(DEV_DEVICE_AUTO)
  })

  it('is scoped to the caller: another region\'s device never appears, and theirs is only theirs', async () => {
    const mine = await suggestions(devSession())
    expect(mine.devices.map((x: { instance_id: string }) => x.instance_id)).not.toContain(OTHER_DEVICE)
    expect(JSON.stringify(mine)).not.toContain('SG-OTHER')
    const theirs = await suggestions(otherSession())
    expect(theirs.devices.map((x: { instance_id: string }) => x.instance_id)).toEqual([OTHER_DEVICE])
    expect(JSON.stringify(theirs)).not.toContain('SG-MAIN')
  })

  it('is read only: asking for suggestions tags nothing', async () => {
    const before = await t.client`SELECT COUNT(*)::int AS n FROM attribution_record WHERE project_id IS NULL`
    await suggestions(devSession())
    const after = await t.client`SELECT COUNT(*)::int AS n FROM attribution_record WHERE project_id IS NULL`
    expect(after[0]!.n).toBe(before[0]!.n)
  })

  it('accepting is the ordinary bulk tag: it tags exactly the named session and refuses a project the person is not in', async () => {
    const conv = await seedSession(DEV_DEVICE, devId, regionA, ouA, null)
    const other = await seedSession(DEV_DEVICE, devId, regionA, ouA, null)
    const res = await bulkHandler(
      ev(devSession(), 'POST', { action: 'tag', project_id: projMain, sessions: [conv] }) as unknown as Parameters<typeof bulkHandler>[0],
    )
    expect(res).toMatchObject({ action: 'tag', sessions: 1, total: 1 })
    const rows = await t.client<{ claude_session_id: string; project_id: string | null }[]>`
      SELECT claude_session_id, project_id::text AS project_id FROM attribution_record
       WHERE claude_session_id IN (${conv}, ${other})`
    expect(rows.find((r) => r.claude_session_id === conv)?.project_id).toBe(projMain)
    expect(rows.find((r) => r.claude_session_id === other)?.project_id).toBeNull()
    await expect(
      bulkHandler(ev(devSession(), 'POST', { action: 'tag', project_id: projOther, sessions: [other] }) as unknown as Parameters<typeof bulkHandler>[0]),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a stale accept never overwrites a session decided in the meantime, and says how many it skipped', async () => {
    const [p2] = await t.db.insert(schema.project).values({
      code: 'SG-SECOND', codeHash: 'h-SG-SECOND', displayName: 'SG-SECOND', type: 'billable', regionId: regionA, costOwningUnitId: ouA,
    }).returning()
    await member(p2!.id, devId, '[2026-01-01,2099-01-01)')
    const decided = await seedSession(DEV_DEVICE, devId, regionA, ouA, null)
    const open = await seedSession(DEV_DEVICE, devId, regionA, ouA, null)
    await bulkHandler(
      ev(devSession(), 'POST', { action: 'tag', project_id: p2!.id, sessions: [decided] }) as unknown as Parameters<typeof bulkHandler>[0],
    )
    const res = await bulkHandler(
      ev(devSession(), 'POST', { action: 'tag', project_id: projMain, sessions: [decided, open], only_undecided: true }) as unknown as Parameters<typeof bulkHandler>[0],
    )
    expect(res).toMatchObject({ sessions: 1, total: 1, skipped_decided: 1 })
    const rows = await t.client<{ claude_session_id: string; project_id: string | null }[]>`
      SELECT claude_session_id, project_id::text AS project_id FROM attribution_record
       WHERE claude_session_id IN (${decided}, ${open})`
    expect(rows.find((r) => r.claude_session_id === decided)?.project_id).toBe(p2!.id)
    expect(rows.find((r) => r.claude_session_id === open)?.project_id).toBe(projMain)
  })
})
