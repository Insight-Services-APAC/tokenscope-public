import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'
import {
  reportCondition,
  clearCondition,
  clearUnseen,
  notify,
  expireNotices,
  markRead,
  countsForViewer,
} from '../../../server/alerts'

let t: TestDb
const ids = {} as Record<
  'regionA' | 'regionB' | 'buA' | 'buB' | 'dev' | 'dev2' | 'mgr' | 'owner' | 'adminA' | 'adminB' | 'platform' | 'projManaged' | 'projOrphan' | 'projB',
  string
>

beforeAll(async () => {
  t = await startTestDb()
  const [rA] = await t.db.insert(schema.region).values({ code: 'al-a', displayName: 'A' }).returning()
  const [rB] = await t.db.insert(schema.region).values({ code: 'al-b', displayName: 'B' }).returning()
  ids.regionA = rA!.id
  ids.regionB = rB!.id
  const unit = async (regionId: string, code: string) =>
    (
      await t.db
        .insert(schema.orgUnit)
        .values({ regionId, path: `al.${code}`, code, displayName: code, unitType: 'bu', isCostOwningUnit: true })
        .returning()
    )[0]!.id
  ids.buA = await unit(ids.regionA, 'bua')
  ids.buB = await unit(ids.regionB, 'bub')
  const person = async (oid: string, role: string, regionId: string, orgUnitId: string) =>
    (
      await t.db
        .insert(schema.teammate)
        .values({ entraOid: oid, email: `${oid}@alerts.test`, role, regionId, orgUnitId, signedInAt: new Date() })
        .returning()
    )[0]!.id
  ids.dev = await person('al-dev', 'developer', ids.regionA, ids.buA)
  ids.dev2 = await person('al-dev2', 'developer', ids.regionA, ids.buA)
  ids.mgr = await person('al-mgr', 'manager', ids.regionA, ids.buA)
  ids.owner = await person('al-owner', 'developer', ids.regionA, ids.buA)
  ids.adminA = await person('al-admin-a', 'admin', ids.regionA, ids.buA)
  ids.adminB = await person('al-admin-b', 'admin', ids.regionB, ids.buB)
  ids.platform = await person('al-platform', 'platform-admin', ids.regionA, ids.buA)
  const project = async (code: string, regionId: string, unitId: string) =>
    (
      await t.db
        .insert(schema.project)
        .values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unitId })
        .returning()
    )[0]!.id
  ids.projManaged = await project('AL-1', ids.regionA, ids.buA)
  ids.projOrphan = await project('AL-2', ids.regionA, ids.buB)
  ids.projB = await project('AL-3', ids.regionB, ids.buB)
  await t.db.execute(sql`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${ids.projManaged}::uuid, ${ids.mgr}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`)
  await t.db.execute(sql`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${ids.buA}::uuid, ${ids.owner}::uuid)`)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function liveItems(teammateId: string, category: string) {
  return [
    ...(await t.db.execute<{ id: string; subject: string; ack_state: string; lines: number }>(sql`
      SELECT id::text AS id, subject, ack_state, jsonb_array_length(body->'lines')::int AS lines
        FROM inbox_item
       WHERE recipient_teammate_id = ${teammateId}::uuid AND category = ${category}
         AND ack_state IN ('unread', 'read', 'acknowledged')`)),
  ]
}

const viewer = (teammateId: string): RlsContext => ({
  userTeammateId: teammateId,
  userRole: 'developer',
  userRegionId: ids.regionA,
  userOrgPath: 'al',
})

const counts = (teammateId: string) =>
  withRlsContext(t.db, viewer(teammateId), (tx) =>
    countsForViewer(tx),
  )

describe('conditions: episodes', () => {
  it('a second report refreshes the open episode; a clear and a report again is a new episode', async () => {
    const subject = { key: 'sync-conflict:e1', regionId: ids.regionA }
    const a = await reportCondition(t.db, 'sync-conflict', subject, { name: 'one' })
    const b = await reportCondition(t.db, 'sync-conflict', subject, { name: 'one, again' })
    expect(a.opened).toBe(true)
    expect(b.opened).toBe(false)
    expect(b.conditionId).toBe(a.conditionId)
    expect(await clearCondition(t.db, 'sync-conflict', subject.key)).toBe(1)
    const c = await reportCondition(t.db, 'sync-conflict', subject, {})
    expect(c.opened).toBe(true)
    expect(c.conditionId).not.toBe(a.conditionId)
    const [episodes] = [
      ...(await t.db.execute<{ n: number }>(
        sql`SELECT COUNT(*)::int AS n FROM alert_condition WHERE kind = 'sync-conflict' AND subject_key = ${subject.key}`,
      )),
    ]
    expect(episodes!.n).toBe(2)
    await clearCondition(t.db, 'sync-conflict', subject.key)
  })

  it('a run clears only what it did not see since it started, never what was reported after', async () => {
    await reportCondition(t.db, 'attribution-gap', { key: 'instance:old' }, {})
    await new Promise((r) => setTimeout(r, 20))
    const runStarted = new Date()
    await new Promise((r) => setTimeout(r, 20))
    await reportCondition(t.db, 'attribution-gap', { key: 'instance:seen' }, {})
    expect(await clearUnseen(t.db, 'attribution-gap', runStarted)).toBe(1)
    const open = [
      ...(await t.db.execute<{ subject_key: string }>(
        sql`SELECT subject_key FROM alert_condition WHERE kind = 'attribution-gap' AND cleared_at IS NULL`,
      )),
    ].map((r) => r.subject_key)
    expect(open).toEqual(['instance:seen'])
    await clearCondition(t.db, 'attribution-gap', 'instance:seen')
  })

  it('a report replaces the facts; with mergeFacts it adds to them (ops-alert reminders)', async () => {
    const subject = { key: 'ops:merge-test' }
    const factsOf = async () =>
      [
        ...(await t.db.execute<{ facts: Record<string, unknown> }>(
          sql`SELECT facts FROM alert_condition WHERE kind = 'ops-alert' AND subject_key = ${subject.key} AND cleared_at IS NULL`,
        )),
      ][0]!.facts
    await reportCondition(t.db, 'ops-alert', subject, { count: 3, last_reminded_at: 'x' })
    await reportCondition(t.db, 'ops-alert', subject, { severity: 'warning' }, { mergeFacts: true })
    expect(await factsOf()).toMatchObject({ count: 3, last_reminded_at: 'x', severity: 'warning' })
    await reportCondition(t.db, 'ops-alert', subject, { severity: 'critical' })
    expect(await factsOf()).toEqual({ severity: 'critical' })
    await clearCondition(t.db, 'ops-alert', subject.key)
  })

  it('an inbox kind refuses facts with no line', async () => {
    await expect(reportCondition(t.db, 'went-silent', { key: 'instance:x', teammateId: ids.dev }, {})).rejects.toThrow(/line/)
  })
})

describe('the inbox: one live item per person and kind', () => {
  it('two subjects are one item with two lines, the title carries the count, and it leaves with its last line', async () => {
    const dev = ids.dev
    await reportCondition(t.db, 'went-silent', { key: 'instance:d1', teammateId: dev }, { line: 'Laptop cannot send usage' })
    let [item] = await liveItems(dev, 'went-silent')
    expect(item).toMatchObject({ subject: 'Laptop cannot send usage', lines: 1, ack_state: 'unread' })

    await reportCondition(t.db, 'went-silent', { key: 'instance:d2', teammateId: dev }, { line: 'Desktop cannot send usage' })
    const items = await liveItems(dev, 'went-silent')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ subject: '2 of your devices cannot send usage', lines: 2 })

    await clearCondition(t.db, 'went-silent', 'instance:d1')
    ;[item] = await liveItems(dev, 'went-silent')
    expect(item).toMatchObject({ subject: 'Desktop cannot send usage', lines: 1 })

    await clearCondition(t.db, 'went-silent', 'instance:d2')
    expect(await liveItems(dev, 'went-silent')).toEqual([])
  })

  it('a new subject joining an item already read makes it unread again', async () => {
    const dev = ids.dev2
    await reportCondition(t.db, 'went-silent', { key: 'instance:r1', teammateId: dev }, { line: 'One' })
    const [item] = await liveItems(dev, 'went-silent')
    await t.db.execute(sql`UPDATE inbox_item SET ack_state = 'read' WHERE id = ${item!.id}::uuid`)
    await reportCondition(t.db, 'went-silent', { key: 'instance:r2', teammateId: dev }, { line: 'Two' })
    const [after] = await liveItems(dev, 'went-silent')
    expect(after).toMatchObject({ id: item!.id, ack_state: 'unread', lines: 2 })
    await clearCondition(t.db, 'went-silent', 'instance:r1')
    await clearCondition(t.db, 'went-silent', 'instance:r2')
  })

  it('a closed item holds for its episode, and returns when the condition cleared and came back', async () => {
    const dev = ids.dev
    const subject = { key: 'teammate-week:dev:2026-11-16', teammateId: dev }
    await reportCondition(t.db, 'velocity-warning', subject, { line: 'Your usage is rising' })
    const [item] = await liveItems(dev, 'velocity-warning')
    await t.db.execute(sql`UPDATE inbox_item SET ack_state = 'dismissed' WHERE id = ${item!.id}::uuid`)
    await reportCondition(t.db, 'velocity-warning', subject, { line: 'Your usage is rising' })
    expect(await liveItems(dev, 'velocity-warning')).toEqual([])
    await clearCondition(t.db, 'velocity-warning', subject.key)
    await reportCondition(t.db, 'velocity-warning', subject, { line: 'Your usage is rising again' })
    expect(await liveItems(dev, 'velocity-warning')).toHaveLength(1)
    await clearCondition(t.db, 'velocity-warning', subject.key)
  })

  it('nobody who has not signed in gets an item', async () => {
    const [ghost] = await t.db
      .insert(schema.teammate)
      // signed_in_at has a database default; this person has never signed in, so say so.
      .values({ entraOid: 'al-ghost', email: 'ghost@alerts.test', regionId: ids.regionA, orgUnitId: ids.buA, signedInAt: null })
      .returning()
    const r = await reportCondition(t.db, 'went-silent', { key: 'instance:g', teammateId: ghost!.id }, { line: 'x' })
    expect(r.delivered).toBe(0)
    await clearCondition(t.db, 'went-silent', 'instance:g')
  })
})

describe('notices', () => {
  it('the same notice again while it is in the inbox makes no second line; reading it starts its week; expiry removes it', async () => {
    const dev = ids.dev
    const a = await notify(t.db, 'sent-to-you', dev, 'sync-conflict:s1', { line: 'Something was sent to you by Admin A' })
    const b = await notify(t.db, 'sent-to-you', dev, 'sync-conflict:s1', { line: 'Something was sent to you by Admin A' })
    expect(a.created).toBe(true)
    expect(b.created).toBe(false)
    const [item] = await liveItems(dev, 'sent-to-you')
    expect(item!.lines).toBe(1)

    const [stay] = [
      ...(await t.db.execute<{ days: number }>(
        sql`SELECT round(EXTRACT(EPOCH FROM expires_at - sent_at) / 86400)::int AS days FROM alert_notice WHERE id = ${a.noticeId}::uuid`,
      )),
    ]
    expect(stay!.days).toBe(30)

    await withRlsContext(t.db, viewer(dev), (tx) =>
      markRead(tx, item!.id),
    )
    const [after] = [
      ...(await t.db.execute<{ days: number }>(
        sql`SELECT round(EXTRACT(EPOCH FROM expires_at - now()) / 86400)::int AS days FROM alert_notice WHERE id = ${a.noticeId}::uuid`,
      )),
    ]
    expect(after!.days).toBe(7)

    expect(await expireNotices(t.db, new Date(Date.now() + 8 * 86_400_000))).toBeGreaterThanOrEqual(1)
    expect(await liveItems(dev, 'sent-to-you')).toEqual([])
  })

  it('someone else cannot mark another person\'s notice read', async () => {
    const n = await notify(t.db, 'sent-to-you', ids.dev2, 'sync-conflict:s2', { line: 'x' })
    const [item] = await liveItems(ids.dev2, 'sent-to-you')
    await withRlsContext(t.db, viewer(ids.dev), (tx) =>
      markRead(tx, item!.id),
    )
    const [row] = [...(await t.db.execute<{ read_at: string | null }>(sql`SELECT read_at FROM alert_notice WHERE id = ${n.noticeId}::uuid`))]
    expect(row!.read_at).toBeNull()
  })
})

describe('page counts, per viewer', () => {
  beforeAll(async () => {
    await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:a1', regionId: ids.regionA }, {})
    await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:b1', regionId: ids.regionB }, {})
    await reportCondition(t.db, 'over-budget', { key: `project:${ids.projManaged}`, projectId: ids.projManaged, regionId: ids.regionA }, {})
    await reportCondition(t.db, 'over-budget', { key: `project:${ids.projOrphan}`, projectId: ids.projOrphan, regionId: ids.regionA }, {})
    for (const [key, who] of [
      ['oe:1', ids.dev],
      ['oe:2', ids.dev],
      ['oe:3', ids.dev2],
    ] as const) {
      await reportCondition(t.db, 'over-emission-escalated', { key, teammateId: who, regionId: ids.regionA }, {})
    }
  })

  it('a region admin sees their own region only; a platform admin sees every region', async () => {
    expect((await counts(ids.adminA))['admin-reconciliation']).toBe(1)
    expect((await counts(ids.adminB))['admin-reconciliation']).toBe(1)
    expect((await counts(ids.platform))['admin-reconciliation']).toBe(2)
  })

  it('escalated flags count the people they are about', async () => {
    expect((await counts(ids.adminA))['admin-usage-flags']).toBe(2)
    expect((await counts(ids.adminB))['admin-usage-flags']).toBeUndefined()
  })

  it('over budget: the manager on My projects, the owner on Business Units, a project with nobody on Admin for its region', async () => {
    expect((await counts(ids.mgr))['my-projects']).toBe(1)
    expect((await counts(ids.owner))['business-units']).toBe(1)
    const admin = await counts(ids.adminA)
    expect(admin['admin-projects']).toBe(1)
    expect(admin['my-projects']).toBeUndefined()
    expect((await counts(ids.adminB))['admin-projects']).toBeUndefined()
  })

  it('a developer with nothing to act on sees no counts at all, and nobody got an inbox item for page kinds', async () => {
    expect(await counts(ids.dev)).toEqual({})
    const [n] = [
      ...(await t.db.execute<{ n: number }>(sql`
        SELECT COUNT(*)::int AS n FROM inbox_item
         WHERE category IN ('sync-conflict', 'over-budget', 'over-emission-escalated') AND (body->>'module')::boolean`)),
    ]
    expect(n!.n).toBe(0)
  })
})

describe('as the non-owner app role (row-level security enforced)', () => {
  const role = `alerts_app_${Math.random().toString(36).slice(2, 10)}`

  beforeAll(async () => {
    await t.db.execute(sql.raw(`CREATE ROLE ${role} NOLOGIN`))
    await t.db.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO ${role}`))
    await t.db.execute(sql.raw(`GRANT SELECT, INSERT, UPDATE ON alert_condition, alert_notice, alert_delivery, inbox_item, teammate TO ${role}`))
  })

  afterAll(async () => {
    await t.db.execute(sql.raw(`REVOKE ALL ON alert_condition, alert_notice, alert_delivery, inbox_item, teammate FROM ${role}`))
    await t.db.execute(sql.raw(`REVOKE ALL ON SCHEMA public FROM ${role}`))
    await t.db.execute(sql.raw(`DROP ROLE ${role}`))
  })

  async function failure(p: Promise<unknown>): Promise<string> {
    try {
      await p
    } catch (e) {
      const err = e as { message?: string; cause?: { message?: string } }
      return `${err.message ?? ''} | ${err.cause?.message ?? ''}`
    }
    return 'did not fail'
  }

  async function asApp<T>(teammateId: string, fn: (tx: typeof t.db) => Promise<T>): Promise<T> {
    return t.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_teammate_id', ${teammateId}, true)`)
      await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`))
      return fn(tx as unknown as typeof t.db)
    })
  }

  it('reads nothing from the module tables directly, even with a grant', async () => {
    const n = await asApp(ids.adminA, async (tx) => [
      ...(await tx.execute<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM alert_condition`)),
    ])
    expect(n[0]!.n).toBe(0)
  })

  it('cannot insert a condition directly', async () => {
    expect(
      await failure(asApp(ids.adminA, (tx) => tx.execute(sql`INSERT INTO alert_condition (kind, subject_key) VALUES ('sync-conflict', 'x')`))),
    ).toMatch(/row-level security/)
  })

  it('still gets its counts and can report a condition through the engine', async () => {
    const got = await asApp(ids.adminA, (tx) => countsForViewer(tx))
    expect(got['admin-reconciliation']).toBe(1)
    const r = await asApp(ids.dev, (tx) =>
      reportCondition(tx, 'went-silent', { key: 'instance:app-role', teammateId: ids.dev }, { line: 'From the app role' }),
    )
    expect(r.delivered).toBe(1)
    await clearCondition(t.db, 'went-silent', 'instance:app-role')
  })

  it('cannot call the internal helpers', async () => {
    expect(
      await failure(asApp(ids.dev, (tx) => tx.execute(sql`SELECT * FROM alert_audience_ids('self', ${ids.adminA}::uuid, NULL, NULL)`))),
    ).toMatch(/permission denied/)
  })
})
