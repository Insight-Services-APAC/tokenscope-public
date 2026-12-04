// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runEnterpriseAnalyticsPoll, sourceForOrg } from '../../../server/workers/analytics-poller'
import { runProviderTransform } from '../../../server/workers/provider-transform'
import { fetchBilledAxis, BILLED_AXES } from '../../../server/reporting/engine/billed-axis'
import type { AnthropicEnterpriseClient } from '../../../server/anthropic/enterprise-client'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let regionId: string
let orgUnitId: string

const EMAIL = 'stu@provider-server-tool-use.test'
const ORG = 'stu-org'
const SOURCE = sourceForOrg(ORG)
const DAY = '2026-07-10'

const actor = () => ({ type: 'user_actor', email: EMAIL, deleted: false })

const usageRow = (opts: {
  model?: string | null
  inTok?: number
  outTok?: number
  requests?: number
  serverToolUse?: unknown
}) => {
  const row: Record<string, unknown> = {
    actor: actor(),
    product: 'claude_code',
    model: opts.model === undefined ? 'claude-opus-5' : opts.model,
    uncached_input_tokens: opts.inTok ?? 0,
    output_tokens: opts.outTok ?? 0,
    cache_read_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    total_tokens: (opts.inTok ?? 0) + (opts.outTok ?? 0),
    requests: opts.requests ?? 0,
  }
  if ('serverToolUse' in opts) row.server_tool_use = opts.serverToolUse
  return row
}

const costRow = (opts: { model?: string | null; cents: string }) => ({
  actor: actor(),
  currency: 'USD',
  amount: opts.cents,
  cost_type: 'tokens',
  product: 'claude_code',
  model: opts.model === undefined ? 'claude-opus-5' : opts.model,
  requests: null,
})

function fakeClient(byDay: Record<string, { usage: unknown[]; cost: unknown[] }>): AnthropicEnterpriseClient {
  const day = (s: string) => s.slice(0, 10)
  return {
    getUserUsageReport: async ({ startingAt }: { startingAt: string }) => ({
      has_more: false,
      next_page: null,
      data: byDay[day(startingAt)]?.usage ?? [],
    }),
    getUserCostReport: async ({ startingAt }: { startingAt: string }) => ({
      has_more: false,
      next_page: null,
      data: byDay[day(startingAt)]?.cost ?? [],
    }),
  } as unknown as AnthropicEnterpriseClient
}

async function poll(byDay: Record<string, { usage: unknown[]; cost: unknown[] }>): Promise<void> {
  const days = Object.keys(byDay).sort()
  await runEnterpriseAnalyticsPoll(t.db, fakeClient(byDay), {
    startingAt: days[0]!,
    endingAt: days[days.length - 1]!,
    externalOrgId: ORG,
  })
}

const transform = () => runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY, source: SOURCE })

async function tokenRows(): Promise<{ model: string | null; requests: string | null; web: string | null }[]> {
  return t.client<{ model: string | null; requests: string | null; web: string | null }[]>`
    SELECT model, requests::text AS requests, web_search_requests::text AS web
      FROM provider_usage_fact
     WHERE cost_type IS NULL
     ORDER BY COALESCE(model, '')`
}

async function reset(): Promise<void> {
  await t.client`DELETE FROM provider_usage_fact`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM pending_placement`
}

beforeAll(async () => {
  t = await startTestDb()
  const [r] = await t.db.insert(schema.region).values({ code: 'stu', displayName: 'STU' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'stu', code: 'stu-bu', displayName: 'STU', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgUnitId = ou!.id
  await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-stu', email: EMAIL, regionId, orgUnitId })
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(reset)

describe('server_tool_use — declared and carried', () => {
  it('carries web_search_requests from the wire onto the token row', async () => {
    await poll({
      [DAY]: {
        usage: [usageRow({ inTok: 100, outTok: 50, requests: 4, serverToolUse: { web_search_requests: 9 } })],
        cost: [costRow({ cents: '1000' })],
      },
    })
    await transform()

    const rows = await tokenRows()
    expect(rows.length).toBe(1)
    expect(rows[0]!.web).toBe('9')
    expect(rows[0]!.requests).toBe('4')
  })

  it('leaves the column NULL when the provider did not carry the field', async () => {
    await poll({ [DAY]: { usage: [usageRow({ inTok: 10 })], cost: [costRow({ cents: '100' })] } })
    await transform()
    expect((await tokenRows())[0]!.web).toBeNull()
  })

  it('records an explicit zero as zero, not as absent', async () => {
    await poll({
      [DAY]: {
        usage: [usageRow({ inTok: 10, serverToolUse: { web_search_requests: 0 } })],
        cost: [costRow({ cents: '100' })],
      },
    })
    await transform()
    expect((await tokenRows())[0]!.web).toBe('0')
  })

  it('treats a value that is not a count as absent, never as zero', async () => {
    await poll({
      [DAY]: {
        usage: [usageRow({ inTok: 10, serverToolUse: { web_search_requests: -3 } })],
        cost: [costRow({ cents: '100' })],
      },
    })
    await transform()
    expect((await tokenRows())[0]!.web).toBeNull()

    await reset()
    await poll({
      [DAY]: {
        usage: [usageRow({ inTok: 10, serverToolUse: { web_search_requests: 2.7 } })],
        cost: [costRow({ cents: '100' })],
      },
    })
    await transform()
    expect((await tokenRows())[0]!.web).toBeNull()
  })

  it('derives both rows when the payload carries an explicit null at either level', async () => {
    await poll({
      [DAY]: {
        usage: [
          usageRow({ model: 'claude-opus-5', inTok: 10, serverToolUse: null }),
          usageRow({ model: 'claude-sonnet-5', inTok: 20, serverToolUse: { web_search_requests: null } }),
        ],
        cost: [costRow({ cents: '100' })],
      },
    })
    await transform()

    const rows = await tokenRows()
    expect(rows.map((r) => r.model)).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    expect(rows.every((r) => r.web === null)).toBe(true)
  })

  it('re-derives from a payload already on disk, with no re-poll', async () => {
    await poll({
      [DAY]: {
        usage: [usageRow({ inTok: 100, serverToolUse: { web_search_requests: 5 } })],
        cost: [costRow({ cents: '1000' })],
      },
    })
    await transform()
    expect((await tokenRows())[0]!.web).toBe('5')

    await t.client`DELETE FROM provider_usage_fact`
    await transform()

    const rows = await tokenRows()
    expect(rows.length).toBe(1)
    expect(rows[0]!.web).toBe('5')
  })

  it('sums, never overwrites, when two payload rows share one grain', async () => {
    await poll({
      [DAY]: {
        usage: [
          usageRow({ inTok: 10, serverToolUse: { web_search_requests: 7 } }),
          usageRow({ inTok: 20, serverToolUse: { web_search_requests: 3 } }),
        ],
        cost: [costRow({ cents: '100' })],
      },
    })
    await transform()

    const rows = await tokenRows()
    expect(rows.length).toBe(1)
    expect(rows[0]!.web).toBe('10')
  })
})

describe('§B behavioural invariance — a billed-lane read is unchanged', () => {
  async function readEveryBilledAxis() {
    const range = { startIso: `${DAY}T00:00:00.000Z`, endIso: '2026-07-11T00:00:00.000Z' }
    const out: Record<string, unknown> = {}
    for (const axis of BILLED_AXES) {
      out[axis] = await fetchBilledAxis(
        t.db as never,
        sql`TRUE`,
        range as never,
        axis,
      )
    }
    return out
  }

  it('returns a byte-identical billed-lane response with and without the field', async () => {
    const cost = [costRow({ model: 'claude-opus-5', cents: '12345' }), costRow({ model: 'claude-sonnet-5', cents: '6789' })]

    await poll({
      [DAY]: {
        usage: [
          usageRow({ model: 'claude-opus-5', inTok: 500, outTok: 250, requests: 8 }),
          usageRow({ model: 'claude-sonnet-5', inTok: 300, outTok: 100, requests: 3 }),
        ],
        cost,
      },
    })
    await transform()
    const before = JSON.stringify(await readEveryBilledAxis())
    expect(before).toContain('123.45')
    expect(before).toContain('67.89')
    expect(before).toContain('claude-opus-5')
    expect(before).toContain('anthropic')
    expect((await tokenRows()).every((r) => r.web === null)).toBe(true)

    await reset()
    await poll({
      [DAY]: {
        usage: [
          usageRow({ model: 'claude-opus-5', inTok: 500, outTok: 250, requests: 8, serverToolUse: { web_search_requests: 41 } }),
          usageRow({ model: 'claude-sonnet-5', inTok: 300, outTok: 100, requests: 3, serverToolUse: { web_search_requests: 17 } }),
        ],
        cost,
      },
    })
    await transform()
    const after = JSON.stringify(await readEveryBilledAxis())

    expect((await tokenRows()).map((r) => r.web).sort()).toEqual(['17', '41'])

    expect(after).toBe(before)
  })
})
