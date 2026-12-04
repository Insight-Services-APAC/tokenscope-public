// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  recordJoinerSelectionCap,
  JOINER_SELECTION_CAP,
} from '../../../server/workers/azure-monitor-reader'
import * as schema from '../../../drizzle/schema'
import { alertKind, countsForViewer } from '../../../server/alerts'
import { withRlsContext, type RlsContext } from '../../../server/db/rls'

let t: TestDb
let adminId: string
let devId: string

const NOW = new Date('2026-06-20T12:00:00Z')

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'jsc', displayName: 'JSC' }).returning()
  const regionId = region!.id
  const [bu] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'jsc.svc',
      code: 'jsc-svc',
      displayName: 'JSC Services',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  const buId = bu!.id
  const [admin] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-jsc-admin-${randomUUID().slice(0, 8)}`,
      email: `admin.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'platform-admin',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  adminId = admin!.id
  const [dev] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: `oid-jsc-dev-${randomUUID().slice(0, 8)}`,
      email: `dev.${randomUUID().slice(0, 8)}@example.com`,
      regionId,
      orgUnitId: buId,
      role: 'developer',
      isActive: true,
    })
    .returning({ id: schema.teammate.id })
  devId = dev!.id
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function episodes(): Promise<
  { subjectKey: string; cleared: boolean; facts: Record<string, unknown> }[]
> {
  const rows = await t.client<{ subject_key: string; cleared: boolean; facts: Record<string, unknown> }[]>`
    SELECT subject_key, cleared_at IS NOT NULL AS cleared, facts
      FROM alert_condition WHERE kind = ${JOINER_SELECTION_CAP} ORDER BY opened_at`
  return rows.map((r) => ({ subjectKey: r.subject_key, cleared: r.cleared, facts: r.facts }))
}

const open = async () => (await episodes()).filter((r) => !r.cleared)

async function countsFor(teammateId: string, role: RlsContext['userRole']) {
  return withRlsContext(t.db, { userTeammateId: teammateId, userRole: role, userRegionId: '', userOrgPath: '' }, (tx) =>
    countsForViewer(tx),
  )
}

describe('recordJoinerSelectionCap', () => {
  it('opens ONE condition on a capped run, never duplicates it, and clears it when the selection fits', async () => {
    await t.client`DELETE FROM alert_condition WHERE kind = ${JOINER_SELECTION_CAP}`

    const first = await recordJoinerSelectionCap(t.db, 500, { now: NOW })
    expect(first).toEqual({ raised: 1, skippedExisting: 0, autoResolved: 0 })
    const raised = await episodes()
    expect(raised.length).toBe(1)
    expect((await countsFor(adminId, 'global-finops'))['admin-diagnostics']).toBe(1)
    expect((await countsFor(devId, 'developer'))['admin-diagnostics']).toBeUndefined()
    const [inbox] = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = ${JOINER_SELECTION_CAP}`
    expect(Number(inbox!.n)).toBe(0)
    expect(alertKind(JOINER_SELECTION_CAP).severity).toBe('attention')
    expect(raised[0]!.subjectKey).toBe('read-path')
    expect(raised[0]!.facts.cap).toBe(500)
    expect(raised[0]!.facts.worker).toBe('azure-monitor-read')
    expect(String(raised[0]!.facts.line)).toContain('capped at 500 devices')
    expect(String(raised[0]!.facts.hint)).toContain('NUXT_JOINER_INSTANCE_CAP')

    const second = await recordJoinerSelectionCap(t.db, 500, { now: NOW })
    expect(second).toEqual({ raised: 0, skippedExisting: 1, autoResolved: 0 })
    expect((await episodes()).length).toBe(1)

    const third = await recordJoinerSelectionCap(t.db, 200, { now: NOW })
    expect(third.raised).toBe(0)
    expect((await open()).length).toBe(1)

    const recovered = await recordJoinerSelectionCap(t.db, null, { now: NOW })
    expect(recovered).toEqual({ raised: 0, skippedExisting: 0, autoResolved: 1 })
    expect((await open()).length).toBe(0)
    expect((await episodes())[0]!.cleared).toBe(true)
    expect((await countsFor(adminId, 'global-finops'))['admin-diagnostics']).toBeUndefined()

    const quiet = await recordJoinerSelectionCap(t.db, null, { now: NOW })
    expect(quiet).toEqual({ raised: 0, skippedExisting: 0, autoResolved: 0 })
    expect((await episodes()).length).toBe(1)

    const relapse = await recordJoinerSelectionCap(t.db, 500, { now: NOW })
    expect(relapse.raised).toBe(1)
    expect((await open()).length).toBe(1)
    expect((await episodes()).length).toBe(2)
  })
})
