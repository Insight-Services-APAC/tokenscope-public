// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { AnthropicAnalyticsClient } from '../../../server/anthropic/client'
import { runAnalyticsPoll } from '../../../server/workers/analytics-poller'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let stub: Server
let stubUrl = ''
let priyaId = ''
const SPEND_DATE = '2026-06-01'

const record = (
  email: string,
  input: number,
  output: number,
  costCents: number,
  customerType = 'api',
) => ({
  date: SPEND_DATE,
  actor: { type: 'user_actor', email_address: email },
  customer_type: customerType,
  model_breakdown: [
    {
      model: 'claude-sonnet-4-6',
      tokens: { input, output, cache_read: 0, cache_creation: 0 },
      estimated_cost: { currency: 'USD', amount: costCents },
    },
  ],
})

const pagesRequested: string[] = []

beforeAll(async () => {
  t = await startTestDb()

  stub = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname === '/v1/organizations/usage_report/claude_code') {
      const page = url.searchParams.get('page') ?? 'p1'
      pagesRequested.push(page)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (page === 'p1') {
        res.end(JSON.stringify({
          has_more: true,
          next_page: 'p2',
          data: [
            record('priya.iyer@example.com', 1000, 500, 10),
            record('priya.iyer@example.com', 200, 100, 2, 'subscription'),
          ],
        }))
      } else if (page === 'p2') {
        res.end(JSON.stringify({
          has_more: true,
          next_page: 'p3',
          data: [record('priya.iyer@example.com', 3000, 1500, 30)],
        }))
      } else {
        res.end(JSON.stringify({
          has_more: false,
          data: [record('ghost@nowhere.com', 10, 5, 0.01)],
        }))
      }
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) =>
    stub.listen(0, '127.0.0.1', () => {
      const addr = stub.address()
      stubUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
      r()
    }),
  )

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'apac-pg', displayName: 'APAC' })
    .returning()
  const [org] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId: region!.id, path: 'apac.pg', code: 'pg-bu', displayName: 'Pg BU', unitType: 'bu' })
    .returning()
  const [priya] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-priya-pg', email: 'priya.iyer@example.com', regionId: region!.id, orgUnitId: org!.id })
    .returning()
  priyaId = priya!.id
}, 180_000)

afterAll(async () => {
  await new Promise<void>((r) => stub.close(() => r()))
  await stopTestDb(t)
}, 30_000)

describe('runAnalyticsPoll — pagination (ING-2) + same-key aggregation (ING-4)', () => {
  it('consumes every has_more page and SUMS same actor-day records instead of clobbering', async () => {
    const client = new AnthropicAnalyticsClient(stubUrl)
    const result = await runAnalyticsPoll(t.db, client, {
      startingAt: SPEND_DATE,
      endingAt: SPEND_DATE,
    })

    expect(pagesRequested).toEqual(['p1', 'p2', 'p3'])
    expect(result.recordsTotal).toBe(4)
    expect(result.recordsSkippedUnknownUser).toBe(1)
    expect(result.recordsUpserted).toBe(1)

    const rows = await t.client<{ input_tokens: string; output_tokens: string; cost_usd: string }[]>`
      SELECT input_tokens::text AS input_tokens, output_tokens::text AS output_tokens,
             cost_usd::text AS cost_usd
      FROM actual_spend WHERE teammate_id = ${priyaId}::uuid AND date = ${SPEND_DATE}::date`
    expect(rows.length).toBe(1)
    expect(rows[0]!.input_tokens).toBe('4200')
    expect(rows[0]!.output_tokens).toBe('2100')
    expect(Number(rows[0]!.cost_usd)).toBeCloseTo(0.42, 6)
  })

  it('re-poll is idempotent (refreshes the aggregated row, no duplicates)', async () => {
    pagesRequested.length = 0
    const client = new AnthropicAnalyticsClient(stubUrl)
    const result = await runAnalyticsPoll(t.db, client, { startingAt: SPEND_DATE, endingAt: SPEND_DATE })
    expect(result.recordsUpserted).toBe(1)
    const rows = await t.client<{ count: string; cost_usd: string }[]>`
      SELECT COUNT(*)::text AS count, MAX(cost_usd)::text AS cost_usd
      FROM actual_spend WHERE teammate_id = ${priyaId}::uuid`
    expect(rows[0]!.count).toBe('1')
    expect(Number(rows[0]!.cost_usd)).toBeCloseTo(0.42, 6)
  })
})
