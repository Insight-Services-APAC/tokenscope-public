// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import { WATERMARK_LOOKBACK_MS, type TelemetryReader, type UsageRecord } from '../../../server/azure/reader'

let t: TestDb
const INSTANCE = '66666666-6666-6666-6666-666666666666'
const PROJECT = '44444444-4444-4444-4444-444444444444'
const PRE = '2026-05-31T23:00:00Z'
const IN_GRACE = '2026-06-01T01:00:00Z'
const POST = '2026-06-01T05:00:00Z'

class StubReader {
  constructor(public readonly map: Map<string, UsageRecord[]>) {}
  async getSessionUsage(sessionId: string, sinceTsEvent?: Date): Promise<UsageRecord[]> {
    const all = this.map.get(sessionId) ?? []
    if (!sinceTsEvent) return all
    const cutoff = sinceTsEvent.getTime() - WATERMARK_LOOKBACK_MS
    return all.filter((u) => new Date(u.tsEvent).getTime() > cutoff)
  }
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES
      ('11111111-1111-1111-1111-111111111111','apac','APAC');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type)
      VALUES ('22222222-2222-2222-2222-222222222222','11111111-1111-1111-1111-111111111111',
              'apac.services'::ltree,'apac-svcs','APAC Services','bu');
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
      VALUES ('33333333-3333-3333-3333-333333333333','oid','dev@i.com',
              '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222');
    -- Project ENDED 2026-06-01.
    INSERT INTO project (id, code, code_hash, display_name, type, region_id, cost_owning_unit_id, end_date)
      VALUES ('${PROJECT}','CSL-AII','h-afl-aii','Contoso League','billable',
              '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
              '2026-06-01T00:00:00Z');
    INSERT INTO project_assignment (project_id, teammate_id, effective)
      VALUES ('${PROJECT}','33333333-3333-3333-3333-333333333333','[2026-01-01,2099-01-01)'::tstzrange);
    INSERT INTO instance_attestation
      (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
       tool, session_token_hash, ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id)
    VALUES
      ('${INSTANCE}','oid','dev@i.com','33333333-3333-3333-3333-333333333333','h-afl-aii','CSL-AII',
       'claude-code','hashS','2026-05-31T22:00:00Z','2026-06-01T06:00:00Z',
       '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
       '22222222-2222-2222-2222-222222222222');
  `)
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('runReadJoiner — end_date spill', () => {
  it('splits a boundary-spanning conversation: pre-end attributed, post-end spilled', async () => {
    const reader = new StubReader(
      new Map([
        [
          INSTANCE,
          [
            { tokens: 1000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: PRE, projectCodeHash: 'h-afl-aii' },
            { tokens: 1000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: IN_GRACE, projectCodeHash: 'h-afl-aii' },
            { tokens: 1000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: POST, projectCodeHash: 'h-afl-aii' },
          ],
        ],
      ]),
    ) as unknown as TelemetryReader

    const res = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(res.attributionRowsWritten).toBe(3)
    expect(res.spansSpilledEnded).toBe(1)

    const attributed = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND project_id = ${PROJECT}::uuid`
    expect(Number(attributed[0]!.n)).toBe(2)

    const spilled = await t.client<{ n: string; cou: string | null }[]>`
      SELECT COUNT(*)::text AS n, MAX(cost_owning_unit_id::text) AS cou FROM attribution_record
      WHERE instance_id = ${INSTANCE}::uuid AND project_id IS NULL`
    expect(Number(spilled[0]!.n)).toBe(1)
    expect(spilled[0]!.cou).toBeNull()
  })

  it('honors a REGION grace=0 override — an in-grace event that stayed attributed now spills', async () => {
    await t.client.unsafe(`
      INSERT INTO project_lifecycle_policy (scope_type, scope_id, grace_hours, warn_days)
      VALUES ('region', '11111111-1111-1111-1111-111111111111', 0, 7)`)
    const inst2 = '77777777-7777-7777-7777-777777777777'
    await t.client.unsafe(`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id)
      VALUES
        ('${inst2}','oid','dev@i.com','33333333-3333-3333-3333-333333333333','h-afl-aii','CSL-AII',
         'claude-code','hashS2','2026-05-31T22:00:00Z','2026-06-01T06:00:00Z',
         '11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
         '22222222-2222-2222-2222-222222222222')`)
    const reader = new StubReader(
      new Map([[inst2, [{ tokens: 1000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: IN_GRACE, projectCodeHash: 'h-afl-aii' }]]]),
    ) as unknown as TelemetryReader
    const res = await runReadJoiner(t.db, reader, { sessionIds: [inst2] })
    expect(res.spansSpilledEnded).toBe(1)
    const spilled = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM attribution_record WHERE instance_id = ${inst2}::uuid AND project_id IS NULL`
    expect(Number(spilled[0]!.n)).toBe(1)
  })

  it('re-run does NOT re-count, re-audit, or re-notify (gated on newly-written rows)', async () => {
    const noticesBefore = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM alert_notice WHERE kind = 'project-ended-retag'`
    expect(Number(noticesBefore[0]!.n)).toBe(1)
    const inboxBefore = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'project-ended-retag'`
    const auditBefore = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event WHERE event_type = 'attribution-spill-ended'`
    const reader = new StubReader(
      new Map([[INSTANCE, [{ tokens: 1000, tokenType: 'output', model: 'claude-sonnet-4-7', tsEvent: POST, projectCodeHash: 'h-afl-aii' }]]]),
    ) as unknown as TelemetryReader
    const res = await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
    expect(res.spansSpilledEnded).toBe(0)

    const inboxAfter = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM inbox_item WHERE category = 'project-ended-retag'`
    const auditAfter = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM audit_event WHERE event_type = 'attribution-spill-ended'`
    expect(Number(inboxAfter[0]!.n)).toBe(Number(inboxBefore[0]!.n))
    const noticesAfter = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM alert_notice WHERE kind = 'project-ended-retag'`
    expect(Number(noticesAfter[0]!.n)).toBe(1)
    expect(Number(auditAfter[0]!.n)).toBe(Number(auditBefore[0]!.n))
  })
})
