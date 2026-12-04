// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { reportCondition, clearCondition, clearProject } from '../../../server/alerts'
import patchItem from '../../../server/api/v1/me/inbox/[id].patch'

const MIGRATION = readFileSync(resolve(__dirname, '../../../drizzle/migrations/0194_alert_inbox_upgrade.sql'), 'utf8')

let t: TestDb
let dev = ''
let admin = ''
let regionId = ''
let unitId = ''
let upProject = ''

async function item(recipient: string, category: string, minutesAgo: number, extra: { ack?: string; body?: Record<string, unknown> } = {}) {
  const [r] = await t.client<{ id: string }[]>`
    INSERT INTO inbox_item (recipient_teammate_id, category, severity, subject, body, ack_state, created_at)
    VALUES (${recipient}::uuid, ${category}, 'attention', ${category}, ${JSON.stringify(extra.body ?? {})}::jsonb,
            ${extra.ack ?? 'unread'}, now() - (${minutesAgo} * interval '1 minute'))
    RETURNING id::text AS id`
  return r!.id
}
async function stateOf(id: string) {
  const [r] = await t.client<{ ack_state: string; reason: string | null }[]>`
    SELECT ack_state, body->>'closed_reason' AS reason FROM inbox_item WHERE id = ${id}::uuid`
  return r!
}

const ids: Record<string, string> = {}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'up-a', displayName: 'A' }).returning()
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: r!.id, path: 'up', code: 'up-bu', displayName: 'BU', unitType: 'bu', isCostOwningUnit: true }).returning()
  const mk = async (oid: string, role: string) =>
    (await t.db.insert(schema.teammate).values({ entraOid: oid, email: `${oid}@up.test`, role, regionId: r!.id, orgUnitId: ou!.id, signedInAt: new Date() }).returning())[0]!.id
  dev = await mk('up-dev', 'developer')
  admin = await mk('up-admin', 'admin')
  regionId = r!.id
  unitId = ou!.id

  await t.client.unsafe('DROP INDEX IF EXISTS inbox_item_one_live_per_kind')
  ids.velOld = await item(dev, 'velocity-warning', 300)
  ids.velMid = await item(dev, 'velocity-warning', 200, { ack: 'read' })
  ids.velNew = await item(dev, 'velocity-warning', 100)
  ids.velClosed = await item(dev, 'velocity-warning', 50, { ack: 'dismissed' })
  ids.endingOnly = await item(dev, 'project-ending-soon', 10)
  ids.overA = await item(admin, 'over-budget', 30)
  ids.overB = await item(admin, 'over-budget', 20)
  ids.stalled = await item(admin, 'read-path-stale', 5, { ack: 'acknowledged' })
  ids.untagged = await item(dev, 'untagged-backlog', 15)
  ids.forwarded = await item(admin, 'velocity-warning', 1, { body: { forwarded_from_inbox_item_id: ids.velOld } })

  const [proj] = await t.db.insert(schema.project).values({ code: 'UP-Q', codeHash: 'h-up-q', displayName: 'Up Q', type: 'billable', regionId: r!.id, costOwningUnitId: ou!.id }).returning()
  upProject = proj!.id
  const pr = async (status: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO project_request (requester_teammate_id, status, display_name, type, region_id, cost_owning_unit_id,
                                     proposed_pm_teammate_id, budget_usd, budget_from, budget_to, justification,
                                     decided_at, decided_by, decision_note)
        VALUES (${dev}::uuid, ${status}, 'Waiting project', 'billable', ${r!.id}::uuid, ${ou!.id}::uuid, ${dev}::uuid,
                800, now(), now() + interval '30 days', 'Client work',
                ${status === 'pending' ? null : new Date().toISOString()}::timestamptz, ${status === 'pending' ? null : admin}::uuid,
                ${status === 'rejected' ? 'No' : null})
        RETURNING id::text AS id`
    )[0]!.id
  ids.prPending = await pr('pending')
  ids.prDecided = await pr('rejected')
  const qr = async (status: string) =>
    (
      await t.client<{ id: string }[]>`
        INSERT INTO quota_request (project_id, requester_teammate_id, amount_usd, reason, status, decided_at, decided_by)
        VALUES (${upProject}::uuid, ${dev}::uuid, 250, 'More runs', ${status},
                ${status === 'pending' ? null : new Date().toISOString()}::timestamptz, ${status === 'pending' ? null : admin}::uuid)
        RETURNING id::text AS id`
    )[0]!.id
  ids.qrPending = await qr('pending')
  ids.qrDecided = await qr('withdrawn')

  await t.client.unsafe(MIGRATION)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('migration 0194 over an inbox like dev\'s', () => {
  it('opens a count for every request already waiting, with its producer\'s key and facts; none for a decided one', async () => {
    const rows = await t.client<{ kind: string; subject_key: string; region_id: string; project_id: string | null; teammate_id: string; facts: Record<string, unknown> }[]>`
      SELECT kind, subject_key, region_id::text AS region_id, project_id::text AS project_id, teammate_id::text AS teammate_id, facts
        FROM alert_condition WHERE kind IN ('project-request', 'quota-request') AND cleared_at IS NULL ORDER BY kind`
    expect(rows.map((r) => r.subject_key).sort()).toEqual([`project-request:${ids.prPending}`, `quota-request:${ids.qrPending}`].sort())
    const p = rows.find((r) => r.kind === 'project-request')!
    expect(p).toMatchObject({ region_id: regionId, teammate_id: dev })
    expect(p.facts).toMatchObject({ line: 'Project request: Waiting project', requestId: ids.prPending, href: `/admin/project-requests/${ids.prPending}` })
    const q = rows.find((r) => r.kind === 'quota-request')!
    expect(q).toMatchObject({ project_id: upProject, region_id: regionId, teammate_id: dev })
    expect(q.facts).toMatchObject({ line: 'Budget request on UP-Q', quota_request_id: ids.qrPending, href: '/projects/UP-Q' })
  })

  it('closes work that moved to pages, and says why', async () => {
    for (const k of ['overA', 'overB', 'stalled']) expect(await stateOf(ids[k]!)).toEqual({ ack_state: 'resolved', reason: 'moved-to-page' })
  })

  it('closes retired categories and forwarded copies', async () => {
    expect(await stateOf(ids.untagged!)).toEqual({ ack_state: 'resolved', reason: 'retired' })
    expect(await stateOf(ids.forwarded!)).toEqual({ ack_state: 'resolved', reason: 'forward-retired' })
  })

  it('keeps the newest live about-you item per kind, listing every one; closes the rest; leaves closed items alone', async () => {
    expect(await stateOf(ids.velNew!)).toEqual({ ack_state: 'unread', reason: null })
    expect(await stateOf(ids.velMid!)).toEqual({ ack_state: 'resolved', reason: 'collapsed' })
    expect(await stateOf(ids.velOld!)).toEqual({ ack_state: 'resolved', reason: 'collapsed' })
    expect(await stateOf(ids.velClosed!)).toEqual({ ack_state: 'dismissed', reason: null })
    expect(await stateOf(ids.endingOnly!)).toEqual({ ack_state: 'unread', reason: null })
    const [kept] = await t.client<{ subject: string; lines: { legacyItemId: string; facts: { line: string } }[] }[]>`
      SELECT subject, body->'lines' AS lines FROM inbox_item WHERE id = ${ids.velNew!}::uuid`
    expect(kept!.subject).toBe('velocity-warning (and 2 earlier)')
    expect(kept!.lines.map((l) => l.legacyItemId)).toEqual([ids.velOld, ids.velMid, ids.velNew])
    const [single] = await t.client<{ body: Record<string, unknown> }[]>`SELECT body FROM inbox_item WHERE id = ${ids.endingOnly!}::uuid`
    expect(single!.body).toEqual({})
  })

  it('the engine adds to the kept item without wiping its old lines, and keeps them when its own line leaves', async () => {
    const key = `teammate-week:${dev}:2026-11-16`
    await reportCondition(t.db, 'velocity-warning', { key, teammateId: dev }, { line: 'Your usage is rising this week' })
    const lines = async () =>
      (await t.client<{ lines: { facts: { line: string } }[] }[]>`SELECT body->'lines' AS lines FROM inbox_item WHERE id = ${ids.velNew!}::uuid`)[0]!.lines.map(
        (l) => l.facts.line,
      )
    expect(await lines()).toEqual(['velocity-warning', 'velocity-warning', 'velocity-warning', 'Your usage is rising this week'])
    await clearCondition(t.db, 'velocity-warning', key)
    expect(await lines()).toEqual(['velocity-warning', 'velocity-warning', 'velocity-warning'])
    expect((await stateOf(ids.velNew!)).ack_state).not.toBe('resolved')
  })

  it('an item from before the module keeps its own line when the engine adds one, link and all', async () => {
    const [proj] = await t.db.insert(schema.project).values({ code: 'UP-1', codeHash: 'h-up-1', displayName: 'Up', type: 'billable', regionId, costOwningUnitId: unitId }).returning()
    await t.client`UPDATE inbox_item SET related_entity_kind = 'project', related_entity_id = ${proj!.id}::uuid WHERE id = ${ids.endingOnly!}::uuid`
    await t.db.execute(sql`INSERT INTO project_assignment (project_id, teammate_id, effective, role)
      VALUES (${proj!.id}::uuid, ${dev}::uuid, tstzrange(now() - interval '1 day', NULL), 'manager')`)
    await reportCondition(t.db, 'project-ending-soon', { key: `project:${proj!.id}`, projectId: proj!.id }, { line: 'Up ends on 30 Nov' })
    const [row] = await t.client<{ lines: { legacyItemId?: string; facts: { line: string; relatedEntityId?: string } }[] }[]>`
      SELECT body->'lines' AS lines FROM inbox_item WHERE id = ${ids.endingOnly!}::uuid`
    expect(row!.lines.map((l) => l.facts.line)).toEqual(['project-ending-soon', 'Up ends on 30 Nov'])
    expect(row!.lines[0]!).toMatchObject({ legacyItemId: ids.endingOnly, facts: { relatedEntityId: proj!.id } })

    expect(await clearProject(t.db, proj!.id)).toBe(1)
    const [after] = await t.client<{ lines: { facts: { line: string } }[] }[]>`SELECT body->'lines' AS lines FROM inbox_item WHERE id = ${ids.endingOnly!}::uuid`
    expect(after!.lines.map((l) => l.facts.line)).toEqual(['project-ending-soon'])
  })

  it('reopening an old item while a newer one of its kind is open is a 409', async () => {
    const session = { teammateId: dev, email: 'up-dev@up.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'up', issuedAt: '2026-11-19T00:00:00Z' } as Session
    await expect(
      patchItem(routeEvent({ method: 'PATCH', session, params: { id: ids.velOld! }, body: { ack_state: 'unread' } }) as never),
    ).rejects.toMatchObject({
      statusCode: 409,
      statusMessage: 'Another item of this kind is open and holds what is current.',
      data: { liveItemId: ids.velNew! },
    })
    expect(await patchItem(routeEvent({ method: 'PATCH', session, params: { id: ids.untagged! }, body: { ack_state: 'unread' } }) as never)).toMatchObject({ ack_state: 'unread' })
  })

  it('deletes nothing', async () => {
    const items = Object.entries(ids).filter(([k]) => !/^(pr|qr)/.test(k)).map(([, v]) => v)
    const [{ n }] = (await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM inbox_item WHERE id = ANY(${items}::uuid[])`) as [{ n: number }]
    expect(n).toBe(items.length)
  })

  it('creates the one-live-item index, which then refuses a second live item of a kind', async () => {
    await expect(item(dev, 'velocity-warning', 0)).rejects.toThrow(/inbox_item_one_live_per_kind/)
    expect(await item(dev, 'velocity-warning', 0, { ack: 'resolved' })).toBeTruthy()
  })
})
