// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { advanceCacheReadsHandoff } from '../../../server/usage/cache-reads-handoff'

let t: TestDb
let teammateId = ''

const state = async (): Promise<string | null> =>
  (await t.client<{ value: string }[]>`SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'cache-reads-0235'`)[0]?.value ?? null

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('crh', 'CRH') RETURNING id::text AS id`
  const [u] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${r!.id}::uuid, 'crh', 'crh-bu', 'CRH BU', 'bu', true) RETURNING id::text AS id`
  const [tm] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id)
    VALUES ('oid-crh', 'crh@x.test', 'CRH', 'developer', ${r!.id}::uuid, ${u!.id}::uuid) RETURNING id::text AS id`
  teammateId = tm!.id
  await t.client`
    INSERT INTO unaccounted_usage (teammate_id, region_id, org_unit_id, day, tool, cost_usd, tokens)
    VALUES (${teammateId}::uuid, ${r!.id}::uuid, ${u!.id}::uuid, usage_today() - 10, 'claude-code', 5, 100),
           (${teammateId}::uuid, ${r!.id}::uuid, ${u!.id}::uuid, usage_today() - 400, 'claude-code', 5, 100)`
  await t.client`
    INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
    VALUES (usage_today() - 10, ${teammateId}::uuid, ${r!.id}::uuid, ${u!.id}::uuid, 'claude-code', 'claude-opus-4', 'otel', 'own-tag', 5, 100, 1)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

const age = async (minutes: number) => {
  await t.client`UPDATE kv_store SET updated_at = now() - make_interval(mins => ${minutes}) WHERE mount = 'usage-rollup' AND key = 'cache-reads-0235'`
}

describe('the cache-read repair of migration 0235 (issue 1032)', () => {
  it('arms first and queues nothing until the previous revision cannot still be running', async () => {
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('armed')
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('armed')
    const [q] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM unaccounted_recompute_request`
    expect(q!.n).toBe(0)
  })

  it('then queues the remainders, over the repair days only, and nothing for the rollup yet', async () => {
    await age(16)
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('recompute')
    expect(await state()).toMatch(/^recompute:\d{4}-\d{2}-\d{2}$/)
    const [q] = await t.client<{ span: number }[]>`
      SELECT (last_day - first_day)::int AS span FROM unaccounted_recompute_request WHERE teammate_id = ${teammateId}::uuid`
    expect(q!.span).toBe(0)
    const [rb] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM usage_rollup_rebuild WHERE dedupe_key = 'cache-reads-0235'`
    expect(rb!.n).toBe(0)
  })

  it('waits while a remainder request from the handoff day or before is left, the handoff day itself included', async () => {
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('recompute')
    await t.client`UPDATE unaccounted_recompute_request SET first_day = usage_today(), last_day = usage_today()`
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('recompute')
  })

  it('stops waiting after a day, so a request that keeps failing cannot hide the split for good', async () => {
    await age(24 * 60 + 1)
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('rebuild')
  })

  it('queues the rollup rebuild up to today, then reads done once it has drained', async () => {
    const [rb] = await t.client<{ first: string; last: string; today: string }[]>`
      SELECT first_day::text AS first, last_day::text AS last, usage_today()::text AS today FROM usage_rollup_rebuild WHERE dedupe_key = 'cache-reads-0235'`
    expect(rb!.last).toBe(rb!.today)
    expect(rb!.first < rb!.last).toBe(true)
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('rebuild')
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'cache-reads-0235'`
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('done')
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('done')
    expect(await state()).toBe('done')
  })

  it('moves on as soon as the remainders are done', async () => {
    await t.client`DELETE FROM unaccounted_recompute_request`
    await t.client`UPDATE kv_store SET value = 'recompute:' || usage_today()::text, updated_at = now() WHERE mount = 'usage-rollup' AND key = 'cache-reads-0235'`
    expect(await advanceCacheReadsHandoff(t.db as never)).toBe('rebuild')
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = 'cache-reads-0235'`
  })
})
