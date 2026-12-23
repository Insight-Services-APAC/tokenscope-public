// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { reportCondition, clearCondition, notify } from '../../../server/alerts'
import { workerConnectionOptions } from '../../../server/db/worker-db'
import { runAlertMail } from '../../../server/alerts/mail/run'
import { resolveMailRoute, type MailStatus, type OutgoingMail } from '../../../server/alerts/mail/route'
import { stopToken } from '../../../server/alerts/mail/stop-link'
import prefsGet from '../../../server/api/v1/me/mail-preferences.get'
import prefsPut from '../../../server/api/v1/me/mail-preferences.put'
import stopGet from '../../../server/api/v1/mail/stop.get'
import stopPost from '../../../server/api/v1/mail/stop.post'
import mailDiag from '../../../server/api/v1/admin/diagnostics/mail.get'
import { MailRefusal } from '../../../server/alerts/mail/refusal'

const SECRET = 's'.repeat(40)
const ENV = {
  NUXT_MAIL_ROUTE: 'acs',
  NUXT_MAIL_ACS_ENDPOINT: 'https://ts.communication.azure.com',
  NUXT_MAIL_FROM_ADDRESS: 'alerts@example.com',
  NUXT_MAIL_STOP_LINK_SECRET: SECRET,
  APP_PUBLIC_ORIGIN: 'https://ts.example',
}

let t: TestDb
const ids = {} as Record<'region' | 'unit' | 'mgr' | 'platform' | 'quiet' | 'proj', string>
const sent: OutgoingMail[] = []

function status(): Extract<MailStatus, { status: 'configured' }> {
  const real = resolveMailRoute(ENV)
  if (real.status !== 'configured') throw new Error('test env incomplete')
  return { ...real, route: { name: 'acs', send: async (m) => (sent.push(m), `op-${sent.length}`) } }
}
const session = (id: string, role: Session['role']): Session =>
  ({ teammateId: id, email: `${id}@mail.test`, displayName: id, role, regionId: ids.region, orgPath: 'ml', issuedAt: '2026-11-19T00:00:00Z' }) as Session
function clearEnv() {
  for (const k of Object.keys(ENV)) Reflect.deleteProperty(process.env, k)
}
const ROUTE_ENV = { ...ENV, APP_PUBLIC_ORIGIN: 'http://localhost:3450' }
function withEnv<T>(fn: () => Promise<T>): Promise<T> {
  Object.assign(process.env, ROUTE_ENV)
  return fn()
}
async function overBudget(n: number) {
  const out: string[] = []
  for (let i = 0; i < n; i++) {
    const key = `project:${ids.proj}:x${i}`
    await reportCondition(t.db, 'over-budget', { key, projectId: ids.proj, regionId: ids.region }, { line: `Over ${i}`, href: '/projects/ML-1' })
    out.push(key)
  }
  return out
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ml', displayName: 'ML' }).returning()
  ids.region = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'ml', code: 'ml-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true }).returning()
  ids.unit = ou!.id
  const mk = async (oid: string, role: string) =>
    (await t.db.insert(schema.teammate).values({ entraOid: oid, email: `${oid}@mail.test`, displayName: oid, role, regionId: r!.id, orgUnitId: ou!.id, signedInAt: new Date() }).returning())[0]!.id
  ids.mgr = await mk('ml-mgr', 'manager')
  ids.platform = await mk('ml-platform', 'platform-admin')
  ids.quiet = await mk('ml-quiet', 'manager')
  const [p] = await t.db.insert(schema.project).values({ code: 'ML-1', codeHash: 'h-ml-1', displayName: 'ML', type: 'billable', regionId: r!.id, costOwningUnitId: ou!.id }).returning()
  ids.proj = p!.id
  await t.db.execute(sql`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${ids.proj}::uuid, ${ids.mgr}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager'),
           (${ids.proj}::uuid, ${ids.quiet}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`)
}, 120_000)

afterAll(async () => {
  clearEnv()
  await stopTestDb(t)
}, 30_000)

afterEach(() => {
  sent.length = 0
})

describe('with no mail route', () => {
  it('nothing is queued or sent, and the settings say mail is not available', async () => {
    clearEnv()
    const r = await runAlertMail(t.db)
    expect(r).toMatchObject({ mail: 'not-configured', people: 0, sent: 0 })
    const prefs = await prefsGet(routeEvent({ method: 'GET', session: session(ids.mgr, 'manager') }) as never)
    expect(prefs.available).toBe(false)
    await expect(prefsPut(routeEvent({ method: 'PUT', session: session(ids.mgr, 'manager'), body: { summary: 'daily' } }) as never)).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('upkeep, mail or not', () => {
  it('a notice past its stay leaves the inbox, with no mail configured', async () => {
    clearEnv()
    const n = await notify(t.db, 'sent-to-you', ids.quiet, 'sent:test:upkeep', { line: 'Someone sent you a note', note: 'hi' })
    await t.client`UPDATE alert_notice SET expires_at = now() - interval '1 minute' WHERE id = ${n.noticeId}::uuid`
    const r = await runAlertMail(t.db)
    expect(r).toMatchObject({ mail: 'not-configured', noticesExpired: 1 })
    const [item] = await t.client<{ ack_state: string }[]>`
      SELECT i.ack_state FROM inbox_item i JOIN alert_delivery d ON d.inbox_item_id = i.id WHERE d.alert_notice_id = ${n.noticeId}::uuid`
    expect(item!.ack_state).toBe('resolved')
  })
})

describe('at once', () => {
  it('nobody gets anything until they opt in', async () => {
    await overBudget(1)
    const r = await runAlertMail(t.db, { status: status() })
    expect(r.people).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('only what begins after the choice, one email per episode, at most five a day, never twice', async () => {
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.mgr, 'manager'), body: { atOnce: ['over-budget'] } }) as never))
    await new Promise((r) => setTimeout(r, 20))
    await overBudget(8)
    const first = await runAlertMail(t.db, { status: status() })
    expect(first).toMatchObject({ queuedAtOnce: 5, heldByCap: 2, sent: 5 })
    expect(sent.every((m) => m.to === 'ml-mgr@mail.test')).toBe(true)
    expect(sent.map((m) => m.subject)).not.toContain('TokenScope: Over budget: Over 0')
    expect(sent[0]!.unsubscribeUrl).toMatch(/^https:\/\/ts\.example\/api\/v1\/mail\/stop\?t=/)
    expect(sent[0]!.text).toMatch(/Stop these emails: https:\/\/ts\.example\/mail\/stop\?t=/)
    sent.length = 0
    const again = await runAlertMail(t.db, { status: status() })
    expect(again.queuedAtOnce).toBe(0)
    expect(sent).toHaveLength(0)
    const tomorrow = await runAlertMail(t.db, { status: status(), now: new Date(Date.now() + 86_400_000) })
    expect(tomorrow.queuedAtOnce).toBe(2)
  })

  it('the data health choice is for platform admins, and waits for an hour', async () => {
    await expect(
      withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.mgr, 'manager'), body: { atOnce: ['data-health'] } }) as never)),
    ).rejects.toMatchObject({ statusCode: 403 })
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.platform, 'platform-admin'), body: { atOnce: ['data-health'] } }) as never))
    await new Promise((r) => setTimeout(r, 20))
    await reportCondition(t.db, 'read-path-stale', { key: 'read-path' }, { line: 'TokenScope has stopped reading the usage devices send' })
    const now = await runAlertMail(t.db, { status: status() })
    expect(sent.filter((m) => m.to === 'ml-platform@mail.test')).toHaveLength(0)
    expect(now.queuedAtOnce).toBe(0)
    await runAlertMail(t.db, { status: status(), now: new Date(Date.now() + 61 * 60_000) })
    expect(sent.filter((m) => m.to === 'ml-platform@mail.test').map((m) => m.subject)).toEqual([
      'TokenScope: Usage reading stalled: TokenScope has stopped reading the usage devices send',
    ])
    await clearCondition(t.db, 'read-path-stale', 'read-path')
  })
})

describe('queued mail is re-checked at send time', () => {
  it('a queued data health email is not sent once the person is no longer a platform admin', async () => {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES ('ml-demoted', 'ml-demoted@mail.test', 'ml-demoted', 'platform-admin', ${ids.region}::uuid, ${ids.unit}::uuid, now())
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO alert_mail_preference (teammate_id, at_once, at_once_since)
      VALUES (${p!.id}::uuid, ARRAY['data-health'], jsonb_build_object('data-health', now() - interval '3 hours'))`
    await reportCondition(t.db, 'read-path-stale', { key: 'read-path-demoted' }, { line: 'Demoted reader fault' })
    await t.client`UPDATE alert_condition SET opened_at = now() - interval '2 hours' WHERE subject_key = 'read-path-demoted'`
    const refusing = { ...status(), route: { name: 'acs' as const, send: async () => { throw new Error('refused') } } }
    await runAlertMail(t.db, { status: refusing })
    const [queued] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM alert_mail_outbox WHERE teammate_id = ${p!.id}::uuid AND sent_at IS NULL AND failed_at IS NULL`
    expect(queued!.n).toBe(1)
    await t.client`UPDATE teammate SET role = 'developer' WHERE id = ${p!.id}::uuid`
    await t.client`UPDATE alert_mail_outbox SET retry_after = now() - interval '1 minute' WHERE teammate_id = ${p!.id}::uuid`
    const r = await runAlertMail(t.db, { status: status() })
    expect(sent.filter((m) => m.to === 'ml-demoted@mail.test')).toHaveLength(0)
    expect(r.failed).toBeGreaterThanOrEqual(1)
    const [row] = await t.client<{ last_error: string; failed_at: string | null }[]>`
      SELECT last_error, failed_at::text AS failed_at FROM alert_mail_outbox WHERE teammate_id = ${p!.id}::uuid`
    expect(row!.failed_at).not.toBeNull()
    expect(row!.last_error).toMatch(/no longer has access/)
    await clearCondition(t.db, 'read-path-stale', 'read-path-demoted')
  })
})

describe('a queued summary is re-checked item by item at send time', () => {
  const refusing = () => ({ ...status(), route: { name: 'acs' as const, send: async () => { throw new Error('refused') } } })
  let seq = 0
  async function world(oid: string, role: string, own: 'project' | 'region') {
    seq += 1
    const [r] = await t.db.insert(schema.region).values({ code: `ms-${seq}`, displayName: `MS ${seq}` }).returning()
    const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: `ms${seq}`, code: `ms${seq}-bu`, displayName: 'BU', unitType: 'bu', isCostOwningUnit: true }).returning()
    const [proj] = await t.db.insert(schema.project).values({ code: `MS-${seq}`, codeHash: `h-ms-${seq}`, displayName: 'MS', type: 'billable', regionId: r!.id, costOwningUnitId: ou!.id }).returning()
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES (${oid}, ${`${oid}@mail.test`}, ${oid}, ${role}, ${r!.id}::uuid, ${ou!.id}::uuid, now())
      RETURNING id::text AS id`
    if (own === 'project') {
      await t.client`
        INSERT INTO project_assignment (project_id, teammate_id, effective, role)
        VALUES (${proj!.id}::uuid, ${p!.id}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`
    }
    await t.client`INSERT INTO alert_mail_preference (teammate_id, summary, summary_since) VALUES (${p!.id}::uuid, 'daily', now() - interval '3 days')`
    return { id: p!.id, to: `${oid}@mail.test`, region: r!.id, project: proj!.id }
  }
  const over = (w: { project: string; region: string }, key: string) =>
    reportCondition(t.db, 'over-budget', { key: `project:${w.project}:${key}`, projectId: w.project, regionId: w.region }, { line: key })
  async function queueSummary(who: { id: string }, day: string) {
    await runAlertMail(t.db, { status: refusing(), now: new Date(`${day}T21:05:00Z`) })
    await t.client`UPDATE alert_mail_outbox SET retry_after = now() - interval '1 minute' WHERE teammate_id = ${who.id}::uuid AND sent_at IS NULL`
  }
  // why(invariant): the run's clock is pinned in the future, so a cleared condition is stamped with that clock or the run's 90-day sweep deletes it first.
  async function closeAt(subjectKeys: string[], day: string) {
    await t.client`UPDATE alert_condition SET cleared_at = ${`${day}T21:10:00Z`}::timestamptz WHERE subject_key = ANY (${subjectKeys}::text[])`
  }
  async function queuedThings(id: string) {
    const rows = [...(await t.client<{ subject_key: string | null; open: boolean | null }[]>`
      SELECT c.subject_key, c.cleared_at IS NULL AS open
        FROM alert_mail_outbox o CROSS JOIN LATERAL unnest(o.summary_things) AS th(cid)
        LEFT JOIN alert_condition c ON c.id::text = th.cid
       WHERE o.teammate_id = ${id}::uuid AND o.mail = 'summary' AND o.sent_at IS NULL AND o.failed_at IS NULL
       ORDER BY c.subject_key`)]
    expect(rows.every((r) => r.subject_key !== null)).toBe(true)
    return rows
  }
  const outbox = async (id: string) =>
    (await t.client<{ last_error: string | null; failed_at: string | null }[]>`
      SELECT last_error, failed_at::text AS failed_at FROM alert_mail_outbox WHERE teammate_id = ${id}::uuid AND mail = 'summary' ORDER BY created_at DESC`)[0]!

  it('is sent when one item has closed and the other is open, the person still seeing both', async () => {
    const w = await world('ml-sum-mixed', 'manager', 'project')
    await over(w, 'a')
    await over(w, 'b')
    await queueSummary(w, '2032-01-10')
    await closeAt([`project:${w.project}:a`], '2032-01-10')
    expect(await queuedThings(w.id)).toEqual([
      { subject_key: `project:${w.project}:a`, open: false },
      { subject_key: `project:${w.project}:b`, open: true },
    ])
    await runAlertMail(t.db, { status: status(), now: new Date('2032-01-10T21:30:00Z') })
    expect(sent.filter((m) => m.to === w.to)).toHaveLength(1)
  })

  it('is not sent when every item has closed and the person has lost the access since', async () => {
    const w = await world('ml-sum-lost', 'manager', 'project')
    await over(w, 'c')
    await queueSummary(w, '2032-02-10')
    await closeAt([`project:${w.project}:c`], '2032-02-10')
    expect(await queuedThings(w.id)).toEqual([{ subject_key: `project:${w.project}:c`, open: false }])
    await t.client`DELETE FROM project_assignment WHERE teammate_id = ${w.id}::uuid`
    await runAlertMail(t.db, { status: status(), now: new Date('2032-02-10T21:30:00Z') })
    expect(sent.filter((m) => m.to === w.to)).toHaveLength(0)
    const row = await outbox(w.id)
    expect(row.failed_at).not.toBeNull()
    expect(row.last_error).toMatch(/no longer has access/)
  })

  it('is not sent when the person lost access only to the closed item and still sees the open one', async () => {
    const w = await world('ml-sum-mixed-lost', 'manager', 'project')
    const [keep] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      SELECT ${`MS-KEEP-${seq}`}, ${`h-ms-keep-${seq}`}, 'MS keep', 'billable', region_id, cost_owning_unit_id FROM project WHERE id = ${w.project}::uuid
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${keep!.id}::uuid, ${w.id}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`
    await over(w, 'd')
    await over({ project: keep!.id, region: w.region }, 'e')
    await queueSummary(w, '2032-03-10')
    await closeAt([`project:${w.project}:d`], '2032-03-10')
    expect(await queuedThings(w.id)).toEqual(
      [
        { subject_key: `project:${w.project}:d`, open: false },
        { subject_key: `project:${keep!.id}:e`, open: true },
      ].sort((a, b) => (a.subject_key < b.subject_key ? -1 : 1)),
    )
    await t.client`DELETE FROM project_assignment WHERE teammate_id = ${w.id}::uuid AND project_id = ${w.project}::uuid`
    await runAlertMail(t.db, { status: status(), now: new Date('2032-03-10T21:30:00Z') })
    expect(sent.filter((m) => m.to === w.to)).toHaveLength(0)
    expect((await outbox(w.id)).last_error).toMatch(/no longer has access/)
  })

  it('is not sent to a region admin who has moved to another region', async () => {
    const w = await world('ml-sum-moved', 'admin', 'region')
    await reportCondition(t.db, 'sync-conflict', { key: `sum-conflict-${w.region}`, regionId: w.region }, { line: 'Region conflict' })
    await queueSummary(w, '2032-04-10')
    expect(await queuedThings(w.id)).toEqual([{ subject_key: `sum-conflict-${w.region}`, open: true }])
    const [other] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES (${`ms-moved-${seq}`}, 'Moved') RETURNING id::text AS id`
    const [otherUnit] = await t.client<{ id: string }[]>`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${other!.id}::uuid, ${`msmoved${seq}`}::ltree, ${`ms-moved-${seq}-bu`}, 'Moved BU', 'bu', true) RETURNING id::text AS id`
    // why(invariant): a person's region follows their unit (a trigger derives it), so a move changes the unit.
    await t.client`UPDATE teammate SET org_unit_id = ${otherUnit!.id}::uuid WHERE id = ${w.id}::uuid`
    const [moved] = await t.client<{ region_id: string }[]>`SELECT region_id::text AS region_id FROM teammate WHERE id = ${w.id}::uuid`
    expect(moved!.region_id).toBe(other!.id)
    await runAlertMail(t.db, { status: status(), now: new Date('2032-04-10T21:30:00Z') })
    expect(sent.filter((m) => m.to === w.to)).toHaveLength(0)
    expect((await outbox(w.id)).last_error).toMatch(/no longer has access/)
  })

  it('is not sent when it records no items to check', async () => {
    const w = await world('ml-sum-empty', 'manager', 'project')
    for (const [period, things] of [['planted-null', null], ['planted-empty', 'empty']] as const) {
      await t.client`
        INSERT INTO alert_mail_outbox (teammate_id, mail, period, subject, body_text, body_html, stop_what, unsubscribe_url, summary_things)
        VALUES (${w.id}::uuid, 'summary', ${period}, 's', 't', 'h', 'summary', 'https://ts.example/x', ${things === null ? null : '{}'}::text[])`
    }
    await runAlertMail(t.db, { status: status() })
    expect(sent.filter((m) => m.to === w.to)).toHaveLength(0)
    const rows = await t.client<{ last_error: string | null; failed_at: string | null }[]>`
      SELECT last_error, failed_at::text AS failed_at FROM alert_mail_outbox WHERE teammate_id = ${w.id}::uuid AND period LIKE 'planted-%'`
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(r.failed_at).not.toBeNull()
      expect(r.last_error).toMatch(/records no items, so its access cannot be checked/)
    }
  })
})

describe('the summary', () => {
  it('once per period, and only when something is new', async () => {
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.quiet, 'manager'), body: { summary: 'daily' } }) as never))
    const at = new Date('2030-01-10T21:05:00Z')
    await runAlertMail(t.db, { status: status(), now: at })
    const mine = () => sent.filter((m) => m.to === 'ml-quiet@mail.test')
    expect(mine()).toHaveLength(1)
    expect(mine()[0]!.subject).toMatch(/^TokenScope: \d+ things? needs? you \(daily summary\)$/)
    await runAlertMail(t.db, { status: status(), now: new Date('2030-01-10T23:00:00Z') })
    expect(mine()).toHaveLength(1)
    await runAlertMail(t.db, { status: status(), now: new Date('2030-01-11T21:05:00Z') })
    expect(mine()).toHaveLength(1)
    await reportCondition(t.db, 'over-budget', { key: `project:${ids.proj}:new`, projectId: ids.proj, regionId: ids.region }, { line: 'New over' })
    await runAlertMail(t.db, { status: status(), now: new Date('2030-01-12T21:05:00Z') })
    expect(mine()).toHaveLength(2)
    expect(mine()[1]!.text).toContain('New over')
  })
})

describe('the stop link', () => {
  it('says what it stops but not whose, and its button turns that one setting off, signed out', async () => {
    const [pref] = await t.client<{ since: string }[]>`
      SELECT at_once_since->>'over-budget' AS since FROM alert_mail_preference WHERE teammate_id = ${ids.mgr}::uuid`
    const token = stopToken(SECRET, ids.mgr, 'over-budget', new Date(pref!.since), new Date())
    const looked = await withEnv(() => Promise.resolve(stopGet(routeEvent({ method: 'GET', session: session(ids.platform, 'platform-admin'), query: { t: token } }) as never)))
    expect(looked).toEqual({ state: 'valid', what: 'A project I manage or own goes over budget' })
    expect(JSON.stringify(looked)).not.toContain('ml-mgr')
    const done = await withEnv(() => stopPost(routeEvent({ method: 'POST', session: session(ids.platform, 'platform-admin'), query: { t: token } }) as never))
    expect(done).toEqual({ stopped: 'A project I manage or own goes over budget' })
    const [p] = await t.client<{ at_once: string[] }[]>`SELECT at_once FROM alert_mail_preference WHERE teammate_id = ${ids.mgr}::uuid`
    expect(p!.at_once).toEqual([])
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'alert-mail-stopped' AND subject_id = ${ids.mgr}::uuid`
    expect(audits.length).toBe(1)
  })

  it('a forged or expired link changes nothing', async () => {
    await expect(withEnv(() => stopPost(routeEvent({ method: 'POST', session: session(ids.platform, 'platform-admin'), query: { t: 'x.y' } }) as never))).rejects.toMatchObject({ statusCode: 404 })
    const [q] = await t.client<{ since: string }[]>`SELECT summary_since::text AS since FROM alert_mail_preference WHERE teammate_id = ${ids.quiet}::uuid`
    const old = stopToken(SECRET, ids.quiet, 'summary', new Date(q!.since), new Date(Date.now() - 61 * 86_400_000))
    await expect(withEnv(() => stopPost(routeEvent({ method: 'POST', session: session(ids.platform, 'platform-admin'), query: { t: old } }) as never))).rejects.toMatchObject({ statusCode: 410 })
    const [p] = await t.client<{ summary: string }[]>`SELECT summary FROM alert_mail_preference WHERE teammate_id = ${ids.quiet}::uuid`
    expect(p!.summary).toBe('daily')
  })

  it('a link from an earlier opt-in does nothing once the person turned the setting off and on again', async () => {
    const [q] = await t.client<{ since: string }[]>`SELECT summary_since::text AS since FROM alert_mail_preference WHERE teammate_id = ${ids.quiet}::uuid`
    const earlier = stopToken(SECRET, ids.quiet, 'summary', new Date(q!.since), new Date())
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.quiet, 'manager'), body: { summary: 'off' } }) as never))
    await new Promise((r) => setTimeout(r, 20))
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.quiet, 'manager'), body: { summary: 'weekly' } }) as never))
    await withEnv(() => stopPost(routeEvent({ method: 'POST', session: session(ids.platform, 'platform-admin'), query: { t: earlier } }) as never))
    const [p] = await t.client<{ summary: string }[]>`SELECT summary FROM alert_mail_preference WHERE teammate_id = ${ids.quiet}::uuid`
    expect(p!.summary).toBe('weekly')
  })

  it('a queued email is not sent once the person stopped that choice', async () => {
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.quiet, 'manager'), body: { atOnce: ['over-budget'] } }) as never))
    await new Promise((r) => setTimeout(r, 20))
    await reportCondition(t.db, 'over-budget', { key: `project:${ids.proj}:late`, projectId: ids.proj, regionId: ids.region }, { line: 'Late over' })
    const refusing = { ...status(), route: { name: 'acs' as const, send: async () => { throw new Error('refused') } } }
    await runAlertMail(t.db, { status: refusing })
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(ids.quiet, 'manager'), body: { atOnce: [] } }) as never))
    await t.client`UPDATE alert_mail_outbox SET retry_after = now() - interval '1 minute' WHERE teammate_id = ${ids.quiet}::uuid AND sent_at IS NULL`
    await runAlertMail(t.db, { status: status() })
    expect(sent.filter((m) => m.to === 'ml-quiet@mail.test' && m.subject.includes('Late over'))).toHaveLength(0)
    const [row] = await t.client<{ last_error: string }[]>`
      SELECT o.last_error FROM alert_mail_outbox o JOIN alert_condition c ON c.id = o.alert_condition_id
       WHERE o.teammate_id = ${ids.quiet}::uuid AND c.subject_key = ${`project:${ids.proj}:late`}`
    expect(row!.last_error).toMatch(/no longer wanted/)
  })
})

describe('the worker lane as the non-owner role (review, 19 Nov)', () => {
  it('finds who opted in, queues and sends, with row-level security in force', async () => {
    const role = `mail_app_${Date.now()}`
    await t.client.unsafe(`
      CREATE ROLE ${role}_grp NOLOGIN;
      GRANT USAGE ON SCHEMA public TO ${role}_grp;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}_grp;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${role}_grp;
      CREATE USER ${role} WITH LOGIN PASSWORD 'app';
      GRANT ${role}_grp TO ${role};
    `)
    const url = new URL(t.url)
    url.username = role
    url.password = 'app'
    const client = postgres(url.toString(), workerConnectionOptions({ max: 2 }))
    try {
      const workerDb = drizzle(client)
      const [p] = await t.client<{ id: string }[]>`
        INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
        VALUES ('ml-lane', 'ml-lane@mail.test', 'ml-lane', 'manager', ${ids.region}::uuid, ${ids.unit}::uuid, now())
        RETURNING id::text AS id`
      await t.client`
        INSERT INTO project_assignment (project_id, teammate_id, effective, role)
        VALUES (${ids.proj}::uuid, ${p!.id}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`
      await t.client`
        INSERT INTO alert_mail_preference (teammate_id, at_once, at_once_since)
        VALUES (${p!.id}::uuid, ARRAY['over-budget'], jsonb_build_object('over-budget', now() - interval '1 minute'))`
      await reportCondition(t.db, 'over-budget', { key: `project:${ids.proj}:lane`, projectId: ids.proj, regionId: ids.region }, { line: 'Lane over' })
      const r = await runAlertMail(workerDb as never, { status: status() })
      expect(r.sent).toBeGreaterThanOrEqual(1)
      expect(sent.some((m) => m.to === 'ml-lane@mail.test' && m.subject.includes('Lane over'))).toBe(true)
    } finally {
      await client.end({ timeout: 5 })
    }
  })
})

describe('mail a refusing route held past its period (review, PR 731)', () => {
  async function person(oid: string) {
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES (${oid}, ${`${oid}@mail.test`}, ${oid}, 'manager', ${ids.region}::uuid, ${ids.unit}::uuid, now())
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${ids.proj}::uuid, ${p!.id}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`
    return { id: p!.id, to: `${oid}@mail.test` }
  }
  const refusing = () => ({
    ...status(),
    route: { name: 'acs' as const, send: async () => { throw new MailRefusal('temporary', 'HTTP 429', 'acs') } },
  })

  it('a summary still waiting from an earlier period is replaced, never sent beside the new one', async () => {
    const who = await person('ml-held-summary')
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(who.id, 'manager'), body: { summary: 'daily' } }) as never))
    await reportCondition(t.db, 'over-budget', { key: `project:${ids.proj}:held-summary`, projectId: ids.proj, regionId: ids.region }, { line: 'Held summary' })
    await runAlertMail(t.db, { status: refusing(), now: new Date('2031-01-10T21:05:00Z') })
    await runAlertMail(t.db, { status: status(), now: new Date('2031-01-11T21:05:00Z') })
    expect(sent.filter((m) => m.to === who.to)).toHaveLength(1)
    const rows = await t.client<{ period: string; sent: boolean; last_error: string | null }[]>`
      SELECT period, sent_at IS NOT NULL AS sent, last_error FROM alert_mail_outbox
       WHERE teammate_id = ${who.id}::uuid AND mail = 'summary' ORDER BY period`
    expect(rows.map((r) => [r.period.slice(0, 10), r.sent, r.last_error])).toEqual([
      ['2031-01-10', false, 'not sent: replaced by a newer summary'],
      ['2031-01-11', true, null],
    ])
  })

  it('"at once" mail held past midnight counts against the day it is sent', async () => {
    const who = await person('ml-held-at-once')
    await withEnv(() => prefsPut(routeEvent({ method: 'PUT', session: session(who.id, 'manager'), body: { atOnce: ['over-budget'] } }) as never))
    await new Promise((r) => setTimeout(r, 20))
    for (let i = 0; i < 10; i++) {
      await reportCondition(t.db, 'over-budget', { key: `project:${ids.proj}:held-${i}`, projectId: ids.proj, regionId: ids.region }, { line: `Held ${i}` })
    }
    const mine = async () =>
      (await t.client<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM alert_mail_outbox WHERE teammate_id = ${who.id}::uuid AND mail = 'at-once'`)[0]!.n
    await runAlertMail(t.db, { status: refusing() })
    expect(await mine()).toBe(5)
    expect(sent.filter((m) => m.to === who.to)).toHaveLength(0)
    await runAlertMail(t.db, { status: status(), now: new Date(Date.now() + 86_400_000) })
    expect(await mine()).toBe(5)
    expect(sent.filter((m) => m.to === who.to)).toHaveLength(5)
  })
})

describe('a route that stops the run (issues 720 item 7, 723)', () => {
  const QUIET = new Date('2026-11-20T12:00:00Z')
  let relayId: string
  let relayThing: string
  const toRelay = () => sent.filter((m) => m.to === 'ml-relay@mail.test')
  let seeded = 0
  async function seed(n: number, opts: { age?: string } = {}) {
    for (let i = 0; i < n; i++) {
      seeded += 1
      await t.client`
        INSERT INTO alert_mail_outbox (teammate_id, mail, period, subject, body_text, body_html, stop_what, unsubscribe_url, summary_things, created_at)
        VALUES (${relayId}::uuid, 'summary', ${`relay-${seeded}`}, ${`Relay ${i}`}, 't', 'h', 'summary', 'https://ts.example/u', ARRAY[${relayThing}]::text[],
                now() - ${opts.age ?? '0 minutes'}::interval)`
    }
  }
  const pending = () =>
    t.client<{ attempts: number; claimed_until: Date | null; last_error: string | null }[]>`
      SELECT attempts, claimed_until, last_error FROM alert_mail_outbox
       WHERE teammate_id = ${relayId}::uuid AND sent_at IS NULL AND failed_at IS NULL ORDER BY created_at`
  function route(accept: number, refusal?: MailRefusal) {
    let n = 0
    return {
      ...status(),
      route: {
        name: 'smtp' as const,
        send: async (m: OutgoingMail) => {
          if (refusal && n >= accept) throw refusal
          n += 1
          sent.push(m)
          return `relay-${n}`
        },
      },
    }
  }

  beforeAll(async () => {
    await t.client`UPDATE alert_mail_outbox SET failed_at = now() WHERE sent_at IS NULL AND failed_at IS NULL`
    const [p] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES ('ml-relay', 'ml-relay@mail.test', 'ml-relay', 'developer', ${ids.region}::uuid, ${ids.unit}::uuid, now())
      RETURNING id::text AS id`
    relayId = p!.id
    await t.client`
      INSERT INTO alert_mail_preference (teammate_id, summary, summary_since)
      VALUES (${relayId}::uuid, 'daily', now() - interval '1 day')`
    // why(invariant): a queued summary is sent only if its recorded items are visible to the recipient, so the relay's rows carry a closed item it can see.
    const [rp] = await t.client<{ id: string }[]>`
      INSERT INTO project (code, code_hash, display_name, type, region_id, cost_owning_unit_id)
      VALUES ('ML-RELAY', 'h-ml-relay', 'Relay', 'billable', ${ids.region}::uuid, ${ids.unit}::uuid)
      RETURNING id::text AS id`
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${rp!.id}::uuid, ${relayId}::uuid, tstzrange(now() - interval '30 days', NULL), 'manager')`
    await reportCondition(t.db, 'over-budget', { key: 'relay-thing', projectId: rp!.id, regionId: ids.region }, { line: 'Relay thing' })
    const [c] = await t.client<{ id: string }[]>`
      UPDATE alert_condition SET cleared_at = now() WHERE subject_key = 'relay-thing' RETURNING id::text AS id`
    relayThing = c!.id
  })

  afterEach(async () => {
    await t.client`DELETE FROM alert_mail_outbox WHERE teammate_id = ${relayId}::uuid`
  })

  const notNow = () => Object.assign(new MailRefusal('temporary', 'SMTP 450 at RCPT TO', 'smtp'), { oneRecipient: true })
  const refusing = (bad: (subject: string) => boolean) => {
    const all = route(99)
    return { ...all, route: { ...all.route, send: async (m: OutgoingMail) => { if (bad(m.subject)) throw notNow(); return all.route.send(m) } } }
  }

  it('one address refused for now is set aside for an hour with its tries kept, and everybody else gets their mail', async () => {
    await seed(3)
    const first = await runAlertMail(t.db, { now: QUIET, status: refusing((s) => s === 'Relay 0') })
    expect(first).toMatchObject({ sent: 2, failed: 0, setAside: 1, deferred: 0 })
    expect(first.stoppedBy).toBeUndefined()
    expect((await pending()).map((p) => [p.attempts, p.claimed_until])).toEqual([[0, null]])
    expect(await runAlertMail(t.db, { now: QUIET, status: route(99) })).toMatchObject({ sent: 0 })
    await t.client`UPDATE alert_mail_outbox SET retry_after = now() - interval '1 minute' WHERE teammate_id = ${relayId}::uuid AND sent_at IS NULL`
    expect(await runAlertMail(t.db, { now: QUIET, status: route(99) })).toMatchObject({ sent: 1, setAside: 0 })
  })

  it('five refused in a row are read as the relay: the run stops, and the next one starts behind them', async () => {
    await seed(8)
    const first = await runAlertMail(t.db, { now: QUIET, status: refusing(() => true) })
    expect(first).toMatchObject({ sent: 0, setAside: 5, deferred: 3, stoppedBy: { reason: 'temporary', detail: 'SMTP 450 at RCPT TO' } })
    expect(await runAlertMail(t.db, { now: QUIET, status: route(99) })).toMatchObject({ sent: 3 })
    expect(toRelay().map((m) => m.subject)).toEqual(['Relay 5', 'Relay 6', 'Relay 7'])
  })

  it('an access check that breaks for one mail uses up none of its tries; when it breaks for all the run fails', async () => {
    const breakCheck = (subject: string) =>
      t.client`UPDATE alert_mail_outbox SET summary_things = ARRAY['not-an-id'] WHERE teammate_id = ${relayId}::uuid AND subject LIKE ${subject}`
    await seed(3)
    await breakCheck('Relay 0')
    expect(await runAlertMail(t.db, { now: QUIET, status: route(99) })).toMatchObject({ sent: 2, failed: 0, setAside: 1 })
    expect((await pending()).map((p) => [p.attempts, p.claimed_until])).toEqual([[0, null]])

    await t.client`DELETE FROM alert_mail_outbox WHERE teammate_id = ${relayId}::uuid`
    await seed(2)
    await breakCheck('Relay %')
    await expect(runAlertMail(t.db, { now: QUIET, status: route(99) })).rejects.toThrow()
    expect((await pending()).map((p) => p.attempts)).toEqual([0, 0])
  })

  it('"not now" from the relay (SMTP 421) keeps the mail, uses up no try, and the overflow goes on the next runs', async () => {
    await seed(5)
    const first = await runAlertMail(t.db, { now: QUIET, status: route(2, new MailRefusal('temporary', 'SMTP 421 at MAIL FROM', 'smtp')) })
    expect(first).toMatchObject({ sent: 2, failed: 0, deferred: 3, stoppedBy: { reason: 'temporary', detail: 'SMTP 421 at MAIL FROM', route: 'smtp' } })
    expect(toRelay().map((m) => m.subject)).toEqual(['Relay 0', 'Relay 1'])
    const waiting = await pending()
    expect(waiting).toHaveLength(3)
    expect(waiting.map((r) => [r.attempts, r.claimed_until])).toEqual([[0, null], [0, null], [0, null]])
    expect(waiting[0]!.last_error).toContain('SMTP 421')

    const second = await runAlertMail(t.db, { now: QUIET, status: route(1, new MailRefusal('temporary', 'SMTP 421', 'smtp')) })
    expect(second).toMatchObject({ sent: 1, deferred: 2 })
    const third = await runAlertMail(t.db, { now: QUIET, status: route(99) })
    expect(third).toMatchObject({ sent: 2, deferred: 0 })
    expect(third.stoppedBy).toBeUndefined()
    expect(toRelay().map((m) => m.subject).sort()).toEqual(['Relay 0', 'Relay 1', 'Relay 2', 'Relay 3', 'Relay 4'])
    expect(await pending()).toHaveLength(0)
  })

  it('a refused login stops sending at once: nothing is sent, nothing loses a try, and the run says why', async () => {
    await seed(3)
    const r = await runAlertMail(t.db, { now: QUIET, status: route(0, new MailRefusal('auth', 'SMTP 535 at AUTH', 'smtp')) })
    expect(r).toMatchObject({ sent: 0, failed: 0, deferred: 3, stoppedBy: { reason: 'auth' } })
    expect(toRelay()).toHaveLength(0)
    expect((await pending()).map((p) => p.attempts)).toEqual([0, 0, 0])
    expect(await runAlertMail(t.db, { now: QUIET, status: route(99) })).toMatchObject({ sent: 3 })
  })

  it('a stopped run releases only rows still under its own lease (review)', async () => {
    await seed(3)
    const other = new Date(Date.now() + 30 * 60_000).toISOString()
    let first = true
    const racing = {
      ...status(),
      route: {
        name: 'smtp' as const,
        send: async () => {
          if (first) {
            first = false
            await t.client`
              UPDATE alert_mail_outbox SET claimed_until = ${other}::timestamptz
               WHERE id = (SELECT id FROM alert_mail_outbox WHERE teammate_id = ${relayId}::uuid ORDER BY created_at DESC LIMIT 1)`
          }
          throw new MailRefusal('temporary', 'SMTP 421', 'smtp')
        },
      },
    }
    const r = await runAlertMail(t.db, { now: QUIET, status: racing })
    expect(r).toMatchObject({ sent: 0, deferred: 2 })
    const rows = await t.client<{ attempts: number; free: boolean; others: boolean }[]>`
      SELECT attempts, claimed_until IS NULL AS free, claimed_until = ${other}::timestamptz AS others
        FROM alert_mail_outbox WHERE teammate_id = ${relayId}::uuid ORDER BY created_at`
    expect(rows.map((r) => r.attempts)).toEqual([0, 0, 0])
    expect(rows.map((r) => [r.free, r.others])).toEqual([[true, null], [true, null], [false, true]])
  })

  it('a refused message still uses up a try and the run goes on to the next', async () => {
    await seed(2)
    let calls = 0
    const oneBad = {
      ...status(),
      route: {
        name: 'smtp' as const,
        send: async (m: OutgoingMail) => {
          calls += 1
          if (calls === 1) throw new MailRefusal('message', 'SMTP 550 at RCPT TO', 'smtp')
          sent.push(m)
          return 'ok'
        },
      },
    }
    const r = await runAlertMail(t.db, { now: QUIET, status: oneBad })
    expect(r).toMatchObject({ sent: 1, deferred: 0 })
    expect(r.stoppedBy).toBeUndefined()
    const [left] = await t.client<{ attempts: number }[]>`
      SELECT attempts FROM alert_mail_outbox WHERE teammate_id = ${relayId}::uuid AND sent_at IS NULL`
    expect(left!.attempts).toBe(1)
  })

  it('mail still waiting two days after it was queued is dropped, not sent late', async () => {
    await seed(1, { age: '3 days' })
    await seed(1)
    const r = await runAlertMail(t.db, { now: QUIET, status: route(99) })
    expect(r).toMatchObject({ sent: 1, expired: 1 })
    const [old] = await t.client<{ failed_at: Date | null; last_error: string }[]>`
      SELECT failed_at, last_error FROM alert_mail_outbox
       WHERE teammate_id = ${relayId}::uuid AND sent_at IS NULL`
    expect(old!.failed_at).not.toBeNull()
    expect(old!.last_error).toMatch(/waited more than 2 days/)
  })

  it('Admin, Diagnostics names the reason from the last run, and never the account or the password', async () => {
    const SMTP_ENV = {
      ...ENV,
      NUXT_MAIL_ROUTE: 'smtp',
      NUXT_MAIL_SMTP_HOST: 'smtp.example.com',
      NUXT_MAIL_SMTP_USERNAME: 'relay-account',
      NUXT_MAIL_SMTP_PASSWORD: 'p4ssw0rd-never-shown',
    }
    await t.client`
      INSERT INTO worker_run (worker_name, status, started_at, finished_at, result)
      VALUES ('alert-mail', 'success', now() + interval '1 hour', now() + interval '1 hour',
              ${JSON.stringify({ mail: 'configured', people: 1, queuedAtOnce: 0, queuedSummaries: 0, sent: 0, failed: 0, heldByCap: 0, deferred: 3, expired: 0, stoppedBy: { reason: 'unreachable', detail: 'ETIMEDOUT', route: 'smtp' } })}::jsonb)`
    Object.assign(process.env, SMTP_ENV)
    try {
      const body = await mailDiag(routeEvent({ method: 'GET', session: session(ids.platform, 'platform-admin') }) as never)
      expect(body).toMatchObject({
        status: 'configured',
        route: 'smtp',
        relay: { host: 'smtp.example.com', port: 587, tls: 'starttls' },
        lastRun: { deferred: 3, stoppedBy: { reason: 'unreachable', detail: 'ETIMEDOUT', route: 'smtp' } },
      })
      const text = JSON.stringify(body)
      for (const bad of ['relay-account', 'p4ssw0rd', SECRET]) expect(text).not.toContain(bad)
      await expect(mailDiag(routeEvent({ method: 'GET', session: session(ids.mgr, 'manager') }) as never)).rejects.toMatchObject({ statusCode: 403 })
    } finally {
      for (const k of Object.keys(SMTP_ENV)) Reflect.deleteProperty(process.env, k)
      await t.client`DELETE FROM worker_run WHERE worker_name = 'alert-mail'`
    }
  })
})

describe('one person whose mail cannot be written', () => {
  const due = (): Date => new Date(`${new Date().toISOString().slice(0, 10)}T21:30:00Z`)
  const mk = async (oid: string) => {
    const [row] = await t.client<{ id: string }[]>`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id, signed_in_at)
      VALUES (${oid}, ${`${oid}@mail.test`}, ${oid}, 'manager', ${ids.region}::uuid, ${ids.unit}::uuid, now()) RETURNING id::text AS id`
    await t.client`
      INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${ids.proj}::uuid, ${row!.id}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`
    await t.client`
      INSERT INTO alert_mail_preference (teammate_id, summary, summary_since) VALUES (${row!.id}::uuid, 'daily', now() - interval '2 days')`
    return row!.id
  }

  it('is skipped and counted, and the others get theirs; when nobody\'s can be written the run fails', async () => {
    await t.client`DELETE FROM alert_mail_preference`
    await reportCondition(t.db, 'over-budget', { key: 'one-bad-person', projectId: ids.proj, regionId: ids.region }, { line: 'One bad person' })
    const good1 = await mk('ml-good-1')
    const bad = await mk('ml-bad')
    const good2 = await mk('ml-good-2')
    await t.client.unsafe(`
      CREATE FUNCTION ml_refuse() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'refused for the test'; END $f$;
      CREATE TRIGGER ml_refuse BEFORE INSERT ON alert_mail_outbox FOR EACH ROW WHEN (NEW.teammate_id = '${bad}'::uuid) EXECUTE FUNCTION ml_refuse()`)
    try {
      expect(await runAlertMail(t.db, { now: due(), status: status() })).toMatchObject({ people: 3, peopleSkipped: 1, queuedSummaries: 2, sent: 2 })
      expect(sent.map((m) => m.to).sort()).toEqual(['ml-good-1@mail.test', 'ml-good-2@mail.test'])
      await t.client`DELETE FROM alert_mail_preference WHERE teammate_id IN (${good1}::uuid, ${good2}::uuid)`
      await expect(runAlertMail(t.db, { now: due(), status: status() })).rejects.toThrow('no alert mail could be written for 1 people; 0 already waiting were sent, 0 set aside')
    } finally {
      await t.client.unsafe('DROP TRIGGER ml_refuse ON alert_mail_outbox; DROP FUNCTION ml_refuse()')
    }
  })
})
