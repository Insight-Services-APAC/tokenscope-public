// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { AnthropicAnalyticsClient } from '../../../server/anthropic/client'
import { AnthropicHttpError } from '../../../server/anthropic/keyed-fetch'
import { runAnalyticsPoll, runAnalyticsPollReconciledOrgs } from '../../../server/workers/analytics-poller'
import { runReconciliation } from '../../../server/workers/reconciliation'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let stub: Server
let stubUrl = ''
let priyaId: string
let projectId: string

const _now = new Date()
const SPEND_DATE = `${_now.getUTCFullYear()}-${String(_now.getUTCMonth() + 1).padStart(2, '0')}-01`

beforeAll(async () => {
  t = await startTestDb()

  stub = createServer((req, res) => {
    if (req.url?.startsWith('/v1/organizations/usage_report/claude_code')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          has_more: false,
          data: [
            {
              date: SPEND_DATE,
              actor: { type: 'user_actor', email_address: 'priya.iyer@example.com' },
              customer_type: 'api',
              model_breakdown: [
                {
                  model: 'claude-sonnet-4-6',
                  tokens: { input: 12000, output: 8000, cache_read: 0, cache_creation: 0 },
                  estimated_cost: { currency: 'USD', amount: 15.6 },
                },
              ],
            },
            {
              date: SPEND_DATE,
              actor: { type: 'user_actor', email_address: 'ghost@nowhere.com' },
              customer_type: 'api',
              model_breakdown: [
                {
                  model: 'claude-sonnet-4-6',
                  tokens: { input: 100, output: 50, cache_read: 0, cache_creation: 0 },
                  estimated_cost: { currency: 'USD', amount: 0.1 },
                },
              ],
            },
          ],
        }),
      )
      return
    }
    if (req.url?.startsWith('/v1/organizations/analytics/user_usage_report')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          organization_id: 'org-ENT',
          has_more: false,
          next_page: null,
          data: [
            {
              actor: { type: 'user_actor', email: 'priya.iyer@example.com' },
              product: 'claude_code',
              model: 'claude-sonnet-4-6',
              uncached_input_tokens: 5000,
              output_tokens: 3000,
              total_tokens: 8000,
            },
            {
              actor: { type: 'user_actor', email: 'ghost@nowhere.com' },
              product: 'claude_code',
              model: 'claude-sonnet-4-6',
              uncached_input_tokens: 100,
              output_tokens: 50,
              total_tokens: 150,
            },
          ],
        }),
      )
      return
    }
    if (req.url?.startsWith('/v1/organizations/analytics/user_cost_report')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          organization_id: 'org-ENT',
          has_more: false,
          next_page: null,
          data: [
            {
              actor: { type: 'user_actor', email: 'priya.iyer@example.com' },
              currency: 'USD',
              amount: '25',
              cost_type: 'tokens',
              token_type: 'uncached_input',
              product: 'claude_code',
            },
            {
              actor: { type: 'user_actor', email: 'priya.iyer@example.com' },
              currency: 'USD',
              amount: '1000',
              cost_type: 'web_search',
              product: 'claude_code',
            },
          ],
        }),
      )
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
    .values({ code: 'apac-an', displayName: 'APAC' })
    .returning()
  const [org] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId: region!.id,
      path: 'apac.an',
      code: 'an-bu',
      displayName: 'An BU',
      unitType: 'bu',
    })
    .returning()
  const [priya] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'oid-priya-an',
      email: 'priya.iyer@example.com',
      regionId: region!.id,
      orgUnitId: org!.id,
    })
    .returning()
  const [proj] = await t.db
    .insert(schema.project)
    .values({
      code: 'AN-1',
      codeHash: 'h-an-1',
      displayName: 'An',
      type: 'billable',
      regionId: region!.id,
      costOwningUnitId: org!.id,
    })
    .returning()
  priyaId = priya!.id
  projectId = proj!.id
}, 120_000)

afterAll(async () => {
  await new Promise<void>((r) => stub.close(() => r()))
  await stopTestDb(t)
}, 30_000)

describe('runAnalyticsPoll', () => {
  it('upserts the known user, skips unknown email', async () => {
    const client = new AnthropicAnalyticsClient(stubUrl)
    const result = await runAnalyticsPoll(t.db, client, {
      startingAt: SPEND_DATE,
      endingAt: SPEND_DATE,
    })
    expect(result.daysPulled).toBe(1)
    expect(result.recordsTotal).toBe(2)
    expect(result.recordsUpserted).toBe(1)
    expect(result.recordsSkippedUnknownUser).toBe(1)

    const rows = await t.client<{ input_tokens: string; cost_usd: string }[]>`
      SELECT input_tokens::text AS input_tokens, cost_usd::text AS cost_usd
      FROM actual_spend WHERE teammate_id = ${priyaId}::uuid
    `
    expect(rows.length).toBe(1)
    expect(rows[0]!.input_tokens).toBe('12000')
  })

  it('second poll is idempotent (same row, not rewritten)', async () => {
    const client = new AnthropicAnalyticsClient(stubUrl)
    const before = await t.client<{ v: string }[]>`
      SELECT ctid::text || ':' || xmin::text || ':' || pulled_at::text AS v
        FROM actual_spend WHERE teammate_id = ${priyaId}::uuid`
    const result = await runAnalyticsPoll(t.db, client, {
      startingAt: SPEND_DATE,
      endingAt: SPEND_DATE,
    })
    expect(result.recordsUpserted).toBe(1)
    expect(result.recordsChanged).toBe(0)
    const after = await t.client<{ v: string }[]>`
      SELECT ctid::text || ':' || xmin::text || ':' || pulled_at::text AS v
        FROM actual_spend WHERE teammate_id = ${priyaId}::uuid`
    expect(before).toHaveLength(1)
    expect([...after]).toEqual([...before])
    const rows = await t.client<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM actual_spend WHERE teammate_id = ${priyaId}::uuid
    `
    expect(rows[0]!.count).toBe('1')
  })

  it('resolves the teammate CASE-INSENSITIVELY — a mixed-case provider email binds the lowercased row (fix #1)', async () => {
    const [seed] = await t.client<{ region_id: string; org_unit_id: string }[]>`
      SELECT region_id::text AS region_id, org_unit_id::text AS org_unit_id FROM teammate WHERE id = ${priyaId}::uuid`
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({
        entraOid: 'oid-mixed',
        email: 'mixed.case@example.com',
        regionId: seed!.region_id,
        orgUnitId: seed!.org_unit_id,
      })
      .returning()

    const fakeClient = {
      getClaudeCodeUsage: async () => ({
        has_more: false,
        data: [
          {
            date: SPEND_DATE,
            actor: { type: 'user_actor', email_address: 'Mixed.Case@example.com' },
            customer_type: 'api',
            model_breakdown: [
              {
                model: 'claude-sonnet-4-6',
                tokens: { input: 7, output: 3, cache_read: 0, cache_creation: 0 },
                estimated_cost: { currency: 'USD', amount: 1 },
              },
            ],
          },
        ],
      }),
    } as unknown as AnthropicAnalyticsClient

    const result = await runAnalyticsPoll(t.db, fakeClient, {
      startingAt: SPEND_DATE,
      endingAt: SPEND_DATE,
      externalOrgId: 'mixedcase',
    })
    expect(result.recordsUpserted).toBe(1)
    expect(result.recordsSkippedUnknownUser).toBe(0)

    const rows = await t.client<{ input_tokens: string }[]>`
      SELECT input_tokens::text AS input_tokens FROM actual_spend
      WHERE teammate_id = ${tm!.id}::uuid AND source = 'anthropic-analytics-api:mixedcase'`
    expect(rows.length).toBe(1)
    expect(rows[0]!.input_tokens).toBe('7')

    const owed = await t.client<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM pending_placement WHERE lower(identity_email) = 'mixed.case@example.com'`
    expect(owed[0]!.count).toBe('0')
  })
})

describe('runReconciliation', () => {
  it('no longer tells under-attribution: that is the reconciliation-gap worker\'s one kind (issue 693, PO Q1)', async () => {
    await runReconciliation(t.db)
    const rows = await t.client<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM inbox_item
      WHERE recipient_teammate_id = ${priyaId}::uuid AND category = 'untagged-backlog'
    `
    expect(rows[0]!.count).toBe('0')
  })
})

describe('runReconciliation — over-attribution (slice 11)', () => {
  const BOB = 'dddddddd-0000-0000-0000-000000000001'
  const BOB_SESSION = 'dddddddd-0000-0000-0000-0000000000aa'

  it('flags + audits when reconciled-lane attribution exceeds the Anthropic actual', async () => {
    const [tm] = await t.client<{ region_id: string; org_unit_id: string }[]>`
      SELECT region_id::text AS region_id, org_unit_id::text AS org_unit_id FROM teammate WHERE id = ${priyaId}::uuid`
    const [pr] = await t.client<{ code_hash: string; cou: string }[]>`
      SELECT code_hash, cost_owning_unit_id::text AS cou FROM project WHERE id = ${projectId}::uuid`
    await t.client.unsafe(`
      INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id)
        VALUES ('${BOB}', 'oid-bob', 'bob@example.com', '${tm!.region_id}', '${tm!.org_unit_id}');
      INSERT INTO actual_spend (teammate_id, date, tool, source, input_tokens, output_tokens, cost_usd)
        VALUES ('${BOB}', now()::date, 'claude-code', 'anthropic-analytics-api', 1000, 1000, 1.00);
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
        VALUES ('${BOB_SESSION}', 'oid-bob', 'bob@example.com', '${BOB}', '${pr!.code_hash}', 'AN-1',
                'claude-code', 'h-bob', now(), '${tm!.region_id}', '${tm!.org_unit_id}', '${pr!.cou}');
      INSERT INTO attribution_record
        (instance_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id,
         tool, model, token_type, tokens, cost_usd, rate_card_id, rate_card_version,
         fidelity_tier, cost_basis, ts_event)
        VALUES ('${BOB_SESSION}', '${BOB}', '${projectId}', '${tm!.region_id}', '${tm!.org_unit_id}', '${pr!.cou}',
                'claude-code', 'claude-sonnet-4-7', 'input', 1000, 1.50,
                'eeeeeeee-0000-0000-0000-000000000001', 1, 'tier-1', 'estimated', now());
    `)

    const result = await runReconciliation(t.db)
    expect(result.overAttributionsFlagged).toBeGreaterThanOrEqual(1)

    const items = await t.client<{ category: string; severity: string; subject: string }[]>`
      SELECT category, severity, subject FROM inbox_item WHERE recipient_teammate_id = ${BOB}::uuid`
    const over = items.find((i) => i.category === 'over-attribution')
    expect(over).toBeDefined()
    expect(over!.severity).toBe('attention')
    expect(over!.subject).toContain('above what Anthropic reports')

    const audit = await t.client<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM audit_event
      WHERE event_type = 'over-attribution-flagged' AND subject_id = ${BOB}::uuid`
    expect(Number(audit[0]!.count)).toBeGreaterThanOrEqual(1)
  })

  it('is idempotent — no duplicate over-attribution item the same month', async () => {
    await runReconciliation(t.db)
    const rows = await t.client<{ count: string }[]>`
      SELECT COUNT(*)::text AS count FROM inbox_item
      WHERE recipient_teammate_id = ${BOB}::uuid AND category = 'over-attribution'`
    expect(rows[0]!.count).toBe('1')
  })
})

describe('runAnalyticsPollReconciledOrgs — multi-org (slice 6)', () => {
  beforeAll(async () => {
    process.env.NUXT_ANTHROPIC_API_ENDPOINT = stubUrl
    process.env.NUXT_ANTHROPIC_KEY_ANTHROPIC_AAA = 'k-aaa'
    delete process.env.NUXT_ANTHROPIC_KEY_ANTHROPIC_CCC
    await t.client.unsafe(`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, api_kind, credential_secret_name) VALUES
        ('anthropic', 'org-aaa', 'Org AAA', 'reconciled', 'billed',  'claude-code-admin', 'anthropic-aaa'),
        ('anthropic', 'org-ccc', 'Org CCC', 'reconciled', 'tracked', 'claude-code-admin', 'anthropic-ccc'),
        ('anthropic', 'org-ind', 'Org IND', 'indicative', 'tracked', 'claude-code-admin', NULL);
    `)
  })
  afterAll(() => {
    delete process.env.NUXT_ANTHROPIC_API_ENDPOINT
    delete process.env.NUXT_ANTHROPIC_KEY_ANTHROPIC_AAA
  })

  it('polls reconciled orgs with a key, skips reconciled-without-key + indicative, stamps source per org', async () => {
    const res = await runAnalyticsPollReconciledOrgs(t.db, { startingAt: SPEND_DATE, endingAt: SPEND_DATE })
    expect(res.orgsConsidered).toBe(2)
    expect(res.orgsPolled).toBe(1)
    expect(res.orgsSkippedNoCredential).toBe(1)

    const rows = await t.client<{ source: string }[]>`
      SELECT source FROM actual_spend
      WHERE teammate_id = ${priyaId}::uuid AND source = 'anthropic-analytics-api:org-aaa'
    `
    expect(rows.length).toBe(1)
  })

  it('POLLS an enterprise-analytics org into actual_spend (HIGH-A — bill-anchored parity)', async () => {
    await t.client.unsafe(`
      INSERT INTO provider_org (provider, external_org_id, display_name, reconciliation_mode, billing, api_kind, credential_secret_name) VALUES
        ('anthropic', 'org-ent', 'Org ENT', 'reconciled', 'tracked', 'enterprise-analytics', 'anthropic-ent')
    `)
    process.env.NUXT_ANTHROPIC_KEY_ANTHROPIC_ENT = 'k-ent'
    try {
      const res = await runAnalyticsPollReconciledOrgs(t.db, { startingAt: SPEND_DATE, endingAt: SPEND_DATE })
      const ent = res.perOrg.find((p) => p.externalOrgId === 'org-ent')
      expect(ent).toBeDefined()
      expect(ent!.polled).toBe(true)
      expect(ent!.result?.recordsTotal).toBe(4)
      expect(ent!.result?.recordsSkippedUnknownUser).toBe(1)
      expect(ent!.result?.recordsUpserted).toBe(1)

      expect(ent!.result?.rowsByTool).toEqual({ 'claude-code': 1 })
      expect(ent!.result?.unknownProducts).toEqual({})
      expect(ent!.result?.staleRowsDeleted).toBe(0)
      const audit = await t.client<{ count: string }[]>`
        SELECT COUNT(*)::text AS count FROM audit_event
        WHERE event_type = 'actual-spend-surface-adjusted'
          AND payload->>'source' = 'anthropic-analytics-api:org-ent'`
      expect(audit[0]!.count).toBe('0')

      const rows = await t.client<{ input_tokens: string; output_tokens: string; cost_usd: string }[]>`
        SELECT input_tokens::text AS input_tokens, output_tokens::text AS output_tokens, cost_usd::text AS cost_usd
        FROM actual_spend
        WHERE teammate_id = ${priyaId}::uuid AND source = 'anthropic-analytics-api:org-ent'
      `
      expect(rows.length).toBe(1)
      expect(rows[0]!.input_tokens).toBe('5000')
      expect(rows[0]!.output_tokens).toBe('3000')
      expect(Number(rows[0]!.cost_usd)).toBeCloseTo(0.25, 6)
    } finally {
      delete process.env.NUXT_ANTHROPIC_KEY_ANTHROPIC_ENT
      await t.client.unsafe(
        `DELETE FROM actual_spend WHERE source = 'anthropic-analytics-api:org-ent'`,
      )
      await t.client.unsafe(`DELETE FROM provider_org WHERE external_org_id = 'org-ent'`)
    }
  })

  it('is a clean no-op when there are no reconciled orgs', async () => {
    await t.client.unsafe(`DELETE FROM provider_org WHERE external_org_id IN ('org-aaa','org-ccc','org-ind')`)
    const res = await runAnalyticsPollReconciledOrgs(t.db, { startingAt: SPEND_DATE, endingAt: SPEND_DATE })
    expect(res.orgsConsidered).toBe(0)
    expect(res.orgsPolled).toBe(0)
  })
})

void projectId

describe('one day the provider fails on', () => {
  const DAYS = ['2026-02-01', '2026-02-02', '2026-02-03']
  const usageOf = (day: string) => ({
    has_more: false,
    data: [{
      date: day,
      actor: { type: 'user_actor', email_address: 'priya.iyer@example.com' },
      customer_type: 'api',
      model_breakdown: [{ model: 'claude-sonnet-4-6', tokens: { input: 1, output: 1, cache_read: 0, cache_creation: 0 }, estimated_cost: { currency: 'USD', amount: 1 } }],
    }],
  })
  const clientFailing = (bad: (day: string) => boolean, asked: string[] = [], error = new Error('HTTP 500')) =>
    ({
      getClaudeCodeUsage: async ({ startingAt }: { startingAt: string }) => {
        asked.push(startingAt)
        if (bad(startingAt)) throw error
        return usageOf(startingAt)
      },
    }) as unknown as AnthropicAnalyticsClient
  const held = async () =>
    (await t.client<{ d: string }[]>`SELECT date::text AS d FROM actual_spend WHERE teammate_id = ${priyaId}::uuid AND date BETWEEN '2026-02-01' AND '2026-02-28' ORDER BY 1`).map((r) => r.d)

  it('is passed over: the days around it are stored, and the pull still ends as failed naming it', async () => {
    await expect(runAnalyticsPoll(t.db, clientFailing((d) => d === DAYS[1]), { startingAt: DAYS[0]!, endingAt: DAYS[2]! })).rejects.toThrow(
      `1 of 3 days could not be read; the newest is ${DAYS[1]}: HTTP 500`,
    )
    expect(await held()).toEqual([DAYS[0], DAYS[2]])
    await t.client`DELETE FROM actual_spend WHERE date BETWEEN '2026-02-01' AND '2026-02-28'`
  })

  it('a day that breaks half way saves no part of it as the bill of somebody without an account', async () => {
    const email = 'nobody.half@example.com'
    const client = {
      getClaudeCodeUsage: async ({ startingAt }: { startingAt: string }) => {
        const whole = { ...usageOf(startingAt).data[0]!, actor: { type: 'user_actor', email_address: email } }
        return { has_more: false, data: startingAt === DAYS[1] ? [whole, { ...whole, actor: null }] : [whole] }
      },
    } as unknown as AnthropicAnalyticsClient
    await expect(runAnalyticsPoll(t.db, client, { startingAt: DAYS[0]!, endingAt: DAYS[2]! })).rejects.toThrow(/1 of 3 days/)
    const rows = await t.client<{ d: string }[]>`SELECT date::text AS d FROM pending_placement WHERE identity_email = ${email} ORDER BY 1`
    expect(rows.map((r) => r.d)).toEqual([DAYS[0], DAYS[2]])
    await t.client`DELETE FROM pending_placement WHERE identity_email = ${email}`
  })

  it('three in a row stop the pull', async () => {
    const asked: string[] = []
    await expect(runAnalyticsPoll(t.db, clientFailing(() => true, asked), { startingAt: '2026-02-01', endingAt: '2026-02-10' })).rejects.toThrow(/3 of 10 days could not be read, and 7 were not asked for/)
    expect(asked).toEqual(['2026-02-10', '2026-02-09', '2026-02-08'])
  })

  it.each([401, 403, 429])('HTTP %i is about every day, so it ends the pull at once and keeps the days read before it', async (status) => {
    const asked: string[] = []
    const client = clientFailing((d) => d < '2026-02-10', asked, new AnthropicHttpError('Anthropic claude_code usage report', status))
    await expect(runAnalyticsPoll(t.db, client, { startingAt: '2026-02-01', endingAt: '2026-02-10' })).rejects.toThrow(
      `1 of 10 days could not be read, and 8 were not asked for after HTTP ${status}; the newest is 2026-02-09`,
    )
    expect(asked).toEqual(['2026-02-10', '2026-02-09'])
    expect(await held()).toEqual(['2026-02-10'])
    await t.client`DELETE FROM actual_spend WHERE date BETWEEN '2026-02-01' AND '2026-02-28'`
  })

  it('old days that keep failing do not hold back the newest', async () => {
    const old = ['2026-02-01', '2026-02-02', '2026-02-03']
    await expect(runAnalyticsPoll(t.db, clientFailing((d) => old.includes(d)), { startingAt: '2026-02-01', endingAt: '2026-02-05' })).rejects.toThrow(/3 of 5 days could not be read/)
    expect(await held()).toEqual(['2026-02-04', '2026-02-05'])
    await t.client`DELETE FROM actual_spend WHERE date BETWEEN '2026-02-01' AND '2026-02-28'`
  })
})
