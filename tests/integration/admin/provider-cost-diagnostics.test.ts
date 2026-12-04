// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string

const RATE_CARD_ID = '9c0f0000-0000-4000-8000-00000000cafe'

const VIEW_INSTANCE = 'cd110091-0000-0000-0000-000000000001'
const EP_INSTANCE = 'cd110091-0000-0000-0000-000000000002'
const OLD_TS = new Date(Date.now() - 60 * 24 * 3600_000)

interface SpanRow {
  tokenType: string
  costUsd: string
  estimate?: string
}

async function seedSpan(opts: {
  instanceId: string
  spanKey: string
  tsEvent: Date
  model: string
  costBasis: string
  rateCardId: string | null
  rows: SpanRow[]
  lawCostUsd?: number
  tool?: string
}): Promise<void> {
  for (const r of opts.rows) {
    const metadata: Record<string, unknown> = {}
    if (opts.lawCostUsd !== undefined) metadata.law_cost_usd = opts.lawCostUsd
    if (r.estimate !== undefined) metadata.rate_card_cost_usd = r.estimate
    await t.db.insert(schema.attributionRecord).values({
      instanceId: opts.instanceId,
      claudeSessionId: `conv-${opts.spanKey}`,
      teammateId,
      regionId,
      orgUnitId: ouId,
      costOwningUnitId: ouId,
      tool: opts.tool ?? 'claude-code',
      model: opts.model,
      tokenType: r.tokenType,
      tokens: 1000n,
      costUsd: r.costUsd,
      rateCardId: opts.rateCardId,
      rateCardVersion: opts.rateCardId ? 1 : null,
      fidelityTier: 'tier-1',
      costBasis: opts.costBasis,
      tsEvent: opts.tsEvent,
      sourceRunId: opts.spanKey,
      metadata: Object.keys(metadata).length > 0 ? metadata : null,
    })
  }
}

interface DriftRow {
  span_key: string
  model: string
  rate_card_cost_usd: string | null
  law_cost_usd: string | null
  drift_usd: string | null
  booked_cost_usd: string | null
  priced_by: string
}

async function drift(instanceId: string): Promise<DriftRow[]> {
  return t.client<DriftRow[]>`
    SELECT span_key, model, rate_card_cost_usd, law_cost_usd, drift_usd,
           booked_cost_usd, priced_by
      FROM v_cost_drift
     WHERE instance_id = ${instanceId}::uuid
     ORDER BY span_key
  `
}

beforeAll(async () => {
  process.env.NUXT_SESSION_SECRET = 'provider-cost-diagnostics-padded-to-32ch'
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  vi.resetModules()

  const [r] = await t.db.insert(schema.region).values({ code: 'pcd', displayName: 'PCD' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'pcd.svc', code: 'pcd-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  ouId = o!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-pcd-dev', email: 'pcd-dev@x.test', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  teammateId = tm!.id

  for (const instanceId of [VIEW_INSTANCE, EP_INSTANCE]) {
    await t.client.unsafe(`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, region_id, org_unit_id, cost_owning_unit_id)
      VALUES
        ('${instanceId}', 'oid-${instanceId.slice(-4)}', 'pcd-dev@x.test', '${teammateId}', 'h-pcd', 'PCD',
         'claude-code', 'tok-${instanceId.slice(-4)}', NOW() - INTERVAL '30 days',
         '${regionId}', '${ouId}', '${ouId}')
    `)
  }
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

describe('v_cost_drift — both cost vintages in the same window', () => {
  beforeAll(async () => {
    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-estimated',
      tsEvent: OLD_TS,
      model: 'claude-sonnet-4-6',
      costBasis: 'estimated',
      rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.0123,
      rows: [
        { tokenType: 'input', costUsd: '0.005000' },
        { tokenType: 'output', costUsd: '0.010000' },
        { tokenType: 'cache-read', costUsd: '0.002000' },
        { tokenType: 'cache-write', costUsd: '0.003000' },
      ],
    })

    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-provider',
      tsEvent: OLD_TS,
      model: 'claude-fable-5',
      costBasis: 'provider-reported',
      rateCardId: null,
      lawCostUsd: 0.05,
      rows: [
        { tokenType: 'input', costUsd: '0.010000', estimate: '0.020000' },
        { tokenType: 'output', costUsd: '0.025000', estimate: '0.040000' },
        { tokenType: 'cache-read', costUsd: '0.005000', estimate: '0.005000' },
        { tokenType: 'cache-write', costUsd: '0.010000', estimate: '0.015000' },
      ],
    })
  })

  it('an ESTIMATED-vintage span keeps its pre-cutover meaning (our estimate vs the provider)', async () => {
    const rows = await drift(VIEW_INSTANCE)
    const est = rows.find((r) => r.span_key === 'span-estimated')
    expect(est, 'the pre-cutover span must still be compared').toBeTruthy()
    expect(est!.priced_by).toBe('rate-card')
    expect(Number(est!.rate_card_cost_usd)).toBeCloseTo(0.02, 9)
    expect(Number(est!.law_cost_usd)).toBeCloseTo(0.0123, 9)
    expect(Number(est!.drift_usd)).toBeCloseTo(0.0077, 9)
    expect(Number(est!.booked_cost_usd)).toBeCloseTo(0.02, 9)
  })

  it('a PROVIDER-vintage span compares the persisted estimate against the provider — NOT itself', async () => {
    const rows = await drift(VIEW_INSTANCE)
    const prov = rows.find((r) => r.span_key === 'span-provider')
    expect(prov, 'the post-cutover span must still be compared').toBeTruthy()
    expect(prov!.priced_by).toBe('provider')
    expect(Number(prov!.rate_card_cost_usd)).toBeCloseTo(0.08, 9)
    expect(Number(prov!.law_cost_usd)).toBeCloseTo(0.05, 9)
    expect(Number(prov!.drift_usd)).toBeCloseTo(0.03, 9)
    expect(Number(prov!.drift_usd)).not.toBeCloseTo(0, 3)
    expect(Number(prov!.booked_cost_usd)).toBeCloseTo(0.05, 9)
  })

  it('both vintages coexist as separate rows — one span in, one row out, per vintage', async () => {
    const rows = await drift(VIEW_INSTANCE)
    const byKey = new Map(rows.map((r) => [r.span_key, r]))
    expect(byKey.get('span-estimated')?.priced_by).toBe('rate-card')
    expect(byKey.get('span-provider')?.priced_by).toBe('provider')
    expect(rows.filter((r) => r.span_key === 'span-estimated')).toHaveLength(1)
    expect(rows.filter((r) => r.span_key === 'span-provider')).toHaveLength(1)
  })

  it('sign convention is unchanged across the split — positive drift = the card over-prices', async () => {
    const rows = (await drift(VIEW_INSTANCE)).filter((r) =>
      ['span-estimated', 'span-provider'].includes(r.span_key),
    )
    expect(rows).toHaveLength(2)
    for (const r of rows) {
      expect(Number(r.drift_usd), `${r.span_key} drift sign`).toBeGreaterThan(0)
      expect(Number(r.drift_usd)).toBeCloseTo(
        Number(r.rate_card_cost_usd) - Number(r.law_cost_usd),
        9,
      )
    }
  })
})

describe('v_cost_drift — degrades to silence, never to a tautological zero', () => {
  const DEGRADE_INSTANCE = VIEW_INSTANCE

  it('a provider-priced span with NO persisted estimate produces no row at all', async () => {
    await seedSpan({
      instanceId: DEGRADE_INSTANCE,
      spanKey: 'span-no-estimate',
      tsEvent: OLD_TS,
      model: 'claude-opus-5',
      costBasis: 'provider-reported',
      rateCardId: null,
      lawCostUsd: 0.07,
      rows: [
        { tokenType: 'input', costUsd: '0.030000' },
        { tokenType: 'output', costUsd: '0.040000' },
      ],
    })
    const rows = await drift(DEGRADE_INSTANCE)
    expect(rows.map((r) => r.span_key)).not.toContain('span-no-estimate')
  })

  it('a PARTIALLY-annotated span drops out whole — never a SUM over the rows that had the key', async () => {
    await seedSpan({
      instanceId: DEGRADE_INSTANCE,
      spanKey: 'span-partial-estimate',
      tsEvent: OLD_TS,
      model: 'claude-opus-5',
      costBasis: 'provider-reported',
      rateCardId: null,
      lawCostUsd: 0.09,
      rows: [
        { tokenType: 'input', costUsd: '0.040000', estimate: '0.020000' },
        { tokenType: 'output', costUsd: '0.050000' },
      ],
    })
    const rows = await drift(DEGRADE_INSTANCE)
    expect(rows.map((r) => r.span_key)).not.toContain('span-partial-estimate')
  })

  it('a legacy span with no metadata at all still produces no row (pre-0045 behaviour)', async () => {
    await seedSpan({
      instanceId: DEGRADE_INSTANCE,
      spanKey: 'span-legacy',
      tsEvent: OLD_TS,
      model: 'claude-sonnet-4-6',
      costBasis: 'estimated',
      rateCardId: RATE_CARD_ID,
      rows: [{ tokenType: 'input', costUsd: '0.001000' }],
    })
    const rows = await drift(DEGRADE_INSTANCE)
    expect(rows.map((r) => r.span_key)).not.toContain('span-legacy')
  })
})

describe('v_cost_drift — the rung predicate is not fooled by the overloaded cost_basis', () => {
  it('a BACKFILLED provider-priced span (cost_basis="telemetry-only") is still read as provider-priced', async () => {
    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-backfill-provider',
      tsEvent: OLD_TS,
      model: 'claude-fable-5',
      costBasis: 'telemetry-only',
      rateCardId: null,
      lawCostUsd: 0.04,
      rows: [
        { tokenType: 'input', costUsd: '0.015000', estimate: '0.030000' },
        { tokenType: 'output', costUsd: '0.025000', estimate: '0.030000' },
      ],
    })
    const row = (await drift(VIEW_INSTANCE)).find((r) => r.span_key === 'span-backfill-provider')
    expect(row).toBeTruthy()
    expect(row!.priced_by).toBe('provider')
    expect(Number(row!.rate_card_cost_usd)).toBeCloseTo(0.06, 9)
    expect(Number(row!.drift_usd)).toBeCloseTo(0.02, 9)
  })

  it('a span half-written across the cutover reports priced_by = "mixed" and sums both branches', async () => {
    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-mixed',
      tsEvent: OLD_TS,
      model: 'claude-sonnet-4-6',
      costBasis: 'estimated',
      rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.03,
      rows: [{ tokenType: 'input', costUsd: '0.012000' }],
    })
    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-mixed',
      tsEvent: OLD_TS,
      model: 'claude-sonnet-4-6',
      costBasis: 'provider-reported',
      rateCardId: null,
      lawCostUsd: 0.03,
      rows: [{ tokenType: 'output', costUsd: '0.018000', estimate: '0.025000' }],
    })
    const row = (await drift(VIEW_INSTANCE)).find((r) => r.span_key === 'span-mixed')
    expect(row!.priced_by).toBe('mixed')
    expect(Number(row!.rate_card_cost_usd)).toBeCloseTo(0.037, 9)
    expect(Number(row!.booked_cost_usd)).toBeCloseTo(0.03, 9)
  })

  it('Copilot spans are excluded — they never used a rate card and would read as provider-priced', async () => {
    await seedSpan({
      instanceId: VIEW_INSTANCE,
      spanKey: 'span-copilot',
      tsEvent: OLD_TS,
      model: 'gpt-5',
      costBasis: 'telemetry-only',
      rateCardId: null,
      tool: 'github-copilot',
      lawCostUsd: 0.02,
      rows: [{ tokenType: 'output', costUsd: '0.020000', estimate: '0.020000' }],
    })
    const rows = await drift(VIEW_INSTANCE)
    expect(rows.map((r) => r.span_key)).not.toContain('span-copilot')
  })
})

function makeEvent(session: Session) {
  const cookies = new Map<string, string>()
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const ev = {
    cookies,
    method: 'GET',
    path: '/api/v1/admin/diagnostics',
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: '/api/v1/admin/diagnostics',
        get headers() {
          return { ...headers, cookie: '', 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(name: string) { return this._headers[name.toLowerCase()] },
        setHeader(name: string, value: string | string[]) { this._headers[name.toLowerCase()] = value },
        removeHeader(name: string) { this._headers[name.toLowerCase()] = '' },
        appendHeader() {},
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(ev as unknown as Parameters<typeof injectTestSession>[0], session)
  return ev
}

const adminSession = (): Session => ({
  teammateId: '00000000-0000-0000-0000-0000000000a1',
  email: 'pcd-admin@x.test',
  displayName: 'Admin',
  role: 'admin',
  regionId,
  orgPath: 'pcd.svc',
})
const platformSession = (): Session => ({
  teammateId: '9a1e0000-0000-4000-8000-0000000000a2',
  email: 'pcd-platform@x.test',
  displayName: 'Platform',
  role: 'platform-admin',
  regionId,
  orgPath: 'pcd.svc',
})
const devSession = (): Session => ({
  teammateId: '00000000-0000-0000-0000-0000000000d1',
  email: 'pcd-dev@x.test',
  displayName: 'Dev',
  role: 'developer',
  regionId,
  orgPath: 'pcd.svc',
})

interface DiagResp {
  costingRungs: {
    windowDays: number
    spans: number
    provider: number
    rateCard: number
    other: number
    ladderSpans: number
    rateCardPct: number | null
    fallbackModels: { model: string; spans: number }[]
  }
  costDrift: {
    spansCompared: number
    meanAbsDriftPct: number | null
    providerPricedSpans: number
    rateCardPricedSpans: number
    worstSpan: { model: string; pricedBy: string; driftUsd: string } | null
  } | null
  costDriftScopedOut?: { reason: string; detail: string }
  reads: {
    costDrift?: { available: boolean; error?: string; errorCorrelationId?: string }
    costingRungs: { available: boolean; error?: string; errorCorrelationId?: string }
  }
}

describe('GET /api/v1/admin/diagnostics/costing — costing rungs', () => {
  let resp: DiagResp
  let platformResp: DiagResp

  async function loadHandler() {
    vi.resetModules()
    return (await import('../../../server/api/v1/admin/diagnostics/costing.get'))
      .default as (event: unknown) => Promise<DiagResp>
  }

  beforeAll(async () => {
    const recent = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000)

    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-provider', tsEvent: recent(1),
      model: 'claude-sonnet-4-6', costBasis: 'provider-reported', rateCardId: null,
      lawCostUsd: 0.05,
      rows: [
        { tokenType: 'input', costUsd: '0.010000', estimate: '0.150000' },
        { tokenType: 'output', costUsd: '0.025000', estimate: '0.100000' },
        { tokenType: 'cache-read', costUsd: '0.005000', estimate: '0.020000' },
        { tokenType: 'cache-write', costUsd: '0.010000', estimate: '0.030000' },
      ],
    })

    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-rc-a', tsEvent: recent(2),
      model: 'claude-opus-5', costBasis: 'estimated', rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.01,
      rows: [
        { tokenType: 'input', costUsd: '0.004000' },
        { tokenType: 'output', costUsd: '0.008000' },
      ],
    })
    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-rc-b', tsEvent: recent(3),
      model: 'claude-opus-5', costBasis: 'estimated', rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.01,
      rows: [{ tokenType: 'output', costUsd: '0.011000' }],
    })
    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-rc-c', tsEvent: recent(4),
      model: 'claude-fable-5', costBasis: 'estimated', rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.01,
      rows: [{ tokenType: 'output', costUsd: '0.012000' }],
    })

    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-other', tsEvent: recent(5),
      model: 'claude-sonnet-4-6', costBasis: 'telemetry-only', rateCardId: RATE_CARD_ID,
      rows: [{ tokenType: 'input', costUsd: '0.001000' }],
    })

    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-copilot', tsEvent: recent(6),
      model: 'gpt-5', costBasis: 'telemetry-only', rateCardId: null, tool: 'github-copilot',
      rows: [{ tokenType: 'output', costUsd: '0.030000' }],
    })

    await seedSpan({
      instanceId: EP_INSTANCE, spanKey: 'ep-old', tsEvent: recent(24 * 10),
      model: 'claude-sonnet-4-6', costBasis: 'estimated', rateCardId: RATE_CARD_ID,
      lawCostUsd: 0.01,
      rows: [{ tokenType: 'input', costUsd: '0.500000' }],
    })

    const handler = await loadHandler()
    resp = await handler(makeEvent(adminSession()))
    platformResp = await handler(makeEvent(platformSession()))
  }, 60_000)

  it('REJECTS a developer — diagnostics is admin / platform-admin only', async () => {
    const handler = await loadHandler()
    await expect(handler(makeEvent(devSession()))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('returns EXACTLY the two keys the main snapshot used to carry, in their old shapes (platform-admin)', () => {
    expect(Object.keys(platformResp).sort()).toEqual(['costDrift', 'costingRungs', 'reads'])
    expect(Object.keys(platformResp.reads).sort()).toEqual(['costDrift', 'costingRungs'])
    expect(platformResp.reads.costDrift).toEqual({ available: true })
    expect(platformResp.reads.costingRungs).toEqual({ available: true })
    expect(Object.keys(platformResp.costingRungs).sort()).toEqual(
      ['fallbackModels', 'ladderSpans', 'other', 'provider', 'rateCard', 'rateCardPct', 'spans', 'windowDays'],
    )
    expect(Object.keys(platformResp.costDrift!).sort()).toEqual(
      ['meanAbsDriftPct', 'providerPricedSpans', 'rateCardPricedSpans', 'spansCompared', 'worstSpan'],
    )
  })

  it('a REGION admin gets no drift section (v_cost_drift has no region) and is told why; rungs stay region-clamped', () => {
    expect(platformResp.costDrift!.spansCompared).toBeGreaterThan(0)
    expect(Object.keys(resp).sort()).toEqual(['costDrift', 'costDriftScopedOut', 'costingRungs', 'reads'])
    expect(resp.costDrift).toBeNull()
    expect(resp.costDriftScopedOut).toMatchObject({ reason: 'platform-admin-only' })
    expect(Object.keys(resp.reads)).toEqual(['costingRungs'])
    expect(resp.reads.costingRungs).toEqual({ available: true })
    expect(JSON.stringify(resp)).not.toContain(platformResp.costDrift!.worstSpan!.model + '"')
    expect(resp.costingRungs.spans).toBe(5)
  })

  it('counts SPANS, not rows — a four-token-type provider span is one provider span', () => {
    expect(resp.costingRungs.provider).toBe(1)
  })

  it('buckets the window exactly: provider / rate-card / other, with nothing hidden', () => {
    const c = resp.costingRungs
    expect(c.windowDays).toBe(7)
    expect(c.rateCard).toBe(3)
    expect(c.other).toBe(1)
    expect(c.spans).toBe(5)
    expect(c.provider + c.rateCard + c.other).toBe(c.spans)
  })

  it('reports the fallback share OVER THE LADDER-PRICED SPANS, and names the models, worst first', () => {
    const c = resp.costingRungs
    expect(c.ladderSpans).toBe(4)
    expect(c.ladderSpans).toBe(c.provider + c.rateCard)
    expect(c.rateCardPct).toBe(75)
    expect(c.fallbackModels).toEqual([
      { model: 'claude-opus-5', spans: 2 },
      { model: 'claude-fable-5', spans: 1 },
    ])
  })

  it('the drift card keeps working across the old/new split and labels the worst span vintage', () => {
    const d = platformResp.costDrift!
    expect(d.spansCompared).toBe(4)
    expect(d.providerPricedSpans).toBe(1)
    expect(d.rateCardPricedSpans).toBe(3)
    expect(d.worstSpan?.pricedBy).toBe('provider')
    expect(Number(d.worstSpan?.driftUsd)).toBeCloseTo(0.25, 6)
  })

  it('A FAILING DRIFT READ CANNOT BLANK THE RUNGS CARD, AND DECLARES ITSELF UNAVAILABLE', async () => {
    await t.client.unsafe('ALTER VIEW v_cost_drift RENAME TO v_cost_drift_hidden_by_test')
    try {
      const handler = await loadHandler()
      const r = await handler(makeEvent(platformSession()))
      expect(r.costDrift).toEqual({
        spansCompared: 0,
        meanAbsDriftPct: null,
        providerPricedSpans: 0,
        rateCardPricedSpans: 0,
        worstSpan: null,
      })
      expect(r.reads.costDrift!.available).toBe(false)
      expect(r.reads.costDrift!.error).toBe('relation-missing')
      expect(r.reads.costDrift!.errorCorrelationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      )
      expect(JSON.stringify(r.reads.costDrift)).not.toContain('v_cost_drift')
      expect(r.reads.costingRungs).toEqual({ available: true })
      expect(r.costingRungs).toEqual(platformResp.costingRungs)
      expect(r.costingRungs.spans).toBe(5)
    } finally {
      await t.client.unsafe('ALTER VIEW v_cost_drift_hidden_by_test RENAME TO v_cost_drift')
    }
  })

  it('BACKFILL TRAFFIC CANNOT SOFTEN THE ALERT — the fallback share ignores the `other` bucket', async () => {
    const before = resp.costingRungs
    for (let i = 0; i < 20; i++) {
      await seedSpan({
        instanceId: EP_INSTANCE,
        spanKey: `ep-backfill-${i}`,
        tsEvent: new Date(Date.now() - 3600_000),
        model: 'claude-sonnet-4-6',
        costBasis: 'telemetry-only',
        rateCardId: RATE_CARD_ID,
        rows: [{ tokenType: 'input', costUsd: '0.001000' }],
      })
    }
    const handler = await loadHandler()
    const after = (await handler(makeEvent(adminSession()))).costingRungs

    expect(after.other).toBe(before.other + 20)
    expect(after.spans).toBe(before.spans + 20)
    expect(after.rateCard).toBe(before.rateCard)
    expect(after.provider).toBe(before.provider)
    expect(after.ladderSpans).toBe(before.ladderSpans)
    expect(after.rateCardPct).toBe(before.rateCardPct)
    expect(Number(((after.rateCard / after.spans) * 100).toFixed(2))).toBeCloseTo(12, 6)
  })
})

//
//
describe('SSRF: GET /api/v1/admin/diagnostics/otel-logs — the endpoint override is gone', () => {
  const platformAdminSession = (): Session => ({
    teammateId: '00000000-0000-0000-0000-0000000000p1',
    email: 'pcd-pa@x.test',
    displayName: 'PA',
    role: 'platform-admin',
    regionId,
    orgPath: 'pcd.svc',
  })

  it('?endpoint=https://monitor.azure.xyz never reaches the reader', async () => {
    let capturedOptions: { queryEndpoint?: string } | undefined
    vi.resetModules()
    vi.doMock('../../../server/azure/reader', async () => {
      const actual = await vi.importActual<typeof import('../../../server/azure/reader')>(
        '../../../server/azure/reader',
      )
      return {
        ...actual,
        LogAnalyticsReader: class {
          constructor(_workspaceId: string, opts: { queryEndpoint?: string }) {
            capturedOptions = opts
          }
          diagnosticOtelLogs() {
            return Promise.resolve({
              hours: 24,
              limit: 20,
              workspaceId: 'fake-workspace-id',
              duration: 'PT24H',
              queryEndpointNote: 'stub',
              dns: [],
              queries: [],
            })
          }
        },
      }
    })

    process.env.NUXT_TELEMETRY_READER = 'log-analytics'
    process.env.NUXT_LOG_ANALYTICS_WORKSPACE_ID = 'fake-workspace-id'
    const savedEndpoint = process.env.NUXT_AZURE_MONITOR_QUERY_ENDPOINT
    delete process.env.NUXT_AZURE_MONITOR_QUERY_ENDPOINT

    try {
      const handler = (await import('../../../server/api/v1/admin/diagnostics/otel-logs.get'))
        .default as (event: unknown) => Promise<{ workspaceId?: string }>
      const ev = makeEvent(platformAdminSession())
      ;(ev as { path: string }).path =
        '/api/v1/admin/diagnostics/otel-logs?endpoint=https%3A%2F%2Fmonitor.azure.xyz'
      const result = await handler(ev)

      expect(capturedOptions?.queryEndpoint).toBeUndefined()
      expect(result.workspaceId).toBeUndefined()
    } finally {
      delete process.env.NUXT_TELEMETRY_READER
      delete process.env.NUXT_LOG_ANALYTICS_WORKSPACE_ID
      if (savedEndpoint !== undefined) process.env.NUXT_AZURE_MONITOR_QUERY_ENDPOINT = savedEndpoint
      vi.doUnmock('../../../server/azure/reader')
      vi.resetModules()
    }
  })
})
