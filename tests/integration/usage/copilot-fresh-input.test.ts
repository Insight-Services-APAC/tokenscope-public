// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { advanceCopilotInputHandoff, COPILOT_INPUT_HANDOFF_KEY, REPORTED_INPUT_KEY } from '../../../server/usage/copilot-fresh-input'
import { runAggregateRollup } from '../../../server/workers/aggregate-rollup'
import { WORKERS } from '../../../server/workers/registry'

let t: TestDb
let teammateId = ''
let regionId = ''
let unitId = ''

const DAY_MS = 86_400_000
const noonUtc = (daysAgo: number) => new Date(`${new Date(Date.now() - daysAgo * DAY_MS).toISOString().slice(0, 10)}T12:00:00Z`)

async function call(tool: string, run: string, daysAgo: number, tokens: Record<string, number>, metadata?: Record<string, unknown>) {
  const instanceId = crypto.randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId, principalOid: 'oid-cfi', teammateId, tool, tsStart: noonUtc(daysAgo), regionId, orgUnitId: unitId, attestationState: 'unassigned',
  })
  await t.db.insert(schema.attributionRecord).values(
    Object.entries(tokens).map(([tokenType, n]) => ({
      instanceId, claudeSessionId: `conv-${run}`, teammateId, regionId, orgUnitId: unitId, tool, model: 'gpt-6.1-terra', tokenType,
      tokens: BigInt(n), costUsd: tokenType === 'input' ? '1.500000' : '0.000000', fidelityTier: 'tier-2', costBasis: 'telemetry-only',
      tsEvent: noonUtc(daysAgo), tsRecorded: noonUtc(daysAgo + 5), sourceRunId: run, querySource: 'main',
      ...(tokenType === 'input' && metadata ? { metadata } : {}),
    })),
  )
}

const age = (minutes: number) =>
  t.client`UPDATE kv_store SET updated_at = now() - make_interval(mins => ${minutes}) WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY}`

const runScheduledWorker = async () => (await WORKERS.find((w) => w.name === 'aggregate-rollup')!.run(t.db)) as { mode: string; daysRecomputed: number }
const step = async () =>
  (await t.client<{ value: string }[]>`SELECT value FROM kv_store WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY}`)[0]?.value ?? null

const inputs = async () =>
  Object.fromEntries(
    (await t.client<{ run: string; tokens: number; sent: number | null }[]>`
      SELECT source_run_id AS run, tokens::int AS tokens, (metadata->>${REPORTED_INPUT_KEY})::int AS sent
        FROM attribution_record WHERE token_type = 'input' ORDER BY source_run_id`).map((r) => [r.run, [r.tokens, r.sent]]),
  )

const totals = async () =>
  (await t.client<{ rows: number; usd: number; other: number }[]>`
    SELECT COUNT(*)::int AS rows, SUM(cost_usd)::float8 AS usd, SUM(tokens) FILTER (WHERE token_type <> 'input')::int AS other
      FROM attribution_record`)[0]!

const aggregated = async () =>
  (await t.client<{ tokens: number; usd: number }[]>`
    SELECT SUM(total_tokens)::int AS tokens, SUM(total_cost_usd)::float8 AS usd
      FROM attribution_aggregate WHERE scope_type = 'teammate' AND tool = 'copilot-cli' AND token_type = 'input'`)[0]!

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'cfi', displayName: 'CFI' }).returning()
  regionId = r!.id
  const [u] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cfi', code: 'cfi-bu', displayName: 'CFI BU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  unitId = u!.id
  const [m] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-cfi', email: 'cfi@x.test', regionId, orgUnitId: unitId }).returning()
  teammateId = m!.id

  await call('copilot-cli', 'recent', 2, { input: 47010, output: 669, 'cache-read': 34880, 'cache-write': 12124 })
  await call('copilot-cli', 'more-cache-than-input', 3, { input: 100, output: 5, 'cache-read': 90, 'cache-write': 40 })
  await call('copilot-cli', 'already-fresh', 4, { input: 6, output: 669, 'cache-read': 34880 }, { [REPORTED_INPUT_KEY]: 34886 })
  await call('copilot-cli', 'old', 12, { input: 1000, output: 10, 'cache-read': 900 })
  await call('claude-code', 'claude', 2, { input: 500, output: 10, 'cache-read': 400 })
  await call('codex', 'codex', 2, { input: 500, output: 10, 'cache-read': 400 })
  await runAggregateRollup(t.db)
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, result)
    VALUES ('aggregate-rollup', 'success', now(), now(), ${JSON.stringify({ backfillComplete: true })}::jsonb)`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('stored Copilot rows: input without its cache tokens', () => {
  const stored = { recent: [47010, null], 'more-cache-than-input': [100, null], 'already-fresh': [6, 34886], old: [1000, null], claude: [500, null], codex: [500, null] }
  const fresh = { recent: [6, 47010], 'more-cache-than-input': [100, 100], 'already-fresh': [6, 34886], old: [100, 1000], claude: [500, null], codex: [500, null] }

  it('changes nothing while the previous revision may still be writing', async () => {
    expect(await advanceCopilotInputHandoff(t.db)).toEqual({ state: 'armed', recompute: null })
    await age(5)
    expect(await advanceCopilotInputHandoff(t.db)).toEqual({ state: 'armed', recompute: null })
    expect(await inputs()).toEqual(stored)
  })

  it('converts newest days first, then the rest, with an empty usage rollup, and touches Copilot input rows only', async () => {
    const before = await totals()
    const summed = await aggregated()
    await age(16)
    const first = await advanceCopilotInputHandoff(t.db)
    expect(first.state).toBe('convert')
    expect(await inputs()).toEqual({ ...fresh, old: stored.old })
    expect(await advanceCopilotInputHandoff(t.db), 'a stretch whose totals are not worked out yet is handed out again').toEqual(first)
    expect((await aggregated()).tokens).toBe(summed.tokens)

    expect((await runScheduledWorker()).mode).toBe('incremental')
    expect((await aggregated()).tokens, 'the first stretch, not the older day').toBe(6 + 100 + 6 + 1000)
    for (let i = 0; i < 5 && (await step()) !== 'done'; i++) await runScheduledWorker()
    expect(await step()).toBe('done')
    expect(await inputs()).toEqual(fresh)
    expect(await totals(), 'no row, dollar or other token count changed').toEqual(before)
  })

  it('has both rollups work the changed days out again, once', async () => {
    expect(await aggregated()).toEqual({ tokens: 6 + 100 + 6 + 100, usd: 6 })
    expect((await runScheduledWorker()).daysRecomputed, 'a converted day is not redone on every later run').toBe(0)
    const [queued] = await t.client<{ tool: string; first: string; last: string }[]>`
      SELECT tool, first_day::text AS first, last_day::text AS last FROM usage_rollup_rebuild WHERE dedupe_key = ${COPILOT_INPUT_HANDOFF_KEY}`
    expect(queued).toEqual({ tool: 'copilot-cli', first: noonUtc(12).toISOString().slice(0, 10), last: noonUtc(2).toISOString().slice(0, 10) })
  })

  it('run again from the start, changes nothing', async () => {
    await t.client`DELETE FROM kv_store WHERE mount = 'usage-rollup' AND key = ${COPILOT_INPUT_HANDOFF_KEY}`
    await runScheduledWorker()
    await age(16)
    for (let i = 0; i < 6 && (await step()) !== 'done'; i++) await runScheduledWorker()
    expect(await step()).toBe('done')
    expect(await inputs()).toEqual(fresh)
  })

  it('keeps the count as sent, so the old numbers can be put back', async () => {
    await t.client`
      UPDATE attribution_record SET tokens = (metadata->>${REPORTED_INPUT_KEY})::bigint
       WHERE tool = 'copilot-cli' AND token_type = 'input'`
    expect(Object.fromEntries(Object.entries(await inputs()).map(([run, [tokens]]) => [run, tokens]))).toEqual({
      recent: 47010, 'more-cache-than-input': 100, 'already-fresh': 34886, old: 1000, claude: 500, codex: 500,
    })
  })
})
