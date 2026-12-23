// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import dayHandler from '../../../server/api/v1/me/usage/day.get'
import activityHandler from '../../../server/api/v1/me/activity.get'
import type { ActivityListResponse } from '../../../shared/schemas/activity'
import type { UsageDayResponse } from '../../../shared/schemas/usage-day'
import { resolveServerClock, shiftUtcDay } from '../../../shared/reports/clock'

let t: TestDb
let regionId = ''
let ouId = ''
let meId = ''
let otherId = ''
let projHarbour = ''
let projAtlas = ''
let rateCard: { id: string; version: number } | null = null

const MY_DEVICE = randomUUID()
const OTHER_DEVICE = randomUUID()
const SESSION_PLAIN = randomUUID()
const SESSION_SPLIT = randomUUID()
const SESSION_MIDNIGHT = randomUUID()
const SESSION_OTHERS = randomUUID()
const SESSION_LONG = randomUUID()
const SESSION_UNPRICED = randomUUID()
const SESSION_SPANNING = randomUUID()
const SESSION_DEFAULT = randomUUID()

const DAY = shiftUtcDay(resolveServerClock(new Date()).today, -3)
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`)

function ev(query: string, session: Session) {
  const url = `/x?${query}`
  const e = {
    method: 'GET',
    path: url,
    context: { params: {} },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { host: 'localhost:3450' } } },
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
const mine = (): Session => ({ teammateId: meId, email: 'day-me@x.test', displayName: 'Me', role: 'developer', regionId, orgPath: 'day.svc' })
const theirs = (): Session => ({ teammateId: otherId, email: 'day-other@x.test', displayName: 'Other', role: 'developer', regionId, orgPath: 'day.svc' })

const readDay = (day: string, s: Session) =>
  dayHandler(ev(`day=${day}`, s) as unknown as Parameters<typeof dayHandler>[0]) as Promise<UsageDayResponse>
const readActivity = (s: Session) =>
  activityHandler(ev(`kind=session&from=${DAY}&to=${DAY}`, s) as unknown as Parameters<typeof activityHandler>[0]) as Promise<ActivityListResponse>

async function seedDevice(instance: string, teammateId: string, email: string) {
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, session_token_hash, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instance}','oid-${instance}','${email}','${teammateId}','claude-code','tok-${instance}', now(), '${regionId}','${ouId}','unassigned')`)
}

async function seedEvent(instance: string, teammateId: string, conv: string, projectId: string | null, when: Date, cost: string, metadata?: Record<string, unknown>, tokens = 1000n) {
  await t.db.insert(schema.attributionRecord).values({
    instanceId: instance,
    claudeSessionId: conv,
    teammateId,
    projectId,
    projectBasis: projectId ? 'person-tag' : null,
    regionId,
    orgUnitId: ouId,
    costOwningUnitId: projectId ? ouId : null,
    tool: 'claude-code',
    model: 'claude-sonnet-4-6',
    tokenType: 'output',
    tokens,
    costUsd: cost,
    rateCardId: rateCard!.id,
    rateCardVersion: rateCard!.version,
    fidelityTier: 'tier-2',
    costBasis: 'telemetry-only',
    tsEvent: when,
    metadata,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'usage-day-test-padded-to-thirty-two-chars'
  process.env.NUXT_HMAC_SESSION_KEY = 'usage-day-test-hmac-key-padded-well-beyond-32-chars'
  // why(invariant): the assignment resolver places usage only while the ai-budget switch is on
  await t.client`INSERT INTO preview_feature_setting (key, m365_copilot, ai_budget) VALUES ('policy', false, true)`

  const [r] = await t.db.insert(schema.region).values({ code: 'day-r', displayName: 'Day R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'day.svc', code: 'day-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const [me] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-day-me', email: 'day-me@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  const [other] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-day-other', email: 'day-other@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  meId = me!.id
  otherId = other!.id
  const mk = async (code: string, name: string) => {
    const [p] = await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: name, type: 'billable', regionId, costOwningUnitId: ouId }).returning()
    return p!.id
  }
  projHarbour = await mk('DAY-HARBOUR', 'Harbour Portal')
  projAtlas = await mk('DAY-ATLAS', 'Atlas Migration')
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  rateCard = rc!

  await seedDevice(MY_DEVICE, meId, 'day-me@x.test')
  await seedDevice(OTHER_DEVICE, otherId, 'day-other@x.test')

  await seedEvent(MY_DEVICE, meId, SESSION_PLAIN, projHarbour, at(DAY, '10:00'), '1.500000')
  await seedEvent(MY_DEVICE, meId, SESSION_PLAIN, projHarbour, at(DAY, '11:00'), '2.250000')

  await seedEvent(MY_DEVICE, meId, SESSION_SPLIT, projHarbour, at(DAY, '10:30'), '1.000000')
  await seedEvent(MY_DEVICE, meId, SESSION_SPLIT, projAtlas, at(DAY, '12:00'), '2.000000')

  await seedEvent(MY_DEVICE, meId, SESSION_MIDNIGHT, projHarbour, at(shiftUtcDay(DAY, -1), '23:30'), '5.000000')
  await seedEvent(MY_DEVICE, meId, SESSION_MIDNIGHT, projHarbour, at(DAY, '00:20'), '1.250000')
  await seedEvent(MY_DEVICE, meId, SESSION_MIDNIGHT, projHarbour, at(DAY, '00:40'), '0.750000')
  await seedEvent(MY_DEVICE, meId, SESSION_MIDNIGHT, projHarbour, at(shiftUtcDay(DAY, 1), '00:30'), '4.000000')

  await seedEvent(MY_DEVICE, meId, SESSION_LONG, projHarbour, at(shiftUtcDay(DAY, -2), '08:00'), '2.000000')
  await seedEvent(MY_DEVICE, meId, SESSION_LONG, projHarbour, at(DAY, '10:00'), '4.000000')
  await seedEvent(MY_DEVICE, meId, SESSION_LONG, projHarbour, at(DAY, '10:14'), '0.250000')
  await seedEvent(MY_DEVICE, meId, SESSION_LONG, projHarbour, at(shiftUtcDay(DAY, 2), '09:00'), '1.500000')

  await seedEvent(MY_DEVICE, meId, SESSION_SPANNING, projHarbour, at(shiftUtcDay(DAY, -2), '12:00'), '3.000000')
  await seedEvent(MY_DEVICE, meId, SESSION_SPANNING, projHarbour, at(shiftUtcDay(DAY, 2), '12:00'), '1.000000')

  await seedEvent(MY_DEVICE, meId, SESSION_DEFAULT, null, at(DAY, '13:00'), '0.500000')
  await t.client.begin(async (tx) => {
    const [a] = await tx<{ id: string }[]>`
      INSERT INTO usage_assignment (status, created_by, from_day, to_day)
      VALUES ('active', ${meId}::uuid, ${DAY}::date, ${DAY}::date)
      RETURNING id::text AS id`
    await tx`INSERT INTO usage_assignment_share (assignment_id, project_id, pct) VALUES (${a!.id}::uuid, ${projAtlas}::uuid, 100)`
    await tx`INSERT INTO usage_assignment_target (assignment_id, teammate_id) VALUES (${a!.id}::uuid, ${meId}::uuid)`
    await tx`SELECT usage_assignment_sync_claims(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_sync_members(${a!.id}::uuid)`
    await tx`SELECT usage_assignment_resolve(${a!.id}::uuid, 'test')`
  })

  await seedEvent(OTHER_DEVICE, otherId, SESSION_OTHERS, null, at(DAY, '10:15'), '9.990000')
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('GET /api/v1/me/usage/day', () => {
  it("returns only the caller's sessions, and the other person's day holds only theirs", async () => {
    const day = await readDay(DAY, mine())
    expect(day.sessions.map((s) => s.session_id).sort()).toEqual([SESSION_PLAIN, SESSION_SPLIT, SESSION_MIDNIGHT, SESSION_LONG, SESSION_SPANNING, SESSION_DEFAULT].sort())
    expect(JSON.stringify(day)).not.toContain(SESSION_OTHERS)
    const other = await readDay(DAY, theirs())
    expect(other.sessions.map((s) => s.session_id)).toEqual([SESSION_OTHERS])
    expect(other.total_usd).toBe('9.99')
  })

  it("gives a session that crossed midnight its real start and end, and only its cost on the day", async () => {
    const day = await readDay(DAY, mine())
    const s = day.sessions.find((x) => x.session_id === SESSION_MIDNIGHT)!
    expect(s.first_at).toBe(`${shiftUtcDay(DAY, -1)}T23:30:00.000Z`)
    expect(s.last_at).toBe(`${shiftUtcDay(DAY, 1)}T00:30:00.000Z`)
    expect(s.cost_usd).toBe('2.00')
  })

  it('finds a session that ran across the day by its whole span, with only the day\'s cost', async () => {
    const day = await readDay(DAY, mine())
    const long = day.sessions.find((x) => x.session_id === SESSION_LONG)!
    expect(long.first_at).toBe(`${shiftUtcDay(DAY, -2)}T08:00:00.000Z`)
    expect(long.last_at).toBe(`${shiftUtcDay(DAY, 2)}T09:00:00.000Z`)
    expect(long.cost_usd).toBe('4.25')
    const spanning = day.sessions.find((x) => x.session_id === SESSION_SPANNING)!
    expect(spanning.first_at).toBe(`${shiftUtcDay(DAY, -2)}T12:00:00.000Z`)
    expect(spanning.last_at).toBe(`${shiftUtcDay(DAY, 2)}T12:00:00.000Z`)
    expect(Number(spanning.cost_usd)).toBe(0)
    expect(spanning.projects).toEqual([])
  })

  it("shows a default-placed session under the project it counts towards, not 'No project'", async () => {
    const day = await readDay(DAY, mine())
    const s = day.sessions.find((x) => x.session_id === SESSION_DEFAULT)!
    expect(s.projects.map((p) => [p.project_code, Number(p.cost_usd)])).toEqual([['DAY-ATLAS', 0.5]])
  })

  it('splits a session that ran on two projects into its parts, and the parts add up to its cost', async () => {
    const day = await readDay(DAY, mine())
    const s = day.sessions.find((x) => x.session_id === SESSION_SPLIT)!
    expect(s.projects.map((p) => [p.project_code, Number(p.cost_usd)])).toEqual([
      ['DAY-ATLAS', 2],
      ['DAY-HARBOUR', 1],
    ])
    expect(s.cost_usd).toBe('3.00')
  })

  it("matches the Activity list's cost for sessions that sit inside the day, and totals the day once", async () => {
    const day = await readDay(DAY, mine())
    const activity = await readActivity(mine())
    for (const id of [SESSION_PLAIN, SESSION_SPLIT]) {
      const row = activity.rows.find((r) => r.id === id)
      expect(row, id).toBeDefined()
      expect(day.sessions.find((s) => s.session_id === id)!.cost_usd).toBe(row!.cost_usd)
    }
    expect(day.total_usd).toBe('13.50')
  })

  it('marks the 15-minute UTC windows with usage, folding events in one window together, and none for a session open without usage', async () => {
    const day = await readDay(DAY, mine())
    const windows = (id: string) => day.sessions.find((x) => x.session_id === id)!.windows.map((w) => [w.start_min, Number(w.cost_usd)])
    expect(windows(SESSION_PLAIN)).toEqual([[600, 1.5], [660, 2.25]])
    expect(windows(SESSION_LONG)).toEqual([[600, 4.25]])
    expect(windows(SESSION_MIDNIGHT)).toEqual([[15, 1.25], [30, 0.75]])
    expect(windows(SESSION_SPANNING)).toEqual([])
    for (const s of day.sessions) expect(s.windows.length).toBeLessThanOrEqual(96)
  })

  it("each session's marks add up to its cost on the day, in the table and in Activity", async () => {
    const day = await readDay(DAY, mine())
    for (const s of day.sessions) {
      const marks = s.windows.reduce((a, w) => a + Number(w.cost_usd), 0)
      expect(marks.toFixed(2), s.session_id).toBe(Number(s.cost_usd).toFixed(2))
    }
    const activity = await readActivity(mine())
    for (const id of [SESSION_PLAIN, SESSION_SPLIT]) {
      const row = activity.rows.find((r) => r.id === id)!
      const marks = day.sessions.find((x) => x.session_id === id)!.windows.reduce((a, w) => a + Number(w.cost_usd), 0)
      expect(marks.toFixed(2)).toBe(Number(row.cost_usd).toFixed(2))
    }
  })

  it('marks only the session some of whose usage that day has no price', async () => {
    const conv = randomUUID()
    const day = shiftUtcDay(resolveServerClock(new Date()).today, -20)
    await seedEvent(MY_DEVICE, meId, conv, null, new Date(`${day}T10:00:00Z`), '1.00')
    await seedEvent(MY_DEVICE, meId, SESSION_UNPRICED, null, new Date(`${day}T11:00:00Z`), '0', { cost_availability: 'rate-unavailable' }, 0n)
    const body = await readDay(day, mine())
    expect(body.sessions.map((s) => [s.session_id, s.incomplete]).sort()).toEqual([[conv, undefined], [SESSION_UNPRICED, true]].sort())
    expect(body).toMatchObject({ total_usd: '1.00', day_usd: '1.00', day_incomplete: true })
  })

  it("states the day's whole amount: the sessions, and a provider's record beside them", async () => {
    const whole = await readDay(DAY, mine())
    expect(whole.day_usd).toBe(whole.total_usd)
    await t.db.insert(schema.unaccountedUsage).values({ teammateId: otherId, regionId, orgUnitId: ouId, day: DAY, tool: 'copilot-cli', costUsd: '4.500000' })
    const other = await readDay(DAY, theirs())
    expect(other.total_usd).toBe('9.99')
    expect(other).toMatchObject({ day_usd: '14.49', rest_usd: '4.50' })
  })

  it('leaves out a session the person disowned, as the day itself does, so the provider part is still stated', async () => {
    const conv = randomUUID()
    await seedEvent(OTHER_DEVICE, otherId, conv, null, at(DAY, '16:00'), '20.000000')
    await t.client`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id, session_ts_start, session_ts_end, instance_ts_start, reason)
      VALUES (${conv}, ${OTHER_DEVICE}::uuid, ${otherId}::uuid, ${regionId}::uuid, ${ouId}::uuid, now(), now(), now(), 'api-uncorroborated')`
    try {
      const other = await readDay(DAY, theirs())
      expect(other.sessions.map((s) => s.session_id)).toEqual([SESSION_OTHERS])
      expect(other).toMatchObject({ total_usd: '9.99', day_usd: '14.49', rest_usd: '4.50' })
    } finally {
      await t.client`DELETE FROM session_quarantine WHERE conversation_id = ${conv}`
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = ${conv}`
    }
  })

  it('shows the other person only their own windows', async () => {
    const other = await readDay(DAY, theirs())
    expect(other.sessions[0]!.windows).toEqual([{ start_min: 615, cost_usd: '9.990000' }])
  })

  it('refuses a day after today and one outside the chart range', async () => {
    const today = resolveServerClock(new Date()).today
    await expect(readDay(shiftUtcDay(today, 1), mine())).rejects.toMatchObject({ statusCode: 400 })
    await expect(readDay(shiftUtcDay(today, -91), mine())).rejects.toMatchObject({ statusCode: 400 })
  })
})
