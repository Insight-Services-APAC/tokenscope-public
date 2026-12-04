// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { runEndingSoon } from '../../../server/workers/ending-soon'

let t: TestDb
let devId: string
let memberId: string
let regionId: string
let ouId: string
let soonId: string

const DAY = 86_400_000

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'es-r', displayName: 'ES R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'es.svc', code: 'es-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [dev] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-es-dev', email: 'es-dev@x.test', role: 'developer', regionId, orgUnitId: ouId, signedInAt: new Date() })
    .returning()
  devId = dev!.id
  const [member] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-es-member', email: 'es-member@x.test', role: 'developer', regionId, orgUnitId: ouId, signedInAt: new Date() })
    .returning()
  memberId = member!.id

  const [soon] = await t.db
    .insert(schema.project)
    .values({ code: 'ES-SOON', codeHash: 'h-es-soon', displayName: 'Soon', type: 'billable', regionId, costOwningUnitId: ouId, endDate: new Date(Date.now() + 3 * DAY) })
    .returning()
  soonId = soon!.id
  const [far] = await t.db
    .insert(schema.project)
    .values({ code: 'ES-FAR', codeHash: 'h-es-far', displayName: 'Far', type: 'billable', regionId, costOwningUnitId: ouId, endDate: new Date(Date.now() + 30 * DAY) })
    .returning()
  for (const pid of [soonId, far!.id]) {
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective, role) VALUES ('${pid}','${devId}','[2026-01-01,2099-01-01)'::tstzrange, 'manager')`)
    await t.client.unsafe(`INSERT INTO project_assignment (project_id, teammate_id, effective) VALUES ('${pid}','${memberId}','[2026-01-01,2099-01-01)'::tstzrange)`)
  }
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('runEndingSoon', () => {
  it('tells the manager about the in-window project only, not a member who tagged nothing, then holds', async () => {
    const res1 = await runEndingSoon(t.db)
    expect(res1.projectsInWindow).toBe(1)
    expect(res1.warningsDispatched).toBe(1)

    const items = await t.client<{ recipient: string; rel: string | null; subject: string }[]>`
      SELECT recipient_teammate_id::text AS recipient, related_entity_id::text AS rel, subject
        FROM inbox_item WHERE category = 'project-ending-soon'`
    expect(items).toHaveLength(1)
    expect(items[0]!.recipient).toBe(devId)
    expect(items[0]!.rel).toBe(soonId)
    expect(items[0]!.subject).toMatch(/^Soon ends in 3 days/)

    const res2 = await runEndingSoon(t.db)
    expect(res2.warningsDispatched).toBe(0)
    const after = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'project-ending-soon'`
    expect(Number(after[0]!.n)).toBe(1)
  })

  it('clears when the end date moves out of the window, and the item leaves with it', async () => {
    await t.db.execute(sql`UPDATE project SET end_date = now() + interval '60 days' WHERE id = ${soonId}::uuid`)
    const res = await runEndingSoon(t.db)
    expect(res.projectsInWindow).toBe(0)
    expect(res.cleared).toBe(1)
    const live = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM inbox_item
       WHERE category = 'project-ending-soon' AND ack_state IN ('unread', 'read', 'acknowledged')`
    expect(Number(live[0]!.n)).toBe(0)
  })
})
