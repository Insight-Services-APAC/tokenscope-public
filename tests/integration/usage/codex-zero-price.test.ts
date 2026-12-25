// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { runUsageRollup } from '../../../server/workers/usage-rollup'
import { runReadJoiner } from '../../../server/workers/azure-monitor-reader'
import type { TelemetryReader } from '../../../server/azure/reader'
import { teammateWindowDaily } from '../../../server/usage/me-usage-window'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { codexUsageBetween } from '../../../server/ai-budget/forecast-loader'
import { codexSourceOf, fetchTierExposure } from '../../../server/reporting/engine/tier-exposure'
import { wholeCompanyFinance, wholeCompanyUsage } from '../../../server/reporting/engine/scope'
import { UNPRICED_TOKENS_FLOOR_KEY, UNPRICED_TOKENS_HANDOFF_KEY } from '../../../server/usage/unpriced-tokens-handoff'

// why(invariant): usage whose accepted price is $0 costs $0.00 before and after its day settles; only a row the 0258 rebuild has not rewritten still reads as unpriced.
const U = (n: number) => `9a1e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const [REGION, UNIT, PERSON, INSTANCE, CARD] = [1, 2, 3, 4, 5].map(U) as [string, string, string, string, string]
// why(invariant): a settled day inside the rollup's horizon, whenever this runs.
const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10)
const DAY = day(5)
const WINDOW = { startIso: `${day(8)}T00:00:00.000Z`, endIso: `${day(2)}T00:00:00.000Z` }

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  await t.client.unsafe(`
    INSERT INTO region (id, code, display_name) VALUES ('${REGION}','zp','ZP');
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES ('${UNIT}','${REGION}','zp'::ltree,'zp-bu','ZP','bu',true);
    INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES ('${PERSON}','oid-zp','zp@x.test','${REGION}','${UNIT}');
    INSERT INTO instance_attestation
      (instance_id, principal_oid, teammate_id, tool, ts_start, ts_actual_end, region_id, org_unit_id, attestation_state)
      VALUES ('${INSTANCE}','oid-zp','${PERSON}','codex','${DAY}T09:00:00Z','${DAY}T11:00:00Z','${REGION}','${UNIT}','unassigned');
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version)
      VALUES ('${CARD}','openai:codex',tstzrange('${day(30)}T00:00:00Z','${day(0)}T00:00:00Z'),'list','{}'::jsonb,1);
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES ('${CARD}','input',1000000,0,'codex-free');
  `)
  const reader = {
    getSessionUsage: async () => [{ tokens: 500_000, tokenType: 'input', model: 'codex-free', tsEvent: `${DAY}T10:00:00Z` }],
  } as unknown as TelemetryReader
  await runReadJoiner(t.db, reader, { sessionIds: [INSTANCE] })
}, 300_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

const handoff = (value: string) => t.client`
  INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${UNPRICED_TOKENS_HANDOFF_KEY}, ${value})
  ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`

async function readers() {
  const gate = await resolveRollupGate(t.db as never, WINDOW, new Date().toISOString(), PERSON)
  const mine = await teammateWindowDaily(t.db as never, PERSON, WINDOW, gate)
  const budget = await codexUsageBetween(t.db as never, day(8), day(2))
  const tier = await fetchTierExposure(t.db, wholeCompanyFinance, WINDOW as never, codexSourceOf(wholeCompanyUsage))
  return { gate, mine: mine.unpriced === true, budget: budget.unpriced, tier: tier.providers.find((p) => p.provider === 'openai') }
}

describe('Codex usage priced at $0', () => {
  it('is priced on the event and on the live path', async () => {
    const rows = await t.client`SELECT cost_usd::text AS cost, rate_card_id::text AS card, metadata->>'cost_availability' AS availability FROM attribution_record`
    expect(rows).toEqual([{ cost: '0.000000', card: CARD, availability: null }])
    const [live] = await t.client`SELECT SUM(unpriced_tokens)::int AS n FROM v_resolved_usage WHERE teammate_id = ${PERSON}::uuid`
    expect(live!.n).toBe(0)
    expect((await readers()).mine).toBe(false)
  })

  it('stays priced once its day is settled in the rollup', async () => {
    await buildUsageRollup(t.db)
    // why(invariant): the nightly sweep starts at 03:00 UTC, so before that a new database has none and no day reads as settled.
    for (let pass = 0; pass < 20; pass++) {
      await runUsageRollup(t.db, { forceWide: pass === 0 })
      const [w] = await t.client<{ n: number }[]>`
        SELECT ((SELECT count(*) FROM usage_rollup_rebuild) + (SELECT count(*) FROM usage_rollup_refresh))::int AS n`
      if (w!.n === 0) break
    }
    await t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
    await t.client`INSERT INTO worker_run (worker_name, status, started_at, finished_at) VALUES ('usage-rollup', 'success', now(), now())`
    await handoff('done')
    const after = await readers()
    expect(after.gate, 'the day must be read from the rollup here').not.toBeNull()
    expect(after.mine).toBe(false)
    expect(after.budget).toBe(false)
    expect(after.tier?.unbandedTokens ?? 0).toBe(0)
  })

  it('a row the rebuild has not rewritten still reads as unpriced: while it runs, and below the archive floor', async () => {
    await handoff('rebuild')
    expect((await readers()).budget).toBe(true)
    await handoff('done')
    await t.client`UPDATE provider_usage_archive_state SET archived_through = ${day(1)}::date WHERE id = 'singleton'`
    const below = await readers()
    expect(below.budget).toBe(true)
    expect(below.mine).toBe(true)
    // why(invariant): the archive moved past this day after the rebuild had rewritten it.
    await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', ${UNPRICED_TOKENS_FLOOR_KEY}, '-infinity')`
    expect((await readers()).budget).toBe(false)
    await t.client`UPDATE provider_usage_archive_state SET archived_through = NULL WHERE id = 'singleton'`
  })
})
