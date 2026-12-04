// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import handler from '../../../server/api/v1/admin/diagnostics/provider-wire-shape.post'

let t: TestDb
let regionId: string
let ouId: string
let platformId: string
let adminId: string
let devId: string
let stub: Server
let stubUrl: string
const NOW_MS = Date.now()
const DAY_MS = 86_400_000
const RECENT_DAY = new Date(NOW_MS - DAY_MS).toISOString().slice(0, 10)
const OLDER_DAY = new Date(NOW_MS - 2 * DAY_MS).toISOString().slice(0, 10)
const COPILOT_STORED_DAY = new Date(NOW_MS - 3 * DAY_MS).toISOString().slice(0, 10)
let stubRequests: string[] = []

function ev(opts: { body?: unknown; session: Session; origin?: string }) {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: opts.origin ?? 'http://localhost:3450',
  }
  const e = {
    method: 'POST',
    path: '/api/v1/admin/diagnostics/provider-wire-shape',
    context: { params: {} },
    node: {
      req: {
        method: 'POST',
        url: '/api/v1/admin/diagnostics/provider-wire-shape',
        body: opts.body ?? {},
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof handler>[0]
}

const platform = (): Session => ({ teammateId: platformId, email: 'ws-pa@x.test', displayName: 'PA', role: 'platform-admin', regionId, orgPath: 'ws.svc' })
const admin = (): Session => ({ teammateId: adminId, email: 'ws-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'ws.svc' })
const dev = (): Session => ({ teammateId: devId, email: 'ws-dev@x.test', displayName: 'Dev', role: 'developer', regionId, orgPath: 'ws.svc' })

function startStub(): Promise<void> {
  return new Promise((resolve) => {
    stub = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? ''
      stubRequests.push(req.url ?? '')
      if (path === '/v1/organizations/analytics/user_usage_report') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            organization_id: 'org-stub',
            data: [
              {
                actor: { type: 'user_actor', email: 'someone@example.test', user_id: 'u-1', deleted: false },
                product: 'claude_code',
                model: 'claude-opus-4',
                context_window: '0-200k',
                speed: 'standard',
                uncached_input_tokens: 10,
                output_tokens: 5,
              },
              {
                actor: { type: 'user_actor', email: 'other@example.test', user_id: 'u-2', deleted: false },
                product: 'claude_code',
                model: 'claude-sonnet-4',
                context_window: '0-200k',
                speed: 'standard',
                uncached_input_tokens: 3,
                output_tokens: 2,
              },
            ],
            has_more: false,
            next_page: null,
            data_refreshed_at: '2099-01-01T00:00:00Z',
          }),
        )
        return
      }
      if (path === '/v1/organizations/analytics/user_cost_report') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'stub refuses the cost report' } }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{}')
    })
    stub.listen(0, '127.0.0.1', () => {
      const addr = stub.address() as AddressInfo
      stubUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  await startStub()

  const [r] = await t.db.insert(schema.region).values({ code: 'ws-r', displayName: 'WS R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ws.svc', code: 'ws-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  ouId = o!.id
  const mk = async (email: string, role: string, oid: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email, role, regionId, orgUnitId: ouId })
      .returning()
    return row!.id
  }
  platformId = await mk('ws-pa@x.test', 'platform-admin', 'oid-ws-pa')
  adminId = await mk('ws-admin@x.test', 'admin', 'oid-ws-admin')
  devId = await mk('ws-dev@x.test', 'developer', 'oid-ws-dev')
}, 180_000)

afterAll(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()))
  await stopTestDb(t)
})

async function expectStatus(e: Parameters<typeof handler>[0], status: number) {
  await expect(handler(e)).rejects.toMatchObject({ statusCode: status })
}

async function auditCounts(): Promise<{ attempted: number; completed: number }> {
  const rows = await t.db.execute<{ event_type: string; n: string }>(sql`
    SELECT event_type, count(*)::text AS n
      FROM audit_event
     WHERE event_type IN ('provider-wire-shape-probe-attempted', 'provider-wire-shape-probed')
     GROUP BY event_type
  `)
  const by = new Map([...rows].map((r) => [r.event_type, Number(r.n)]))
  return {
    attempted: by.get('provider-wire-shape-probe-attempted') ?? 0,
    completed: by.get('provider-wire-shape-probed') ?? 0,
  }
}

describe('nothing configured', () => {
  it('reports every surface as not-configured — a neutral state, not an error', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'both' } }))
    expect(res.live).toHaveLength(5)
    expect(res.stored).toHaveLength(5)
    for (const s of [...res.live, ...res.stored]) {
      expect(s.status).toBe('not-configured')
      if (s.status === 'not-configured') expect(s.reason.length).toBeGreaterThan(0)
    }
  })

  it('audits the run with statuses and counts only', async () => {
    await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const rows = await t.db.execute<{ payload: Record<string, unknown>; actor_teammate_id: string }>(sql`
      SELECT payload, actor_teammate_id::text AS actor_teammate_id
        FROM audit_event
       WHERE event_type = 'provider-wire-shape-probed'
       ORDER BY ts_recorded DESC
       LIMIT 1
    `)
    const row = [...rows][0]
    expect(row).toBeDefined()
    expect(row!.actor_teammate_id).toBe(platformId)
    expect(row!.payload.mode).toBe('stored')
    expect(row!.payload.outcome).toBe('completed')
    expect(Array.isArray(row!.payload.surfaces)).toBe(true)
  })

  it('records the ATTEMPT before doing the work, not only the outcome after it', async () => {
    const before = await auditCounts()
    await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const after = await auditCounts()
    expect(after.attempted).toBe(before.attempted + 1)
    expect(after.completed).toBe(before.completed + 1)

    const rows = await t.db.execute<{ payload: Record<string, unknown>; actor_teammate_id: string }>(sql`
      SELECT payload, actor_teammate_id::text AS actor_teammate_id
        FROM audit_event
       WHERE event_type = 'provider-wire-shape-probe-attempted'
       ORDER BY ts_recorded DESC
       LIMIT 1
    `)
    const row = [...rows][0]
    expect(row).toBeDefined()
    expect(row!.actor_teammate_id).toBe(platformId)
    expect(row!.payload.phase).toBe('attempt')
    expect(row!.payload.mode).toBe('stored')
    expect(typeof row!.payload.day).toBe('string')
  })
})

describe('GitHub Copilot stored payloads', () => {
  beforeAll(async () => {
    await t.db.insert(schema.providerEnterprise).values({
      provider: 'github',
      externalId: 'ws-ent',
      displayName: 'WS Enterprise',
    })
    await t.db.insert(schema.reconciliationRecord).values({
      provider: 'github',
      enterpriseRef: 'ws-ent',
      periodDate: COPILOT_STORED_DAY,
      category: 'copilot_interactive',
      actualUsd: '1.000000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '1.000000',
      spendClass: 'billed',
      disposition: 'matched',
      raw: {
        login: 'octocat',
        licenseOrg: 'ws-org',
        periodDate: COPILOT_STORED_DAY,
        category: 'copilot_interactive',
        items: [
          { product: 'copilot', sku: 'ai_credits', model: 'gpt-5-mini', unitType: 'ai-credits', grossQuantity: 4, netAmount: 0.04 },
        ],
      },
    })

    await t.db.insert(schema.providerEnterprise).values({
      provider: 'github',
      externalId: 'zz-other-ent',
      displayName: 'Some other enterprise',
    })
    await t.db.insert(schema.reconciliationRecord).values({
      provider: 'github',
      enterpriseRef: 'zz-other-ent',
      periodDate: COPILOT_STORED_DAY,
      category: 'copilot_interactive',
      actualUsd: '2.000000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '2.000000',
      spendClass: 'billed',
      disposition: 'matched',
      raw: { login: 'someone-else', periodDate: COPILOT_STORED_DAY, items: [{ other_tenant_marker: 'x' }] },
    })
    await t.db.insert(schema.reconciliationRecord).values({
      provider: 'github',
      enterpriseRef: 'ws-ent',
      periodDate: COPILOT_STORED_DAY,
      category: 'model_tokens',
      actualUsd: '3.000000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '3.000000',
      spendClass: 'billed',
      disposition: 'matched',
      raw: { periodDate: COPILOT_STORED_DAY, items: [{ other_lane_marker: 'x' }] },
    })

    await t.db.insert(schema.reconciliationRecord).values({
      provider: 'github',
      enterpriseRef: 'ws-ent',
      periodDate: RECENT_DAY,
      category: 'copilot_interactive',
      actualUsd: '0.125000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '0.125000',
      spendClass: 'indicative',
      disposition: 'unmatched',
      raw: {
        login: 'metricsuser',
        periodDate: RECENT_DAY,
        credits: 12.5,
        record: {
          user_login: 'metricsuser',
          user_id: 4242,
          day: RECENT_DAY,
          ai_credits_used: 12.5,
          ai_adoption_phase: 'power_user',
        },
      },
    })
    await t.db.insert(schema.reconciliationRecord).values({
      provider: 'github',
      enterpriseRef: 'zz-other-ent',
      periodDate: RECENT_DAY,
      category: 'copilot_interactive',
      actualUsd: '0.500000',
      otelAttributedUsd: '0.000000',
      deltaUsd: '0.500000',
      spendClass: 'indicative',
      disposition: 'unmatched',
      raw: {
        login: 'someone-else',
        periodDate: RECENT_DAY,
        credits: 50,
        record: { user_login: 'someone-else', other_tenant_metrics_marker: 'x' },
      },
    })
  })

  it('scans only the probed enterprise and only the AI-credit lane', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const gh = res.stored.find((s) => s.id === 'github-ai-credit-usage')!
    if (gh.status !== 'ok') throw new Error('expected ok')
    const paths = gh.summary.paths.map((p) => p.path)
    expect(paths).not.toContain('usageItems[].other_tenant_marker')
    expect(paths).not.toContain('usageItems[].other_lane_marker')
    expect(gh.summary.itemCount).toBe(1)
    expect(gh.scan.filter).toContain('enterprise_ref')
    expect(gh.scan.filter).toContain('copilot_interactive')
  })

  it('summarises Copilot usage items under usageItems[], matching the live baseline vocabulary', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const gh = res.stored.find((s) => s.id === 'github-ai-credit-usage')!
    expect(gh.status).toBe('ok')
    if (gh.status !== 'ok') return
    expect(gh.summary.itemsPath).toBe('usageItems[]')
    expect(gh.summary.itemCount).toBe(1)
    const model = gh.summary.paths.find((p) => p.path === 'usageItems[].model')!
    expect(model.present).toBe(1)
    expect(model.total).toBe(1)
    expect(model.distinctValues).toEqual(['gpt-5-mini'])
    expect(gh.scan.source).toBe('reconciliation_record.raw')
    expect(JSON.stringify(gh)).not.toContain('octocat')
  })

  it('reads the App-mode payload on its own surface, and neither surface claims the other', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const app = res.stored.find((s) => s.id === 'github-user-daily-credits')!
    if (app.status !== 'ok') throw new Error('expected ok')
    expect(app.summary.itemsPath).toBe('ndjson_records[]')
    expect(app.summary.itemCount).toBe(1)
    const credits = app.summary.paths.find((p) => p.path === 'ndjson_records[].ai_credits_used')!
    expect(credits.present).toBe(1)
    const appPaths = app.summary.paths.map((p) => p.path)
    expect(appPaths).not.toContain('ndjson_records[].other_tenant_metrics_marker')
    expect(appPaths).not.toContain('ndjson_records[].sku')
    expect(app.scan.filter).toContain("raw->'record'")
    expect(JSON.stringify(app)).not.toContain('metricsuser')

    const pat = res.stored.find((s) => s.id === 'github-ai-credit-usage')!
    if (pat.status !== 'ok') throw new Error('expected ok')
    expect(pat.summary.itemCount).toBe(1)
    expect(pat.summary.paths.map((p) => p.path)).toContain('usageItems[].sku')
  })

  it('reports the App record field our schema never declared', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const app = res.stored.find((s) => s.id === 'github-user-daily-credits')!
    if (app.status !== 'ok') throw new Error('expected ok')
    expect(app.undeclared.kind).toBe('undeclared-by-schema')
    expect(app.undeclared.paths).toContain('ndjson_records[].ai_adoption_phase')
    expect(app.unobservable.paths).toEqual([])
  })

  it('says whether a zero-row scan means no rows exist or none matched', async () => {
    const matched = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const app = matched.stored.find((s) => s.id === 'github-user-daily-credits')!
    if (app.status !== 'ok') throw new Error('expected ok')
    expect(app.scan.rowsScanned).toBe(1)
    expect(app.scan.unfiltered!.rowsForProvider).toBeGreaterThan(app.scan.unfiltered!.rowsForEnterprise)
    expect(app.scan.unfiltered!.rowsForEnterprise).toBeGreaterThan(app.scan.rowsScanned)

    await t.db.insert(schema.providerEnterprise).values({
      provider: 'github',
      externalId: 'aa-empty-ent',
      displayName: 'Registered, never reconciled',
    })
    try {
      const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
      for (const id of ['github-ai-credit-usage', 'github-user-daily-credits'] as const) {
        const s = res.stored.find((x) => x.id === id)!
        if (s.status !== 'ok') throw new Error(`expected ok for ${id}`)
        expect(s.scan.rowsScanned).toBe(0)
        expect(s.scan.unfiltered!.rowsForEnterprise).toBe(0)
        expect(s.scan.unfiltered!.rowsForProvider).toBeGreaterThan(0)
        expect(s.scan.unfiltered!.note.length).toBeGreaterThan(0)
      }
    } finally {
      await t.db.execute(sql`DELETE FROM provider_enterprise WHERE provider = 'github' AND external_id = 'aa-empty-ent'`)
    }
  })
})

describe('with an Enterprise Analytics org configured', () => {
  beforeAll(async () => {
    process.env.NUXT_ANTHROPIC_API_ENDPOINT = stubUrl
    process.env.NUXT_ANTHROPIC_KEY_WS_TEST = 'sk-ant-stub-key-value-0123456789'
    await t.db.insert(schema.providerOrg).values({
      provider: 'anthropic',
      externalOrgId: 'org-stub',
      displayName: 'Stub org',
      apiKind: 'enterprise-analytics',
      credentialSecretName: 'ws-test',
    })
    await t.db.insert(schema.actualSpend).values({
      teammateId: devId,
      date: RECENT_DAY,
      tool: 'claude-code',
      inputTokens: 10n,
      outputTokens: 5n,
      costUsd: '0.010000',
      source: 'anthropic-analytics-api:org-stub',
      rawPayload: {
        day: RECENT_DAY,
        usage: [
          { actor: { type: 'user_actor', email: 'someone@example.test' }, product: 'claude_code', model: 'claude-opus-4', total_tokens: 15 },
        ],
        cost: [
          {
            actor: { type: 'user_actor', email: 'someone@example.test' },
            amount: '1.25',
            currency: 'USD',
            cost_type: 'tokens',
            token_type: 'output',
            product: 'claude_code',
            model: 'claude-opus-4',
            context_window: '0-200k',
            speed: 'standard',
            rbac_group_id: 'g-1',
          },
        ],
      },
    })
    await t.db.insert(schema.actualSpend).values({
      teammateId: devId,
      date: OLDER_DAY,
      tool: 'claude-code',
      inputTokens: 4n,
      outputTokens: 2n,
      costUsd: '0.004000',
      source: 'anthropic-analytics-api:org-stub',
      rawPayload: {
        day: OLDER_DAY,
        usage: [{ actor: { type: 'user_actor' }, product: 'claude_code', model: 'claude-sonnet-4', total_tokens: 6 }],
        cost: [],
      },
    })
  })

  it('stored scan reports the undeclared cost-row fields — the fields we receive and ignore', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const cost = res.stored.find((s) => s.id === 'anthropic-enterprise-user-cost')!
    expect(cost.status).toBe('ok')
    if (cost.status !== 'ok') return
    expect(cost.undeclared.kind).toBe('undeclared-by-schema')
    expect(cost.undeclared.paths).not.toContain('data[].model')
    expect(cost.undeclared.paths).not.toContain('data[].context_window')
    expect(cost.undeclared.paths).toContain('data[].speed')
    expect(cost.undeclared.paths).toContain('data[].rbac_group_id')
    const model = cost.summary.paths.find((p) => p.path === 'data[].model')!
    expect(model.present).toBe(1)
    expect(model.total).toBe(1)
    expect(model.distinctValues).toEqual(['claude-opus-4'])
  })

  it('stored scan states its bound rather than silently truncating', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored', storedRowLimit: 1 } }))
    const usage = res.stored.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    if (usage.status !== 'ok') throw new Error('expected ok')
    expect(usage.scan.rowLimit).toBe(1)
    expect(usage.scan.rowsScanned).toBe(1)
    expect(usage.scan.capped).toBe(true)
    expect(usage.scan.source).toBe('actual_spend.raw_payload')
  })

  it('a scan that read EXACTLY the cap is exhaustive, and does not claim truncation', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored', storedRowLimit: 2 } }))
    const usage = res.stored.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    if (usage.status !== 'ok') throw new Error('expected ok')
    expect(usage.scan.rowsScanned).toBe(2)
    expect(usage.scan.rowLimit).toBe(2)
    expect(usage.scan.capped).toBe(false)
  })

  it('names the subtrees the stored mode cannot see into, rather than letting silence read as absence', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'stored' } }))
    const usage = res.stored.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    const cost = res.stored.find((s) => s.id === 'anthropic-enterprise-user-cost')!
    if (usage.status !== 'ok' || cost.status !== 'ok') throw new Error('expected ok')
    expect(usage.unobservable.paths).toEqual(['data[].cache_creation'])
    expect(usage.unobservable.note).toContain('DISCARDS unknown fields')
    expect(cost.unobservable.paths).toEqual([])
    expect(cost.unobservable.note).toContain('passthrough')
  })

  it('live probe summarises the usage report and surfaces data_refreshed_at', async () => {
    stubRequests = []
    const res = await handler(ev({ session: platform(), body: { mode: 'live', day: '2026-07-30' } }))
    const usage = res.live.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    expect(usage.status).toBe('ok')
    if (usage.status !== 'ok') return
    expect(usage.summary.itemCount).toBe(2)
    const model = usage.summary.paths.find((p) => p.path === 'data[].model')!
    expect(model.present).toBe(2)
    expect(model.total).toBe(2)
    expect(model.distinctValues).toEqual(['claude-opus-4', 'claude-sonnet-4'])
    expect(usage.freshness?.dataRefreshedAt).toBe('2099-01-01T00:00:00Z')
    expect(usage.freshness?.coversWindow).toBe(true)
    const asked = stubRequests.find((u) => u.includes('user_usage_report'))!
    expect(asked).toContain('group_by[]=product')
    expect(asked).toContain('group_by[]=model')
    expect(asked).toContain('starting_at=2026-07-30T00%3A00%3A00Z')
    expect(usage.request.params.some(([k, v]) => k === 'group_by[]' && v === 'model')).toBe(true)
  })

  it('a failing surface reports the RAW provider error and does not take the others down', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'live', day: '2026-07-30' } }))
    const cost = res.live.find((s) => s.id === 'anthropic-enterprise-user-cost')!
    expect(cost.status).toBe('errored')
    if (cost.status !== 'errored') return
    expect(cost.error.status).toBe(400)
    expect(cost.error.bodyText).toContain('stub refuses the cost report')
    expect(res.live.find((s) => s.id === 'anthropic-enterprise-user-usage')!.status).toBe('ok')
    expect(res.live.find((s) => s.id === 'anthropic-admin-claude-code')!.status).toBe('not-configured')
  })

  it('the stored scan honours its date window — an old payload is not silently pulled in', async () => {
    await t.db.insert(schema.actualSpend).values({
      teammateId: devId,
      date: '2026-01-05',
      tool: 'claude-code',
      inputTokens: 1n,
      outputTokens: 1n,
      costUsd: '0.001000',
      source: 'anthropic-analytics-api:org-stub',
      rawPayload: {
        day: '2026-01-05',
        usage: [{ actor: { type: 'user_actor' }, ancient_marker_field: 'x' }],
        cost: [],
      },
    })
    const inside = await handler(ev({ session: platform(), body: { mode: 'stored', storedWindowDays: 30 } }))
    const usage = inside.stored.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    if (usage.status !== 'ok') throw new Error('expected ok')
    expect(usage.summary.paths.map((p) => p.path)).not.toContain('data[].ancient_marker_field')

    const outside = await handler(ev({ session: platform(), body: { mode: 'stored', storedWindowDays: 365 } }))
    const wide = outside.stored.find((s) => s.id === 'anthropic-enterprise-user-usage')!
    if (wide.status !== 'ok') throw new Error('expected ok')
    expect(wide.summary.paths.map((p) => p.path)).toContain('data[].ancient_marker_field')
  })

  it('no identifying value from any payload reaches the response, live or stored', async () => {
    const res = await handler(ev({ session: platform(), body: { mode: 'both', day: '2026-07-30' } }))
    const json = JSON.stringify(res)
    expect(json).not.toContain('someone@example.test')
    expect(json).not.toContain('other@example.test')
    expect(json).not.toContain('u-1')
    expect(json).not.toContain('g-1')
    expect(json).not.toContain('sk-ant-stub-key-value-0123456789')
  })
})

describe('GitHub credential mode decides which surface is probed', () => {
  async function withGithubCredential(
    cfg: { secretName: string; appId: string | null; env: Record<string, string> },
    fn: () => Promise<void>,
  ): Promise<void> {
    for (const [k, v] of Object.entries(cfg.env)) process.env[k] = v
    await t.db.execute(sql`
      UPDATE provider_enterprise
         SET credential_secret_name = ${cfg.secretName}, github_app_id = ${cfg.appId}
       WHERE provider = 'github' AND external_id = 'ws-ent'
    `)
    try {
      await fn()
    } finally {
      for (const k of Object.keys(cfg.env)) process.env[k] = ''
      await t.db.execute(sql`
        UPDATE provider_enterprise SET credential_secret_name = NULL, github_app_id = NULL
         WHERE provider = 'github' AND external_id = 'ws-ent'
      `)
    }
  }

  const surface = (res: Awaited<ReturnType<typeof handler>>, id: string) => res.live.find((s) => s.id === id)!

  it('PAT mode probes ai_credit/usage and reports the metrics report as simply not in use', async () => {
    await withGithubCredential(
      { secretName: 'ws-ent-pat', appId: null, env: { NUXT_GITHUB_PAT_WS_ENT_PAT: 'ghp_stub_value_0123456789' } },
      async () => {
        const res = await handler(ev({ session: platform(), body: { mode: 'live', day: '2026-07-30' } }))

        const app = surface(res, 'github-user-daily-credits')
        expect(app.status).toBe('not-configured')
        if (app.status !== 'not-configured') return
        expect(app.reason).toContain('PAT mode')
        expect(app.reason).toContain('not the read surface in use')
        expect(app.reason).toContain('Nothing was called and nothing failed')

        const pat = surface(res, 'github-ai-credit-usage')
        expect(pat.status).toBe('not-configured')
        if (pat.status !== 'not-configured') return
        expect(pat.reason).toContain('teammate_identity_map')
      },
    )
  })

  it('App mode probes the metrics report and reports ai_credit/usage as simply not in use', async () => {
    await withGithubCredential(
      {
        secretName: 'ws-ent-app',
        appId: '424242',
        env: { NUXT_GITHUB_APP_KEY_WS_ENT_APP: Buffer.from('not-a-pem').toString('base64') },
      },
      async () => {
        const res = await handler(ev({ session: platform(), body: { mode: 'live', day: '2026-07-30' } }))

        const pat = surface(res, 'github-ai-credit-usage')
        expect(pat.status).toBe('not-configured')
        if (pat.status !== 'not-configured') return
        expect(pat.reason).toContain('App mode')
        expect(pat.reason).toContain('not the read surface in use')
        expect(pat.reason).toContain('Nothing was called and nothing failed')
        expect(pat.reason).not.toContain('not reachable')

        const app = surface(res, 'github-user-daily-credits')
        expect(app.status).toBe('errored')
        expect(res.live).toHaveLength(5)
        expect(surface(res, 'anthropic-enterprise-user-usage').status).toBe('ok')
      },
    )
  })
})

describe('RBAC — platform-admin only, and the gate runs BEFORE any work', () => {
  const spendingBody = { mode: 'both' as const, day: '2026-07-30' }

  async function expectRejectedWithoutWorking(
    e: Parameters<typeof handler>[0],
    status: number,
  ): Promise<void> {
    stubRequests = []
    const before = await auditCounts()
    await expectStatus(e, status)
    expect(stubRequests).toEqual([])
    expect(await auditCounts()).toEqual(before)
  }

  it('rejects a developer', async () => {
    await expectRejectedWithoutWorking(ev({ session: dev(), body: spendingBody }), 403)
  })

  it('rejects a region admin', async () => {
    await expectRejectedWithoutWorking(ev({ session: admin(), body: spendingBody }), 403)
  })


  it('rejects a cross-origin POST even from a platform-admin', async () => {
    await expectRejectedWithoutWorking(
      ev({ session: platform(), body: spendingBody, origin: 'https://evil.test' }),
      403,
    )
  })

  it('rejects an invalid day before spending anything on it', async () => {
    await expectRejectedWithoutWorking(
      ev({ session: platform(), body: { mode: 'both', day: '30-07-2026' } }),
      400,
    )
  })

  it('and the same request from a platform-admin DOES reach the provider', async () => {
    stubRequests = []
    const before = await auditCounts()
    await handler(ev({ session: platform(), body: spendingBody }))
    expect(stubRequests.some((u) => u.includes('user_usage_report'))).toBe(true)
    const after = await auditCounts()
    expect(after.attempted).toBe(before.attempted + 1)
    expect(after.completed).toBe(before.completed + 1)
  })
})
