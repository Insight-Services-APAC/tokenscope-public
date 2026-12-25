// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import {
  advanceUnpricedRecordsHandoff,
  advanceUnpricedTokensHandoff,
  UNPRICED_RECORDS_HANDOFF_KEY,
  UNPRICED_TOKENS_HANDOFF_KEY,
} from '../../../server/usage/unpriced-tokens-handoff'

let t: TestDb
let teammateId = ''
let regionId = ''
let unitId = ''

const age = async (minutes: number) => {
  await t.client`UPDATE kv_store SET updated_at = now() - make_interval(mins => ${minutes}) WHERE mount = 'usage-rollup' AND key = ${UNPRICED_TOKENS_HANDOFF_KEY}`
}
const queued = async () =>
  (await t.client<{ tool: string | null; span: number }[]>`
    SELECT tool, (last_day - first_day)::int AS span FROM usage_rollup_rebuild WHERE dedupe_key = ${UNPRICED_TOKENS_HANDOFF_KEY}`)[0] ?? null

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.client<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('uth', 'UTH') RETURNING id::text AS id`
  regionId = r!.id
  const [u] = await t.client<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'uth', 'uth-bu', 'UTH BU', 'bu', true) RETURNING id::text AS id`
  unitId = u!.id
  const [tm] = await t.client<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id)
    VALUES ('oid-uth', 'uth@x.test', 'UTH', 'developer', ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`
  teammateId = tm!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the Codex rebuild of migration 0258 (unpriced tokens apart)', () => {
  it('arms first and queues nothing while the previous revision may still be running', async () => {
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('armed')
    await age(5)
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('armed')
    expect(await queued()).toBeNull()
  })

  it('with no Codex usage, finishes without queueing anything', async () => {
    await age(16)
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('done')
    expect(await queued()).toBeNull()
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = ${UNPRICED_TOKENS_HANDOFF_KEY}`
  })

  it('then rebuilds Codex days only, from the first Codex day to today, and is done once the rebuild drains', async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      VALUES (usage_today() - 20, ${teammateId}::uuid, ${regionId}::uuid, ${unitId}::uuid, 'codex', 'gpt-5', 'otel', 'own-tag', 5, 100, 1),
             (usage_today() - 90, ${teammateId}::uuid, ${regionId}::uuid, ${unitId}::uuid, 'claude-code', 'claude-opus-4', 'otel', 'own-tag', 5, 100, 1)`
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('armed')
    await age(16)
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('rebuild')
    expect(await queued()).toEqual({ tool: 'codex', span: 20 })
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('rebuild')
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${UNPRICED_TOKENS_HANDOFF_KEY}`
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('done')
    expect(await advanceUnpricedTokensHandoff(t.db as never)).toBe('done')
    const kept = await t.client`SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = 'unpriced-tokens-0258-floor'`
    expect(kept).toEqual([{ value: '-infinity' }])
  })
})

describe('the Codex rebuild of migration 0264 (unpriced records), on its own key', () => {
  const queuedRecords = async () =>
    (await t.client<{ tool: string | null; reason: string }[]>`
      SELECT tool, reason FROM usage_rollup_rebuild WHERE dedupe_key = ${UNPRICED_RECORDS_HANDOFF_KEY}`)[0] ?? null

  it('arms, then queues one rebuild of Codex days apart from the 0258 one, and is done once it drains', async () => {
    expect(await advanceUnpricedRecordsHandoff(t.db as never)).toBe('armed')
    expect(await queuedRecords()).toBeNull()
    await t.client`UPDATE kv_store SET updated_at = now() - make_interval(mins => 16) WHERE mount = 'usage-rollup' AND key = ${UNPRICED_RECORDS_HANDOFF_KEY}`
    expect(await advanceUnpricedRecordsHandoff(t.db as never)).toBe('rebuild')
    expect(await queuedRecords()).toEqual({ tool: 'codex', reason: '0264: unpriced records in the rollup' })
    await t.client`DELETE FROM usage_rollup_rebuild WHERE dedupe_key = ${UNPRICED_RECORDS_HANDOFF_KEY}`
    expect(await advanceUnpricedRecordsHandoff(t.db as never)).toBe('done')
    const [tokens] = await t.client<{ value: string }[]>`
      SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${UNPRICED_TOKENS_HANDOFF_KEY}`
    expect(tokens!.value, 'the 0258 handoff keeps its own state').toBe('done')
  })
})
