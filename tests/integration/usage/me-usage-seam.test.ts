// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { UnallocatedSummary } from '../../../server/utils/me-queries'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { getMyUsage } from '../../../server/utils/me-queries'

let t: TestDb
let regionId = ''
let orgUnitId = ''
let teammateId = ''
let projectId = ''
let instanceId = ''

const NOW = new Date('2026-06-15T12:00:00.000Z')

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'ms', displayName: 'MS' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ms', code: 'ms-bu', displayName: 'MS', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ms', email: 'ms@x.test', displayName: 'MS', regionId, orgUnitId })
    .returning()
  teammateId = tm!.id
  const [pr] = await t.db
    .insert(schema.project)
    .values({ code: 'ms-proj', codeHash: 'h-ms-proj', displayName: 'MS Project', type: 'billable', regionId, costOwningUnitId: orgUnitId })
    .returning()
  projectId = pr!.id

  await t.client`INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
    VALUES (gen_random_uuid(), 'p-ms', ${teammateId}::uuid, 'claude-code', ${regionId}::uuid, ${orgUnitId}::uuid, 'h', 'P')`
  const [inst] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid LIMIT 1`
  instanceId = inst!.id
})

afterAll(async () => {
  await stopTestDb(t)
})

async function emit(tsIso: string, costUsd: number, session: string): Promise<void> {
  await t.client`INSERT INTO attribution_record
      (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
       tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
    VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
            ${projectId}::uuid, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${costUsd},
            'tier-1', 'estimated', ${tsIso}::timestamptz, ${session})`
}

async function bucketCost(): Promise<number> {
  const usage = await getMyUsage(t.db, teammateId, NOW)
  const b = usage.buckets.find((x) => x.project_code === 'ms-proj')
  return b ? Number(b.cost_usd) : 0
}

describe('month-to-date, not month-unbounded', () => {
  it('counts spend that has already happened', async () => {
    await emit('2026-06-10T00:00:00.000Z', 11, 'sess-past')
    expect(await bucketCost()).toBeCloseTo(11, 2)
  })

  it('EXCLUDES a row dated later this month', async () => {
    await emit('2026-06-20T00:00:00.000Z', 500, 'sess-future')
    expect(await bucketCost()).toBeCloseTo(11, 2)
    expect(await bucketCost()).not.toBeCloseTo(511, 2)
  })

  it('excludes a row from a DIFFERENT month, in both directions', async () => {
    await emit('2026-05-31T23:59:59.000Z', 700, 'sess-prev')
    await emit('2026-07-01T00:00:01.000Z', 900, 'sess-next')
    expect(await bucketCost()).toBeCloseTo(11, 2)
  })
})

describe('one lane, through the seam', () => {
  it('sums OTel and the reconciled API gap as ONE figure', async () => {
    await t.db.insert(schema.unaccountedUsage).values({
      teammateId,
      regionId,
      orgUnitId,
      day: '2026-06-12',
      tool: 'claude-code',
      costUsd: '7',
      projectId,
      source: 'api-reconciled',
    })
    expect(await bucketCost()).toBeCloseTo(18, 2)
  })

  it('agrees with v_complete_usage read directly for the same teammate+project', async () => {
    const [row] = await t.client<{ total: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total
      FROM v_complete_usage
      WHERE teammate_id = ${teammateId}::uuid
        AND project_id = ${projectId}::uuid
        AND ts_event >= '2026-06-01T00:00:00.000Z'::timestamptz
        AND ts_event <  ${NOW.toISOString()}::timestamptz`
    expect(await bucketCost()).toBeCloseTo(Number(row!.total), 2)
  })

  it('excludes a dev-confirmed forgery, via the view rather than a local copy', async () => {
    await emit('2026-06-11T00:00:00.000Z', 250, 'sess-forged')
    await t.client`INSERT INTO session_quarantine
        (conversation_id, instance_id, teammate_id, region_id, org_unit_id,
         session_ts_start, session_ts_end, instance_ts_start, reason)
      VALUES ('sess-forged', ${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid,
              ${orgUnitId}::uuid, now(), now(), now(), 'api-uncorroborated')`
    try {
      expect(await bucketCost()).toBeCloseTo(18, 2)
    } finally {
      await t.client`DELETE FROM session_quarantine WHERE conversation_id = 'sess-forged'`
      await t.client`DELETE FROM attribution_record WHERE claude_session_id = 'sess-forged'`
    }
  })
})

describe('the untaggable arm (mig 0101) counts as usage without becoming work', () => {
  const CLAUDE_AI_USD = 25
  const COPILOT_AGENT_USD = 18
  const UNTAGGED_USD = 4

  const unallocated = async (): Promise<UnallocatedSummary> =>
    (await getMyUsage(t.db, teammateId, NOW)).unallocated

  beforeAll(async () => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${instanceId}::uuid, ${teammateId}::uuid, ${regionId}::uuid, ${orgUnitId}::uuid,
              NULL, 'claude-code', 'claude-sonnet-4-6', 'input', 100, ${UNTAGGED_USD},
              'tier-1', 'estimated', '2026-06-13T00:00:00.000Z'::timestamptz, 'sess-untagged')`
    await t.client`INSERT INTO actual_spend
        (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source,
         region_id, org_unit_id, cost_owning_unit_id, dimension_source)
      VALUES (${teammateId}::uuid, '2026-06-12'::date, 'claude-ai', 1000, 1000, ${CLAUDE_AI_USD},
              'anthropic-analytics-api', ${regionId}::uuid, ${orgUnitId}::uuid, ${orgUnitId}::uuid,
              'ingest-snapshot')`
    await t.client`INSERT INTO reconciliation_record
        (teammate_id, provider, enterprise_ref, period_date, category, scope, region_id, org_unit_id,
         cost_owning_unit_id, actual_qty, actual_unit_type, actual_usd, otel_attributed_usd, delta_usd,
         spend_class, disposition, status)
      VALUES (${teammateId}::uuid, 'github', 'ent-ms', '2026-06-14'::date, 'copilot_coding_agent',
              'teammate', ${regionId}::uuid, ${orgUnitId}::uuid, ${orgUnitId}::uuid,
              '10', 'ai-credits', ${String(COPILOT_AGENT_USD)}, '0', ${String(COPILOT_AGENT_USD)},
              'indicative', 'ingest_only', 'proposed')`
  })

  it('counts provider-only usage in the unallocated total, both branches of the arm', async () => {
    const u = await unallocated()
    expect(Number(u.untaggable_cost_usd)).toBeCloseTo(CLAUDE_AI_USD + COPILOT_AGENT_USD, 2)
    expect(Number(u.untaggable_cost_usd)).not.toBeCloseTo(CLAUDE_AI_USD, 2)
    expect(Number(u.untaggable_cost_usd)).not.toBeCloseTo(COPILOT_AGENT_USD, 2)
    expect(Number(u.total_cost_usd)).toBeCloseTo(
      UNTAGGED_USD + CLAUDE_AI_USD + COPILOT_AGENT_USD,
      2,
    )
    expect(Number(u.total_cost_usd)).not.toBeCloseTo(UNTAGGED_USD, 2)
  })

  it('keeps it OUT of the needs-tagging queue — untaggable is not untagged', async () => {
    const u = await unallocated()
    expect(u.needs_tagging_count).toBe(1)
    expect(u.needs_tagging_sessions).toBe(1)
    expect(u.needs_tagging_days).toBe(0)
    expect(Number(u.untagged_cost_usd)).toBeCloseTo(UNTAGGED_USD, 2)
    expect(Number(u.untagged_cost_usd)).not.toBeCloseTo(
      UNTAGGED_USD + CLAUDE_AI_USD + COPILOT_AGENT_USD,
      2,
    )
  })

  it('the four buckets still foot to the unallocated total', async () => {
    const u = await unallocated()
    expect(
      Number(u.tagged_cost_usd) +
        Number(u.untagged_cost_usd) +
        Number(u.dismissed_cost_usd) +
        Number(u.untaggable_cost_usd),
    ).toBeCloseTo(Number(u.total_cost_usd), 2)
  })

  it('agrees with v_complete_usage arm 3 read directly — one definition, not two', async () => {
    const [row] = await t.client<{ total: string; items: string }[]>`
      SELECT COALESCE(SUM(cost_usd), 0)::text AS total, COUNT(*)::text AS items
      FROM v_complete_usage
      WHERE teammate_id = ${teammateId}::uuid
        AND project_id IS NULL
        AND usage_provenance = 'provider-usage'
        AND ts_event >= '2026-06-01T00:00:00.000Z'::timestamptz`
    const u = await unallocated()
    expect(Number(u.untaggable_cost_usd)).toBeCloseTo(Number(row!.total), 2)
    expect(u.untaggable_count).toBe(Number(row!.items))
  })

  it('adds nothing to a project bucket — arm 3 has no project to belong to', async () => {
    expect(await bucketCost()).toBeCloseTo(18, 2)
  })
})
