// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { contextWindowResidency } from '../../../server/usage/context-residency'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let alice = ''
let bob = ''

const WINDOW = { from: '2026-07-01', to: '2026-07-31' }

async function fact(over: {
  teammate: string
  date: string
  provider?: string
  contextWindow?: string | null
  costUsd?: number
  tokens?: { input: number; output: number }
}): Promise<void> {
  const isCost = over.costUsd != null
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, context_window,
       cost_usd, input_tokens, output_tokens)
    VALUES (
      'test-source',
      ${over.provider ?? 'anthropic'},
      ${over.teammate}::uuid,
      ${over.date}::date,
      ${(over.provider ?? 'anthropic') === 'github' ? 'copilot-cli' : 'claude-code'},
      ${isCost && (over.provider ?? 'anthropic') === 'github' ? null : 'claude-opus-5'},
      ${isCost ? 'tokens' : null},
      ${over.contextWindow ?? null},
      ${isCost ? over.costUsd : null},
      ${isCost ? null : (over.tokens?.input ?? 0)},
      ${isCost ? null : (over.tokens?.output ?? 0)})`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'cwr', displayName: 'CWR' }).returning()
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: r!.id, path: 'cwr', code: 'cwr-bu', displayName: 'CWR', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  const mk = async (email: string) => {
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: `oid-${email}`, email, regionId: r!.id, orgUnitId: ou!.id })
      .returning()
    return tm!.id
  }
  alice = await mk('cwr-alice@x.test')
  bob = await mk('cwr-bob@x.test')

  await fact({ teammate: alice, date: '2026-07-10', contextWindow: '0-200k', costUsd: 30 })
  await fact({ teammate: alice, date: '2026-07-11', contextWindow: '0-200k', costUsd: 12.5 })
  await fact({ teammate: alice, date: '2026-07-12', contextWindow: '200k+', costUsd: 7.25 })
  await fact({ teammate: alice, date: '2026-07-05', contextWindow: null, costUsd: 4 })

  await fact({ teammate: alice, date: '2026-07-10', contextWindow: '200k+', tokens: { input: 900, output: 100 } })

  await fact({ teammate: alice, date: '2026-07-10', provider: 'github', costUsd: 99 })

  await fact({ teammate: alice, date: '2026-06-20', contextWindow: '0-200k', costUsd: 1000 })
  await fact({ teammate: bob, date: '2026-07-10', contextWindow: '0-200k', costUsd: 500 })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('contextWindowResidency (T5)', () => {
  it('returns banded segments + a reason-typed remainder that foot to the window total', async () => {
    const out = await contextWindowResidency(t.db as never, alice, WINDOW)

    expect(out.segments).toEqual([
      { band: '0-200k', costUsd: 42.5 },
      { band: '200k+', costUsd: 7.25 },
    ])
    expect(out.remainder).toEqual({
      costUsd: 4,
      reason: 'before-collection',
      label: 'not banded — before collection began',
    })
    expect(out.totalUsd).toBeCloseTo(42.5 + 7.25 + 4, 9)
    expect(out.window).toEqual(WINDOW)
  })

  it('excludes github rows, token rows, other teammates and out-of-window days', async () => {
    const out = await contextWindowResidency(t.db as never, alice, WINDOW)
    expect(out.totalUsd).toBeCloseTo(53.75, 9)
    expect(out.remainder!.costUsd).toBe(4)
  })

  it('a fully-banded window has NO remainder — the healed steady state', async () => {
    const out = await contextWindowResidency(t.db as never, alice, {
      from: '2026-07-10',
      to: '2026-07-12',
    })
    expect(out.remainder).toBeNull()
    expect(out.segments.map((s) => s.band)).toEqual(['0-200k', '200k+'])
    expect(out.totalUsd).toBeCloseTo(49.75, 9)
  })

  it('a window with no rows is an honest empty, not a zero-band invention', async () => {
    const out = await contextWindowResidency(t.db as never, bob, {
      from: '2026-01-01',
      to: '2026-01-31',
    })
    expect(out.segments).toEqual([])
    expect(out.remainder).toBeNull()
    expect(out.totalUsd).toBe(0)
  })
})
