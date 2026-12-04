// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { withRlsContext, rlsRoleFor } from '../../../server/db/rls'
import { reportCondition, clearCondition, countsForViewer, listForViewer, ALERT_MENUS } from '../../../server/alerts'
import countsRoute from '../../../server/api/v1/me/alert-counts.get'
import listRoute from '../../../server/api/v1/me/alerts.get'
import sendRoute from '../../../server/api/v1/admin/alerts/send.post'

let t: TestDb
const ids = {} as Record<
  'regionA' | 'regionB' | 'buA' | 'buB' | 'dev' | 'mgr' | 'owner' | 'adminA' | 'adminB' | 'platform' | 'neverSigned' | 'projManaged' | 'projOrphan' | 'projB',
  string
>
const ROLE: Record<string, Session['role']> = {}
const REGION: Record<string, string> = {}

function session(id: string): Session {
  return { teammateId: id, email: `${id}@lists.test`, displayName: `Name ${id.slice(0, 4)}`, role: ROLE[id]!, regionId: REGION[id]!, orgPath: 'li', issuedAt: '2026-11-18T00:00:00Z' }
}
const ctx = (id: string) => ({ userTeammateId: id, userRole: rlsRoleFor(ROLE[id]!), userRegionId: REGION[id]!, userOrgPath: 'li' })

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [rA] = await t.db.insert(schema.region).values({ code: 'li-a', displayName: 'A' }).returning()
  const [rB] = await t.db.insert(schema.region).values({ code: 'li-b', displayName: 'B' }).returning()
  ids.regionA = rA!.id
  ids.regionB = rB!.id
  const unit = async (regionId: string, code: string) =>
    (await t.db.insert(schema.orgUnit).values({ regionId, path: `li.${code}`, code, displayName: code, unitType: 'bu', isCostOwningUnit: true }).returning())[0]!.id
  ids.buA = await unit(ids.regionA, 'lia')
  ids.buB = await unit(ids.regionB, 'lib')
  const person = async (oid: string, role: Session['role'], regionId: string, orgUnitId: string, signedIn = true) => {
    const id = (
      await t.db
        .insert(schema.teammate)
        .values({ entraOid: oid, email: `${oid}@lists.test`, displayName: oid, role, regionId, orgUnitId, signedInAt: signedIn ? new Date() : null })
        .returning()
    )[0]!.id
    ROLE[id] = role
    REGION[id] = regionId
    return id
  }
  ids.dev = await person('li-dev', 'developer', ids.regionA, ids.buA)
  ids.mgr = await person('li-mgr', 'manager', ids.regionA, ids.buA)
  ids.owner = await person('li-owner', 'developer', ids.regionA, ids.buA)
  ids.adminA = await person('li-admin-a', 'admin', ids.regionA, ids.buA)
  ids.adminB = await person('li-admin-b', 'admin', ids.regionB, ids.buB)
  ids.platform = await person('li-platform', 'platform-admin', ids.regionA, ids.buA)
  ids.neverSigned = await person('li-never', 'admin', ids.regionA, ids.buA, false)
  const project = async (code: string, regionId: string, unitId: string) =>
    (await t.db.insert(schema.project).values({ code, codeHash: `h-${code}`, displayName: code, type: 'billable', regionId, costOwningUnitId: unitId }).returning())[0]!.id
  ids.projManaged = await project('LI-1', ids.regionA, ids.buA)
  ids.projOrphan = await project('LI-2', ids.regionA, ids.buB)
  ids.projB = await project('LI-3', ids.regionB, ids.buB)
  await t.db.execute(sql`
    INSERT INTO project_assignment (project_id, teammate_id, effective, role)
    VALUES (${ids.projManaged}::uuid, ${ids.mgr}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`)
  await t.db.execute(sql`INSERT INTO cou_owner (org_unit_id, teammate_id) VALUES (${ids.buA}::uuid, ${ids.owner}::uuid)`)

  for (const [p, region] of [
    [ids.projManaged, ids.regionA],
    [ids.projOrphan, ids.regionA],
    [ids.projB, ids.regionB],
  ] as const) {
    await reportCondition(t.db, 'over-budget', { key: `project:${p}:2026-11`, projectId: p, regionId: region }, { line: `Over ${p}`, href: '/projects/X' })
  }
  await reportCondition(t.db, 'quota-request', { key: 'quota-request:q1', projectId: ids.projManaged, regionId: ids.regionA }, { line: 'Budget request on LI-1' })
  await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:s1', regionId: ids.regionA }, { line: 'A sync conflict' })
  await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:s2', regionId: ids.regionB }, { line: 'B sync conflict' })
  await reportCondition(t.db, 'read-path-stale', { key: 'read-path' }, { line: 'Reading stalled' })
  for (const f of ['f1', 'f2']) {
    await reportCondition(t.db, 'over-emission-escalated', { key: `over-emission:${f}:t`, teammateId: ids.dev, regionId: ids.regionA }, { line: `Flag ${f}` })
  }
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('every list holds what its count counts', () => {
  it.each(['dev', 'mgr', 'owner', 'adminA', 'adminB', 'platform'] as const)('%s', async (who) => {
    const id = ids[who]
    await withRlsContext(t.db, ctx(id), async (tx) => {
      const counts = await countsForViewer(tx)
      for (const menu of ALERT_MENUS) {
        const lines = await listForViewer(tx, menu)
        const open = new Set(lines.filter((l) => !l.clearedAt).map((l) => l.countKey))
        expect(open.size, `${who} on ${menu}`).toBe(counts[menu] ?? 0)
      }
    })
  })

  it('each viewer sees their own things: manager and owner the managed project, admins the orphan of their region', async () => {
    const lines = (id: string, menu: (typeof ALERT_MENUS)[number]) =>
      withRlsContext(t.db, ctx(id), (tx) => listForViewer(tx, menu)).then((ls) => ls.map((l) => l.subjectKey).sort())
    expect(await lines(ids.mgr, 'my-projects')).toEqual([`project:${ids.projManaged}:2026-11`, 'quota-request:q1'].sort())
    expect(await lines(ids.owner, 'business-units')).toEqual([`project:${ids.projManaged}:2026-11`])
    expect(await lines(ids.adminA, 'admin-projects')).toEqual([`project:${ids.projOrphan}:2026-11`])
    expect(await lines(ids.adminB, 'admin-projects')).toEqual([`project:${ids.projB}:2026-11`])
    expect(await lines(ids.adminA, 'admin-reconciliation')).toEqual(['sync-conflict:s1'])
    expect(await lines(ids.platform, 'admin-reconciliation')).toEqual(['sync-conflict:s1', 'sync-conflict:s2'])
    expect(await lines(ids.dev, 'admin-diagnostics')).toEqual([])
    expect(await lines(ids.adminA, 'admin-diagnostics')).toEqual([])
    expect(await lines(ids.platform, 'admin-diagnostics')).toEqual(['read-path'])
  })

  it('a kind counted by person: two flags about one person are 1 on the menu and two lines with one countKey', async () => {
    await withRlsContext(t.db, ctx(ids.adminA), async (tx) => {
      expect((await countsForViewer(tx))['admin-usage-flags']).toBe(1)
      const ls = await listForViewer(tx, 'admin-usage-flags')
      expect(ls).toHaveLength(2)
      expect(new Set(ls.map((l) => l.countKey))).toEqual(new Set([`person:${ids.dev}`]))
    })
  })
})

describe('a data health list keeps the week', () => {
  it('came and went three times: one line, three episodes, healthy now; the count does not count it', async () => {
    const key = 'li-flap'
    for (let i = 0; i < 3; i++) {
      await reportCondition(t.db, 'joiner-selection-cap', { key }, { line: 'Too many devices' })
      await clearCondition(t.db, 'joiner-selection-cap', key)
    }
    await withRlsContext(t.db, ctx(ids.platform), async (tx) => {
      const line = (await listForViewer(tx, 'admin-diagnostics')).find((l) => l.subjectKey === key)
      expect(line).toMatchObject({ kind: 'joiner-selection-cap', episodes: 3, line: 'Too many devices', label: 'Too many devices to read' })
      expect(line!.clearedAt).not.toBeNull()
      expect((await countsForViewer(tx))['admin-diagnostics']).toBe(1)
    })
    const k2 = `project:${ids.projManaged}:2026-10`
    await reportCondition(t.db, 'over-budget', { key: k2, projectId: ids.projManaged, regionId: ids.regionA }, { line: 'October' })
    await clearCondition(t.db, 'over-budget', k2)
    const mine = await withRlsContext(t.db, ctx(ids.mgr), (tx) => listForViewer(tx, 'my-projects'))
    expect(mine.map((l) => l.subjectKey)).not.toContain(k2)
  })
})

describe('the routes', () => {
  it('GET /me/alert-counts and GET /me/alerts are the viewer\'s own', async () => {
    const c = (await countsRoute(routeEvent({ method: 'GET', session: session(ids.mgr) }) as never)) as { entries: Record<string, number> }
    expect(c.entries).toEqual({ 'my-projects': 2 })
    const l = (await listRoute(routeEvent({ method: 'GET', session: session(ids.mgr), query: { menu: 'my-projects' } }) as never)) as { lines: unknown[]; title: string }
    expect(l.lines).toHaveLength(2)
    expect(l.title).toBe('Projects that need you')
    await expect(listRoute(routeEvent({ method: 'GET', session: session(ids.mgr), query: { menu: 'nope' } }) as never)).rejects.toMatchObject({ statusCode: 400 })
  })

  const send = (from: string, body: Record<string, unknown>) =>
    sendRoute(routeEvent({ method: 'POST', session: session(from), body }) as never) as Promise<{ sent: boolean; canOpen: boolean; warning: string | null; created?: boolean }>
  const sentItems = (to: string) =>
    t.client<{ id: string; body: { lines: { facts: Record<string, unknown> }[] } }[]>`
      SELECT id::text AS id, body FROM inbox_item WHERE recipient_teammate_id = ${to}::uuid AND category = 'sent-to-you'
         AND ack_state IN ('unread', 'read', 'acknowledged')`

  it('checks first: an admin of the region can open the page; a developer cannot, and is told so in plain words', async () => {
    const thing = { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1' }
    expect(await send(ids.platform, { ...thing, teammateId: ids.adminA })).toMatchObject({ sent: false, canOpen: true, warning: null })
    const r = await send(ids.platform, { ...thing, teammateId: ids.dev })
    expect(r).toMatchObject({ sent: false, canOpen: false })
    expect(r.warning).toBe('They cannot open this page. They will see only this note.')
    expect((r as { summary?: string }).summary).toBe('A sync conflict')
    expect(await send(ids.platform, { ...thing, teammateId: ids.adminB })).toMatchObject({ canOpen: false })
    expect(await sentItems(ids.dev)).toHaveLength(0)
  })

  it('sends one notice with a link; resending while it is live makes no second item; the list shows the send', async () => {
    const thing = { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1', teammateId: ids.adminA, confirm: true, acknowledged_warning: 'Ignored: nothing to warn about.' }
    expect(await send(ids.platform, thing)).toMatchObject({ sent: true, created: true, canOpen: true })
    expect(await send(ids.platform, thing)).toMatchObject({ sent: true, created: false })
    const items = await sentItems(ids.adminA)
    expect(items).toHaveLength(1)
    expect(items[0]!.body.lines).toHaveLength(1)
    expect(items[0]!.body.lines[0]!.facts).toMatchObject({ line: 'Name ' + ids.platform.slice(0, 4) + ' sent you: A sync conflict', href: '/admin/reconciliation' })
    const audits = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'alert-sent-to-person' AND subject_id = ${ids.adminA}::uuid`
    expect(audits.length).toBe(2)
    const lines = await withRlsContext(t.db, ctx(ids.platform), (tx) => listForViewer(tx, 'admin-reconciliation'))
    expect(lines.find((l) => l.subjectKey === 'sync-conflict:s1')!.sent).toEqual([
      expect.objectContaining({ to: 'li-admin-a', by: 'Name ' + ids.platform.slice(0, 4) }),
    ])
  })

  it('to someone who cannot open the page: a note is required, and it is all they get', async () => {
    const thing = { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1', teammateId: ids.dev, confirm: true }
    await expect(send(ids.platform, thing)).rejects.toMatchObject({ statusCode: 422 })
    const WARN = 'They cannot open this page. They will see only this note.'
    const withNote = { ...thing, note: 'Can you check the source sheet?' }
    await expect(send(ids.platform, withNote)).rejects.toMatchObject({ statusCode: 409, data: { warning: WARN } })
    await expect(send(ids.platform, { ...withNote, acknowledged_warning: 'An old warning.' })).rejects.toMatchObject({ statusCode: 409, data: { warning: WARN } })
    expect(await sentItems(ids.dev)).toHaveLength(0)
    expect(await send(ids.platform, { ...withNote, acknowledged_warning: WARN })).toMatchObject({ sent: true, canOpen: false })
    const facts = (await sentItems(ids.dev))[0]!.body.lines[0]!.facts
    expect(facts).toMatchObject({ line: 'Name ' + ids.platform.slice(0, 4) + ' sent you a note', note: 'Can you check the source sheet?' })
    expect(facts).not.toHaveProperty('href')
    expect(JSON.stringify(facts)).not.toContain('A sync conflict')
  })

  it('the allowed send to someone who cannot open the page writes one audit sentence: who, what they chose, the warning they saw', async () => {
    const rows = await t.client<{ payload: { area: string; sentence: string }; actor: string }[]>`
      SELECT payload, actor_teammate_id::text AS actor FROM audit_event
       WHERE event_type = 'human-override' AND subject_id = ${ids.dev}::uuid`
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actor).toBe(ids.platform)
    expect(rows[0]!.payload.area).toBe('send-to-person')
    expect(rows[0]!.payload.sentence).toBe(
      `Name ${ids.platform.slice(0, 4)} chose to send li-dev a note about "A sync conflict" after seeing this warning: "They cannot open this page. They will see only this note."`,
    )
    const none = await t.client`SELECT 1 FROM audit_event WHERE event_type = 'human-override' AND subject_id = ${ids.adminA}::uuid`
    expect(none).toHaveLength(0)
  })

  it('a thing already dealt with cannot be sent from a list that keeps no week; a data health one can', async () => {
    await reportCondition(t.db, 'project-request', { key: 'project-request:gone', regionId: ids.regionA }, { line: 'Gone request' })
    await clearCondition(t.db, 'project-request', 'project-request:gone')
    await expect(send(ids.adminA, { kind: 'project-request', subjectKey: 'project-request:gone', teammateId: ids.adminA })).rejects.toMatchObject({ statusCode: 409 })
    await reportCondition(t.db, 'sync-conflict', { key: 'sync-conflict:healed', regionId: ids.regionA }, { line: 'Healed conflict' })
    await clearCondition(t.db, 'sync-conflict', 'sync-conflict:healed')
    expect(await send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:healed', teammateId: ids.adminA })).toMatchObject({ sent: false, canOpen: true })
  })

  it('only what the sender can see, only to someone who has signed in, only for admins', async () => {
    await expect(send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:s2', teammateId: ids.adminA })).rejects.toMatchObject({ statusCode: 404 })
    await expect(send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:none', teammateId: ids.adminA })).rejects.toMatchObject({ statusCode: 404 })
    await expect(send(ids.adminA, { kind: 'not-a-kind', subjectKey: 'x', teammateId: ids.adminA })).rejects.toMatchObject({ statusCode: 404 })
    await expect(send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1', teammateId: ids.neverSigned })).rejects.toMatchObject({ statusCode: 422 })
    await expect(send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1', teammateId: ids.adminB })).rejects.toMatchObject({ statusCode: 404 })
    expect(await send(ids.adminA, { kind: 'sync-conflict', subjectKey: 'sync-conflict:s1', teammateId: ids.platform })).toMatchObject({ canOpen: true })
    await expect(send(ids.mgr, { kind: 'quota-request', subjectKey: 'quota-request:q1', teammateId: ids.dev })).rejects.toMatchObject({ statusCode: 403 })
  })
})
