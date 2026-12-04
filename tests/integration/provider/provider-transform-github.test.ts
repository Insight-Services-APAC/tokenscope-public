// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { runEnterpriseAnalyticsPoll, sourceForOrg } from '../../../server/workers/analytics-poller'
import { runProviderTransform } from '../../../server/workers/provider-transform'
import { sourceForGithubEnterprise } from '../../../server/workers/provider-transform-github'
import { normaliseMetricsCreditLine } from '../../../server/reconciliation/adapters/github'
import { runReconcileEngine } from '../../../server/reconciliation/engine'
import type { AnthropicEnterpriseClient } from '../../../server/anthropic/enterprise-client'
import * as schema from '../../../drizzle/schema'

let t: TestDb
let regionId: string
let orgA: string
let orgB: string
let teammateId: string
let providerEnterpriseId: string

const ENTERPRISE = 'acme-partner-demo'
const GH_SOURCE = sourceForGithubEnterprise(ENTERPRISE)
const LOGIN = 'octocat'
const DAY = '2026-08-01'

const AN_ORG = 'ptxg-org'
const AN_SOURCE = sourceForOrg(AN_ORG)
const AN_EMAIL = 'billed@provider-transform-github.test'

function metricsRecord(opts: {
  credits: number
  modelFeatures?: Array<{ model: string; feature: string; interactions: number }>
  cliTokens?: { prompt: number; output: number }
  appTokens?: { prompt: number; output: number }
  login?: string
}): Record<string, unknown> {
  const record: Record<string, unknown> = {
    user_login: opts.login ?? LOGIN,
    user_id: 1,
    day: DAY,
    ai_credits_used: opts.credits,
    enterprise_id: 'E_abc',
    code_generation_activity_count: 12,
    totals_by_language_model: [{ model: 'gpt-5', language: 'typescript' }],
  }
  if (opts.modelFeatures) {
    record.totals_by_model_feature = opts.modelFeatures.map((m) => ({
      model: m.model,
      feature: m.feature,
      user_initiated_interaction_count: m.interactions,
    }))
  }
  if (opts.cliTokens) {
    record.totals_by_cli = {
      prompt_count: 3,
      request_count: 9,
      session_count: 2,
      token_usage: {
        prompt_tokens_sum: opts.cliTokens.prompt,
        output_tokens_sum: opts.cliTokens.output,
        avg_tokens_per_request: 100,
      },
    }
  }
  if (opts.appTokens) {
    record.totals_by_copilot_app = {
      prompt_count: 2,
      request_count: 4,
      session_count: 1,
      token_usage: {
        prompt_tokens_sum: opts.appTokens.prompt,
        output_tokens_sum: opts.appTokens.output,
        avg_tokens_per_request: 50,
      },
    }
  }
  return record
}

async function reconcile(
  records: Array<ReturnType<typeof metricsRecord>>,
  opts: { periodDate?: string; teammate?: string } = {},
): Promise<void> {
  const periodDate = opts.periodDate ?? DAY
  const lines = records.map((record) =>
    normaliseMetricsCreditLine({
      enterpriseRef: ENTERPRISE,
      teammateId: opts.teammate ?? teammateId,
      periodDate,
      credits: Number(record.ai_credits_used),
      login: String(record.user_login),
      chargebackExempt: false,
      raw: record,
    }),
  )
  await runReconcileEngine(t.db, lines)
}

async function transformGithub(startingAt = DAY, endingAt = DAY) {
  return runProviderTransform(t.db, { startingAt, endingAt, source: GH_SOURCE })
}

interface FactRow {
  source: string
  provider: string
  teammate_id: string | null
  actor_ref: string | null
  date: string
  tool: string
  model: string | null
  cost_type: string | null
  cost_usd: string | null
  input_tokens: string | null
  output_tokens: string | null
  requests: string | null
  region_id: string | null
  org_unit_id: string | null
  cost_owning_unit_id: string | null
  provider_enterprise_id: string | null
}

async function facts(provider?: string): Promise<FactRow[]> {
  const rows = await t.client<FactRow[]>`
    SELECT source, provider, teammate_id::text AS teammate_id, actor_ref, date::text AS date,
           tool, model, cost_type, cost_usd::text AS cost_usd,
           input_tokens::text AS input_tokens, output_tokens::text AS output_tokens,
           requests::text AS requests, region_id::text AS region_id,
           org_unit_id::text AS org_unit_id, cost_owning_unit_id::text AS cost_owning_unit_id,
           provider_enterprise_id::text AS provider_enterprise_id
      FROM provider_usage_fact
     ORDER BY provider, date, tool, COALESCE(model,''), COALESCE(cost_type,'')`
  return provider ? rows.filter((r) => r.provider === provider) : rows
}

async function reset(): Promise<void> {
  await t.client`DELETE FROM provider_usage_fact`
  await t.client`DELETE FROM reconciliation_record`
  await t.client`DELETE FROM copilot_pool_bill`
  await t.client`DELETE FROM actual_spend`
  await t.client`DELETE FROM pending_placement`
  await t.client`UPDATE teammate SET org_unit_id = ${orgA}::uuid WHERE id = ${teammateId}::uuid`
}

beforeAll(async () => {
  t = await startTestDb()
  const [region] = await t.db.insert(schema.region).values({ code: 'ptxg', displayName: 'PTX GitHub' }).returning()
  regionId = region!.id
  const [a] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ptxg.a', code: 'ptxg-a', displayName: 'PTXG A', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgA = a!.id
  const [b] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ptxg.b', code: 'ptxg-b', displayName: 'PTXG B', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  orgB = b!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ptxg', email: AN_EMAIL, regionId, orgUnitId: orgA })
    .returning()
  teammateId = tm!.id
  const [ent] = await t.db
    .insert(schema.providerEnterprise)
    .values({ provider: 'github', externalId: ENTERPRISE, displayName: 'Acme Partner Demo' })
    .returning()
  providerEnterpriseId = ent!.id
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(reset)

describe('the arm exists: an enterprise with both providers yields rows for both', () => {
  it("writes provider='github' rows beside provider='anthropic' rows, each under its own source", async () => {
    await reconcile([metricsRecord({ credits: 500, modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 4 }] })])
    await runEnterpriseAnalyticsPoll(t.db, anthropicClient(), {
      startingAt: DAY,
      endingAt: DAY,
      externalOrgId: AN_ORG,
    })

    const res = await runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY })
    expect(res.sourcesProcessed).toBe(2)

    const rows = await facts()
    const providers = [...new Set(rows.map((r) => r.provider))].sort()
    expect(providers).toEqual(['anthropic', 'github'])

    expect(rows.filter((r) => r.provider === 'github').every((r) => r.source === GH_SOURCE)).toBe(true)
    expect(rows.filter((r) => r.provider === 'anthropic').every((r) => r.source === AN_SOURCE)).toBe(true)
    expect(rows.filter((r) => r.provider === 'github').every((r) => r.provider_enterprise_id === providerEnterpriseId)).toBe(true)
  })
})

describe('G1 — conservation with the ledger it derives from', () => {
  it('Σ cost_usd (github) = the live reconciliation_record actual_usd, per (teammate, date, tool, source)', async () => {
    await reconcile([
      metricsRecord({
        credits: 562.57, // $5.6257 at the flat $0.01/credit rate
        modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 9 }],
        cliTokens: { prompt: 900, output: 100 },
      }),
    ])
    await transformGithub()

    const [row] = await t.client<{ fact_total: string; ledger_total: string }[]>`
      SELECT
        (SELECT COALESCE(SUM(f.cost_usd), 0)::text
           FROM provider_usage_fact f
          WHERE f.provider = 'github' AND f.source = ${GH_SOURCE}
            AND f.teammate_id = r.teammate_id AND f.date = r.period_date
            AND f.tool = 'copilot-cli') AS fact_total,
        r.actual_usd::text AS ledger_total
      FROM reconciliation_record r
      WHERE r.provider = 'github' AND r.period_date = ${DAY}::date`
    expect(row).toBeTruthy()
    expect(Number(row!.ledger_total)).toBeCloseTo(5.6257, 6)
    expect(Number(row!.fact_total)).toBeCloseTo(Number(row!.ledger_total), 6)

    const priced = (await facts('github')).filter((f) => f.cost_usd !== null)
    expect(priced).toHaveLength(1)
    expect(priced[0]!.cost_type).toBe('ai-credits')
    expect(priced[0]!.model).toBeNull()
  })

  it('books NOTHING for a key whose only ledger row is terminal', async () => {
    await reconcile([metricsRecord({ credits: 1000, modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 4 }] })])
    await t.client`UPDATE reconciliation_record SET status = 'rejected' WHERE provider = 'github'`
    await transformGithub()

    expect(await facts('github')).toHaveLength(0)
  })

  it("'applied' beats a lingering 'proposed' — two NON-terminal rows still yield one figure", async () => {
    await reconcile([metricsRecord({ credits: 1000 })])
    await t.client`UPDATE reconciliation_record SET status = 'applied' WHERE provider = 'github'`
    await reconcile([metricsRecord({ credits: 500 })])
    const live = await t.client<{ status: string }[]>`
      SELECT status FROM reconciliation_record WHERE provider = 'github' ORDER BY status`
    expect(live.map((r) => r.status)).toEqual(['applied', 'proposed'])

    await transformGithub()
    const priced = (await facts('github')).filter((f) => f.cost_usd !== null)
    expect(priced).toHaveLength(1)
    expect(Number(priced[0]!.cost_usd)).toBeCloseTo(10, 6)
  })
})

describe('G2 — the money is at DAY grain and a ratio cannot be written', () => {
  it('the model dimension carries ACTIVITY and never cost', async () => {
    await reconcile([
      metricsRecord({
        credits: 1000,
        modelFeatures: [
          { model: 'gpt-5', feature: 'chat', interactions: 7 },
          { model: 'gpt-5', feature: 'agent', interactions: 3 }, // same model, SECOND feature
          { model: 'claude-sonnet-4-6', feature: 'chat', interactions: 5 },
        ],
      }),
    ])
    await transformGithub()

    const modelRows = (await facts('github')).filter((f) => f.model !== null)
    expect(modelRows).toHaveLength(2)
    const byModel = Object.fromEntries(modelRows.map((r) => [r.model!, r]))
    expect(byModel['gpt-5']!.requests).toBe('10')
    expect(byModel['claude-sonnet-4-6']!.requests).toBe('5')
    for (const r of modelRows) {
      expect(r.cost_usd).toBeNull()
      expect(r.cost_type).toBeNull()
      expect(r.input_tokens).toBeNull()
    }
  })

  it('the schema REFUSES a github row carrying both a model and a cost', async () => {
    const write = (provider: string, model: string | null) =>
      t.client`
        INSERT INTO provider_usage_fact (source, provider, teammate_id, date, tool, model, cost_type, cost_usd)
        VALUES (${GH_SOURCE}, ${provider}, ${teammateId}::uuid, ${DAY}::date, 'copilot-cli', ${model}, 'ai-credits', 1.000000)`

    await expect(write('github', 'gpt-5')).rejects.toThrow(/github_money_grain_chk/)
    await expect(write('anthropic', 'claude-opus-5')).resolves.toBeDefined()
    await expect(write('github', null)).resolves.toBeDefined()
  })

  it('CLI tokens land at DAY grain with model NULL, and are absent when the wire is silent', async () => {
    await reconcile([metricsRecord({ credits: 100, cliTokens: { prompt: 900, output: 100 } })])
    await transformGithub()
    const withCli = (await facts('github')).filter((f) => f.input_tokens !== null)
    expect(withCli).toHaveLength(1)
    expect(withCli[0]!.model).toBeNull()
    expect(withCli[0]!.cost_type).toBeNull()
    expect(withCli[0]!.input_tokens).toBe('900')
    expect(withCli[0]!.output_tokens).toBe('100')
    expect(withCli[0]!.cost_usd).toBeNull()

    await reset()
    await reconcile([metricsRecord({ credits: 100 })])
    await transformGithub()
    expect((await facts('github')).filter((f) => f.input_tokens !== null)).toHaveLength(0)
  })

  it('Copilot App tokens land on their OWN tool, never merged into the CLI row', async () => {
    await reconcile([
      metricsRecord({
        credits: 100,
        cliTokens: { prompt: 900, output: 100 },
        appTokens: { prompt: 40, output: 60 },
      }),
    ])
    await transformGithub()

    const tokenRows = (await facts('github')).filter((f) => f.input_tokens !== null)
    expect(tokenRows).toHaveLength(2)

    const byTool = new Map(tokenRows.map((r) => [r.tool, r]))
    expect([...byTool.keys()].sort()).toEqual(['copilot-app', 'copilot-cli'])

    const app = byTool.get('copilot-app')!
    expect(app.input_tokens).toBe('40')
    expect(app.output_tokens).toBe('60')
    expect(app.model).toBeNull()
    expect(app.cost_type).toBeNull()
    expect(app.cost_usd).toBeNull()

    expect(byTool.get('copilot-cli')!.input_tokens).toBe('900')
  })

  it('a record with no Copilot App subtree writes no copilot-app row', async () => {
    await reconcile([metricsRecord({ credits: 100, cliTokens: { prompt: 900, output: 100 } })])
    await transformGithub()
    expect((await facts('github')).filter((f) => f.tool === 'copilot-app')).toHaveLength(0)
  })

  it('every measure is single-homed, so one GROUP BY cannot double count', async () => {
    await reconcile([
      metricsRecord({
        credits: 1000,
        modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 10 }],
        cliTokens: { prompt: 900, output: 100 },
      }),
    ])
    await transformGithub()

    const [totals] = await t.client<{ cost: string; tokens: string; reqs: string; rows: string }[]>`
      SELECT SUM(cost_usd)::text AS cost,
             SUM(COALESCE(input_tokens,0) + COALESCE(output_tokens,0))::text AS tokens,
             SUM(requests)::text AS reqs,
             COUNT(*)::text AS rows
        FROM provider_usage_fact WHERE provider = 'github'`
    expect(totals!.rows).toBe('3')
    expect(Number(totals!.cost)).toBeCloseTo(10, 6)
    expect(Number(totals!.tokens)).toBe(1000)
    expect(Number(totals!.reqs)).toBe(10)
  })
})

describe('G3 — the pooled bill is independent, and disagreeing with it breaks nothing', () => {
  it('a copilot_pool_bill that contradicts the summed consumption changes no fact row', async () => {
    await reconcile([metricsRecord({ credits: 1000, modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 4 }] })])
    await transformGithub()
    const before = await facts('github')

    await t.client`
      INSERT INTO copilot_pool_bill (month, provider_enterprise_id, license_net_usd,
                                     included_allowance_usd, usage_gross_usd, overage_net_usd)
      VALUES ('2026-08-01'::date, ${providerEnterpriseId}::uuid, 190.000000, 6.500000, 10.000000, 3.500000)`

    await transformGithub()
    const after = await facts('github')
    expect(after).toEqual(before)

    const [row] = await t.client<{ fact_total: string; ledger_total: string }[]>`
      SELECT (SELECT COALESCE(SUM(f.cost_usd), 0)::text
                FROM provider_usage_fact f
               WHERE f.provider = 'github' AND f.teammate_id = r.teammate_id
                 AND f.date = r.period_date) AS fact_total,
             r.actual_usd::text AS ledger_total
        FROM reconciliation_record r WHERE r.provider = 'github'`
    expect(Number(row!.fact_total)).toBeCloseTo(10, 6)
    expect(Number(row!.ledger_total)).toBeCloseTo(10, 6)
    expect(Number(row!.fact_total)).not.toBeCloseTo(3.5, 2)
  })
})

describe('G4 — the Anthropic arm is untouched by the new neighbour', () => {
  it("Σ provider_usage_fact.cost_usd = actual_spend.cost_usd still holds with github rows in the table", async () => {
    await reconcile([metricsRecord({ credits: 1000 })])
    await runEnterpriseAnalyticsPoll(t.db, anthropicClient(), {
      startingAt: DAY,
      endingAt: DAY,
      externalOrgId: AN_ORG,
    })
    await runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY })

    const [row] = await t.client<{ fact_total: string; spend_total: string }[]>`
      SELECT (SELECT COALESCE(SUM(f.cost_usd), 0)::text
                FROM provider_usage_fact f
               WHERE f.teammate_id = a.teammate_id AND f.date = a.date
                 AND f.tool = a.tool AND f.source = a.source
                 AND f.cost_type NOT IN ('web_search', 'code_execution')) AS fact_total,
             a.cost_usd::text AS spend_total
        FROM actual_spend a
       WHERE a.source = ${AN_SOURCE} AND a.date = ${DAY}::date AND a.tool = 'claude-code'`
    expect(Number(row!.spend_total)).toBeCloseTo(13, 6)
    expect(Number(row!.fact_total)).toBeCloseTo(Number(row!.spend_total), 6)
  })
})

describe('identity, homing and the write pattern', () => {
  it('carries the provider login as actor_ref, and homes on the ledger teammate', async () => {
    await reconcile([metricsRecord({ credits: 100 })])
    await transformGithub()
    for (const f of await facts('github')) {
      expect(f.teammate_id).toBe(teammateId)
      expect(f.actor_ref).toBe(LOGIN)
      expect(f.org_unit_id).toBe(orgA)
      expect(f.cost_owning_unit_id).toBe(orgA)
      expect(f.region_id).toBe(regionId)
    }
  })

  it('a re-transform after a reorg does NOT re-home the github rows', async () => {
    await reconcile([metricsRecord({ credits: 100 })])
    await transformGithub()
    expect((await facts('github')).every((f) => f.org_unit_id === orgA)).toBe(true)

    await t.client`UPDATE teammate SET org_unit_id = ${orgB}::uuid WHERE id = ${teammateId}::uuid`
    await reconcile([metricsRecord({ credits: 250 })])
    await transformGithub()

    const after = await facts('github')
    const priced = after.find((f) => f.cost_usd !== null)!
    expect(Number(priced.cost_usd)).toBeCloseTo(2.5, 6)
    expect(after.every((f) => f.org_unit_id === orgA)).toBe(true)
  })

  it('is idempotent, and prunes a model the provider stopped reporting', async () => {
    await reconcile([
      metricsRecord({
        credits: 100,
        modelFeatures: [
          { model: 'gpt-5', feature: 'chat', interactions: 4 },
          { model: 'claude-sonnet-4-6', feature: 'chat', interactions: 2 },
        ],
      }),
    ])
    const first = await transformGithub()
    const afterFirst = await facts('github')
    expect(afterFirst).toHaveLength(3)

    const second = await transformGithub()
    expect(await facts('github')).toEqual(afterFirst)
    expect(second.factRowsUpserted).toBe(first.factRowsUpserted)
    expect(second.factRowsPruned).toBe(0)

    await reconcile([metricsRecord({ credits: 100, modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 4 }] })])
    const third = await transformGithub()
    const rows = await facts('github')
    expect(rows).toHaveLength(2)
    expect(rows.filter((f) => f.model !== null).map((f) => f.model)).toEqual(['gpt-5'])
    expect(third.factRowsPruned).toBe(1)
  })

  it('handles the MERGED envelope the engine writes when one teammate has two logins', async () => {
    await reconcile([
      metricsRecord({ credits: 100, login: 'login-one', modelFeatures: [{ model: 'gpt-5', feature: 'chat', interactions: 4 }] }),
      metricsRecord({ credits: 200, login: 'login-two', modelFeatures: [{ model: 'claude-sonnet-4-6', feature: 'chat', interactions: 6 }] }),
    ])
    await transformGithub()

    const rows = await facts('github')
    expect(rows.filter((f) => f.model !== null).map((f) => f.model).sort()).toEqual(['claude-sonnet-4-6', 'gpt-5'])
    const priced = rows.filter((f) => f.cost_usd !== null)
    expect(priced).toHaveLength(1)
    expect(Number(priced[0]!.cost_usd)).toBeCloseTo(3, 6)
    expect(priced[0]!.actor_ref).toBeNull()
  })
})

describe('scoping', () => {
  it('refuses a source no arm claims rather than deriving nothing and pruning its window', async () => {
    await expect(
      runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY, source: 'copilot-seat:acme' }),
    ).rejects.toThrow(/no arm claims source/)
    await expect(
      runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY, source: 'copilot-consumption:' }),
    ).rejects.toThrow(/no arm claims source/)
  })

  it('a github-scoped run never touches the anthropic rows, and vice versa', async () => {
    await reconcile([metricsRecord({ credits: 100 })])
    await runEnterpriseAnalyticsPoll(t.db, anthropicClient(), {
      startingAt: DAY,
      endingAt: DAY,
      externalOrgId: AN_ORG,
    })
    await runProviderTransform(t.db, { startingAt: DAY, endingAt: DAY })
    const anthropicBefore = await facts('anthropic')
    expect(anthropicBefore.length).toBeGreaterThan(0)

    await transformGithub()
    expect(await facts('anthropic')).toEqual(anthropicBefore)
  })
})

function anthropicClient(): AnthropicEnterpriseClient {
  const actor = { type: 'user_actor', email: AN_EMAIL, deleted: false }
  return {
    getUserUsageReport: async () => ({
      has_more: false,
      next_page: null,
      data: [
        {
          actor,
          product: 'claude_code',
          model: 'claude-opus-5',
          uncached_input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
          total_tokens: 1500,
          requests: 3,
        },
      ],
    }),
    getUserCostReport: async () => ({
      has_more: false,
      next_page: null,
      data: [
        { actor, currency: 'USD', amount: '1300', cost_type: 'tokens', product: 'claude_code', model: 'claude-opus-5', requests: null },
      ],
    }),
  } as unknown as AnthropicEnterpriseClient
}
