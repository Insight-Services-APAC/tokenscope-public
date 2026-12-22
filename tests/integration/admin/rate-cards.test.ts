// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import listGet from '../../../server/api/v1/admin/rate-cards/index.get'
import createPost from '../../../server/api/v1/admin/rate-cards/index.post'
import retirePost from '../../../server/api/v1/admin/rate-cards/[id]/retire.post'
import previewPost from '../../../server/api/v1/admin/rate-cards/preview.post'
import linesGet from '../../../server/api/v1/admin/rate-cards/[id]/lines.get'

let t: TestDb
let regionId: string
let otherRegionId: string
let ouId: string
let finopsId: string
let adminId: string

const INST = '77777777-7777-7777-7777-777777777777'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'rc-r', displayName: 'RC R' }).returning()
  regionId = r!.id
  const [r2] = await t.db.insert(schema.region).values({ code: 'rc-o', displayName: 'RC Other' }).returning()
  otherRegionId = r2!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'rc.svc', code: 'rc-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [f] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-rc-fin', email: 'rc-fin@x.test', role: 'platform-admin', regionId, orgUnitId: ouId })
    .returning()
  finopsId = f!.id
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-rc-admin', email: 'rc-admin@x.test', role: 'admin', regionId, orgUnitId: ouId })
    .returning()
  adminId = a!.id
}, 120_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: { method: string; body?: unknown; session: Session; params?: Record<string, string> }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: '/x',
    context: { params: opts.params ?? {} },
    node: {
      req: {
        method: opts.method,
        url: '/x',
        body: opts.body,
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
  return e as unknown as Parameters<typeof createPost>[0]
}

const finops = (): Session => ({ teammateId: finopsId, email: 'rc-fin@x.test', displayName: 'Fin', role: 'platform-admin', regionId, orgPath: 'rc.svc' })
const admin = (): Session => ({ teammateId: adminId, email: 'rc-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'rc.svc' })

const LINES = [
  { unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '3.00', model: null },
  { unit: 'output', unit_qty: 1_000_000, unit_cost_usd: '15.00', model: null },
]

type CreateResult = { id: string; scope_key: string; region_id: string | null; version: number; line_count: number }
type ListResult = {
  rate_cards: {
    id: string
    scope_key: string
    region_id: string | null
    region_code: string | null
    effective_from: string | null
    effective_to: string | null
    basis: string
    version: number
    retired_at: string | null
    line_count: number
    in_use: boolean
  }[]
}

async function cardCount(scopeKey: string): Promise<number> {
  const rows = await t.db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM rate_card WHERE scope_key = ${scopeKey}
  `)
  return Number([...rows][0]!.n)
}
async function lineCount(scopeKey: string): Promise<number> {
  const rows = await t.db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n FROM rate_line rl JOIN rate_card rc ON rc.id = rl.rate_card_id
    WHERE rc.scope_key = ${scopeKey}
  `)
  return Number([...rows][0]!.n)
}

let globalCardV1 = ''
let regionCard = ''

describe('create — transactionality + versioning + overlap tiers', () => {
  it('creates a card with its lines in one shot; first card in a tier is v1; audited with the full payload', async () => {
    const res = (await createPost(ev({
      method: 'POST',
      body: { scope_key: 'acme:tool-a', region_id: null, effective: '[2026-01-01,2026-02-01)', basis: 'list', provenance: { source: 'test' }, lines: LINES },
      session: finops(),
    }))) as CreateResult
    expect(res.version).toBe(1)
    expect(res.line_count).toBe(2)
    globalCardV1 = res.id

    expect(await cardCount('acme:tool-a')).toBe(1)
    expect(await lineCount('acme:tool-a')).toBe(2)

    const audits = await t.client<{ payload: { scope_key: string; lines: unknown[]; version: number } }[]>`
      SELECT payload::jsonb AS payload FROM audit_event
      WHERE event_type = 'rate-card-created' AND subject_id = ${res.id}::uuid
    `
    expect(audits.length).toBe(1)
    expect(audits[0]!.payload.scope_key).toBe('acme:tool-a')
    expect(audits[0]!.payload.version).toBe(1)
    expect(audits[0]!.payload.lines).toHaveLength(2)
  })

  it('version increments WITHIN a tier; a different tier starts back at v1 and may overlap the other tier\'s period', async () => {
    const second = (await createPost(ev({
      method: 'POST',
      body: { scope_key: 'acme:tool-a', region_id: null, effective: '[2026-02-01,2026-03-01)', basis: 'negotiated', provenance: { source: 'test' }, lines: LINES },
      session: finops(),
    }))) as CreateResult
    expect(second.version).toBe(2)

    const regional = (await createPost(ev({
      method: 'POST',
      body: { scope_key: 'acme:tool-a', region_id: regionId, effective: '[2026-01-15,2026-03-01)', basis: 'list', provenance: { source: 'test' }, lines: LINES },
      session: admin(),
    }))) as CreateResult
    expect(regional.version).toBe(1)
    expect(regional.region_id).toBe(regionId)
    regionCard = regional.id
  })

  it('overlap WITHIN a tier → 409 (the 0050 EXCLUDE\'s 23P01, translated), and nothing persists (all-or-nothing)', async () => {
    const cardsBefore = await cardCount('acme:tool-a')
    const linesBefore = await lineCount('acme:tool-a')
    await expect(
      createPost(ev({
        method: 'POST',
        body: { scope_key: 'acme:tool-a', region_id: null, effective: '[2026-01-15,2026-02-15)', basis: 'list', provenance: { source: 'test' }, lines: LINES },
        session: finops(),
      })),
    ).rejects.toMatchObject({
      statusCode: 409,
      data: { status: 409, detail: 'A card already covers this period for this scope.' },
    })
    expect(await cardCount('acme:tool-a')).toBe(cardsBefore)
    expect(await lineCount('acme:tool-a')).toBe(linesBefore)
  })

  it('a blank end is stored and listed as no end, and no second live card may overlap it', async () => {
    const make = (effective: string) => createPost(ev({
      method: 'POST',
      body: { scope_key: 'acme:tool-open', region_id: null, effective, basis: 'list', provenance: { source: 'test' }, lines: LINES },
      session: finops(),
    }))
    const first = (await make('[2026-01-01T00:00:00Z,)')) as CreateResult
    const [row] = await t.client<{ open: boolean }[]>`SELECT upper_inf(effective) AS open FROM rate_card WHERE id = ${first.id}::uuid`
    expect(row!.open).toBe(true)
    for (const clash of ['[2027-01-01T00:00:00Z,)', '[2025-01-01T00:00:00Z,)', '[2027-01-01,2027-02-01)']) {
      await expect(make(clash), clash).rejects.toMatchObject({ statusCode: 409 })
    }
    expect(await cardCount('acme:tool-open')).toBe(1)
    await make('[2025-01-01,2026-01-01)')
    const listed = (await listGet(ev({ session: finops() }))) as unknown as { rate_cards: { id: string; effective_to: string | null }[] }
    expect(listed.rate_cards.find((c) => c.id === first.id)!.effective_to).toBeNull()
  })

  it('duplicate (unit, model) lines → 400, no card persisted (NULL models would slip past the DB UNIQUE)', async () => {
    await expect(
      createPost(ev({
        method: 'POST',
        body: {
          scope_key: 'acme:tool-dup',
          region_id: null,
          effective: '[2026-01-01,2026-02-01)',
          basis: 'list',
          provenance: { source: 'test' },
          lines: [
            { unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '3.00', model: null },
            { unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '4.00', model: null },
          ],
        },
        session: finops(),
      })),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await cardCount('acme:tool-dup')).toBe(0)
  })

  it('a region admin cannot create a GLOBAL card (403) nor another region\'s card (403)', async () => {
    await expect(
      createPost(ev({
        method: 'POST',
        body: { scope_key: 'acme:tool-b', region_id: null, effective: '[2026-01-01,2026-02-01)', basis: 'list', provenance: {}, lines: LINES },
        session: admin(),
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
    await expect(
      createPost(ev({
        method: 'POST',
        body: { scope_key: 'acme:tool-b', region_id: otherRegionId, effective: '[2026-01-01,2026-02-01)', basis: 'list', provenance: {}, lines: LINES },
        session: admin(),
      })),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(await cardCount('acme:tool-b')).toBe(0)
  })

  it('validation: malformed scope_key / inverted effective / empty lines → 400', async () => {
    const base = { region_id: null, basis: 'list', provenance: {}, lines: LINES }
    await expect(
      createPost(ev({ method: 'POST', body: { ...base, scope_key: 'NotAScope', effective: '[2026-01-01,2026-02-01)' }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      createPost(ev({ method: 'POST', body: { ...base, scope_key: 'acme:tool-b', effective: '[2026-02-01,2026-01-01)' }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      createPost(ev({ method: 'POST', body: { ...base, scope_key: 'acme:tool-b', effective: '[2026-01-01,2026-02-01)', lines: [] }, session: finops() })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('an Admin saves a 40-line card, the size of the default Claude Code card; 201 lines is refused with 400', async () => {
    const manyLines = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '1.00', model: `model-${i}` }))
    const body = (scope_key: string, n: number) => ({
      scope_key,
      region_id: regionId,
      effective: '[2026-01-01,2026-02-01)',
      basis: 'list',
      provenance: { source: 'test' },
      lines: manyLines(n),
    })
    const res = (await createPost(ev({ method: 'POST', body: body('acme:tool-wide', 40), session: admin() }))) as CreateResult
    expect(res.line_count).toBe(40)
    expect(await lineCount('acme:tool-wide')).toBe(40)

    await expect(
      createPost(ev({ method: 'POST', body: body('acme:tool-too-wide', 201), session: admin() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await cardCount('acme:tool-too-wide')).toBe(0)
  })

  it('non-existent region UUID → 404 (not a raw FK 500)', async () => {
    await expect(
      createPost(ev({
        method: 'POST',
        body: { scope_key: 'acme:tool-b', region_id: '00000000-0000-0000-0000-000000000001', effective: '[2026-01-01,2026-02-01)', basis: 'list', provenance: {}, lines: LINES },
        session: finops(),
      })),
    ).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('list — in_use EXISTS contract + region scoping', () => {
  beforeAll(async () => {
    await createPost(ev({
      method: 'POST',
      body: { scope_key: 'acme:tool-a', region_id: otherRegionId, effective: '[2026-01-01,2026-02-01)', basis: 'list', provenance: { source: 'test' }, lines: LINES },
      session: finops(),
    }))
    await t.client.unsafe(`
      INSERT INTO instance_attestation
        (instance_id, principal_oid, principal_email, teammate_id, project_code_hash, raw_project_code,
         tool, session_token_hash, ts_start, ts_actual_end, region_id, org_unit_id, cost_owning_unit_id,
         attestation_state)
      VALUES
        ('${INST}','oid-rc-fin','rc-fin@x.test','${finopsId}',NULL,NULL,'claude-code','hRc',
         '2026-01-10T09:00:00Z','2026-01-10T11:00:00Z','${regionId}','${ouId}',NULL,'unassigned');
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, tool, model, token_type, tokens, cost_usd,
         rate_card_id, rate_card_version, fidelity_tier, cost_basis, ts_event)
      VALUES
        ('${INST}','${finopsId}','${regionId}','${ouId}','claude-code','claude-sonnet-4-7','input',
         1000, 0.003, '${globalCardV1}', 1, 'tier-2', 'telemetry-only', '2026-01-10T10:00:00Z');
    `)
  })

  it('in_use is true exactly for the card attribution_record pins; line_count counts its lines', async () => {
    const got = (await listGet(ev({ method: 'GET', session: finops() }))) as ListResult
    const pinned = got.rate_cards.find((c) => c.id === globalCardV1)
    expect(pinned).toBeDefined()
    expect(pinned!.in_use).toBe(true)
    expect(pinned!.line_count).toBe(2)
    for (const c of got.rate_cards.filter((c) => c.id !== globalCardV1)) {
      expect(c.in_use).toBe(false)
    }
  })

  it('global roles see every card; a region admin sees global + own-region only', async () => {
    const all = (await listGet(ev({ method: 'GET', session: finops() }))) as ListResult
    expect(all.rate_cards.some((c) => c.region_id === otherRegionId)).toBe(true)

    const scoped = (await listGet(ev({ method: 'GET', session: admin() }))) as ListResult
    expect(scoped.rate_cards.length).toBeGreaterThan(0)
    expect(scoped.rate_cards.every((c) => c.region_id === null || c.region_id === regionId)).toBe(true)
    expect(scoped.rate_cards.some((c) => c.scope_key === 'anthropic:claude-code')).toBe(true)
  })

  it('orders by scope_key then effective desc, with server-parsed bounds (FE-1)', async () => {
    const got = (await listGet(ev({ method: 'GET', session: finops() }))) as ListResult
    const keys = got.rate_cards.map((c) => c.scope_key)
    expect([...keys].sort()).toEqual(keys)
    const globalToolA = got.rate_cards.filter((c) => c.scope_key === 'acme:tool-a' && c.region_id === null)
    expect(globalToolA.map((c) => c.effective_from)).toEqual([
      '2026-02-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ])
  })
})

describe('retire — one-shot, scoped, audited', () => {
  it('retires an own-region card; a second retire → 409', async () => {
    const res = (await retirePost(ev({ method: 'POST', session: admin(), params: { id: regionCard } }))) as {
      id: string
      retired_at: string
    }
    expect(res.retired_at).toBeTruthy()

    const audits = await t.client<{ payload: { scope_key: string } }[]>`
      SELECT payload::jsonb AS payload FROM audit_event
      WHERE event_type = 'rate-card-retired' AND subject_id = ${regionCard}::uuid
    `
    expect(audits.length).toBe(1)
    expect(audits[0]!.payload.scope_key).toBe('acme:tool-a')

    await expect(
      retirePost(ev({ method: 'POST', session: admin(), params: { id: regionCard } })),
    ).rejects.toMatchObject({ statusCode: 409 })
  })

  it('a region admin cannot retire a GLOBAL card (403) nor another region\'s card (403); platform-admin can retire global', async () => {
    await expect(
      retirePost(ev({ method: 'POST', session: admin(), params: { id: globalCardV1 } })),
    ).rejects.toMatchObject({ statusCode: 403 })

    const otherRows = await t.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM rate_card WHERE scope_key = 'acme:tool-a' AND region_id = ${otherRegionId}::uuid LIMIT 1
    `)
    const otherCard = [...otherRows][0]!.id
    await expect(
      retirePost(ev({ method: 'POST', session: admin(), params: { id: otherCard } })),
    ).rejects.toMatchObject({ statusCode: 403 })

    const res = (await retirePost(ev({ method: 'POST', session: finops(), params: { id: globalCardV1 } }))) as {
      retired_at: string
    }
    expect(res.retired_at).toBeTruthy()
    const got = (await listGet(ev({ method: 'GET', session: finops() }))) as ListResult
    const pinned = got.rate_cards.find((c) => c.id === globalCardV1)
    expect(pinned!.retired_at).toBeTruthy()
    expect(pinned!.in_use).toBe(true)
  })

  it('unknown id → 404; malformed id → 400', async () => {
    await expect(
      retirePost(ev({ method: 'POST', session: finops(), params: { id: '00000000-0000-0000-0000-000000000002' } })),
    ).rejects.toMatchObject({ statusCode: 404 })
    await expect(
      retirePost(ev({ method: 'POST', session: finops(), params: { id: 'not-a-uuid' } })),
    ).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('lines — read one card, scoped like the list', () => {
  const DEFAULT_CARD = '90000000-0000-4000-8000-000000000001'
  type LinesResult = { rate_card_id: string; lines: { unit: string; unit_qty: string; unit_cost_usd: string; model: string | null }[] }
  const read = (session: Session, id: string) =>
    linesGet(ev({ method: 'GET', session, params: { id } })) as Promise<LinesResult>

  it('an Admin reads the default Claude Code card: every line, Opus 5.5 at its list prices per 1M tokens', async () => {
    const got = await read(finops(), DEFAULT_CARD)
    const stored = await t.db.execute<{ n: string }>(sql`
      SELECT COUNT(*)::text AS n FROM rate_line WHERE rate_card_id = ${DEFAULT_CARD}::uuid
    `)
    expect(got.lines).toHaveLength(Number([...stored][0]!.n))
    const opus = got.lines.filter((l) => l.model === 'claude-opus-5-5')
    expect(Object.fromEntries(opus.map((l) => [l.unit, [l.unit_qty, l.unit_cost_usd]]))).toEqual({
      'cache-read': ['1000000', '0.20000000'],
      'cache-write': ['1000000', '5.00000000'],
      input: ['1000000', '4.00000000'],
      output: ['1000000', '20.00000000'],
    })
    expect(got.lines.at(-1)!.model).toBeNull()
  })

  it("a retired card's lines read the same way; a region admin reads global and own-region cards", async () => {
    const retired = await read(finops(), globalCardV1)
    expect(retired.lines.map((l) => l.unit).sort()).toEqual(['input', 'output'])
    expect((await read(admin(), globalCardV1)).lines).toHaveLength(2)
    expect((await read(admin(), regionCard)).lines).toHaveLength(2)
  })

  it("another region's card and an unknown id answer 404; a non-admin is refused with 403", async () => {
    const otherRows = await t.db.execute<{ id: string }>(sql`
      SELECT id::text AS id FROM rate_card WHERE scope_key = 'acme:tool-a' AND region_id = ${otherRegionId}::uuid LIMIT 1
    `)
    const otherCard = [...otherRows][0]!.id
    expect((await read(finops(), otherCard)).lines).toHaveLength(2)
    await expect(read(admin(), otherCard)).rejects.toMatchObject({ statusCode: 404 })
    await expect(read(finops(), '9a1e0000-0000-4000-8000-0000000000ff')).rejects.toMatchObject({ statusCode: 404 })
    const developer: Session = { ...admin(), role: 'developer' }
    await expect(read(developer, DEFAULT_CARD)).rejects.toMatchObject({ statusCode: 403 })
  })
})

type PreviewResult = {
  estimate: boolean
  month: string
  has_usage: boolean
  now_usd: number
  new_usd: number
  change_usd: number
  lines: { label: string; now_usd: number; new_usd: number }[]
  other: unknown
}

describe('preview — last settled month under the card in force and the draft', () => {
  const SCOPE = 'anthropic:claude-code'
  const day = (d: string) => new Date(`${d}T00:00:00Z`)

  function previewEv(body: unknown, session: Session) {
    const e = ev({ method: 'POST', body, session }) as unknown as { context: Record<string, unknown> }
    e.context.serverClock = { now: '2026-12-08T10:00:00.000Z', today: '2026-12-08', settledThrough: '2026-12-07' }
    return e as unknown as Parameters<typeof createPost>[0]
  }
  const draft = (over: Record<string, unknown> = {}) => ({
    scope_key: SCOPE,
    region_id: regionId,
    effective: '[2027-01-01,2027-02-01)',
    basis: 'list',
    provenance: { source: 'test' },
    lines: [{ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '5.00', model: null }],
    ...over,
  })

  beforeAll(async () => {
    const card = (effective: string, cost: string) => createPost(ev({
      method: 'POST',
      body: draft({ effective, lines: [{ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: cost, model: null }] }),
      session: admin(),
    }))
    await card('[2026-10-01,2026-11-16)', '3.00')
    await card('[2026-11-16,2027-01-01)', '4.00')
    const row = (d: string, rid: string, tool: string, tokens: bigint) => ({
      periodStart: day(d), teammateId: finopsId, regionId: rid, orgUnitId: ouId, tool,
      model: 'm1', tokenType: 'input', totalTokens: tokens, totalCostUsd: '0', recordCount: 1,
    })
    await t.db.insert(schema.spendRollupDaily).values([
      row('2026-11-10', regionId, 'claude-code', 1_000_000n),
      row('2026-11-20', regionId, 'claude-code', 1_000_000n),
      row('2026-12-02', regionId, 'claude-code', 9_000_000n),
      row('2026-11-12', regionId, 'tool-other', 9_000_000n),
      row('2026-11-12', otherRegionId, 'claude-code', 2_000_000n),
    ])
  }, 60_000)

  it('costs the settled month per day under the card in force then and under the draft; writes nothing', async () => {
    const cardsBefore = await cardCount(SCOPE)
    const res = (await previewPost(previewEv(draft(), admin()))) as unknown as PreviewResult
    expect(res.estimate).toBe(true)
    expect(res.month).toBe('2026-11')
    expect(res.has_usage).toBe(true)
    expect(res.now_usd).toBeCloseTo(3 + 4, 6)
    expect(res.new_usd).toBeCloseTo(10, 6)
    expect(res.lines[0]!.label).toBe('m1, input tokens')
    expect(await cardCount(SCOPE)).toBe(cardsBefore)
  })

  it('a global draft needs a platform admin, and a region draft needs that region', async () => {
    await expect(previewPost(previewEv(draft({ region_id: null }), admin()))).rejects.toMatchObject({ statusCode: 403 })
    await expect(previewPost(previewEv(draft({ region_id: otherRegionId }), admin()))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('a scope the pricing worker does not resolve prices nothing, so there is nothing to compare', async () => {
    for (const scope_key of ['acme:claude-code', 'github:copilot-cli']) {
      const res = (await previewPost(previewEv(draft({ scope_key }), admin()))) as unknown as PreviewResult & { not_priced: boolean }
      expect(res.not_priced).toBe(true)
      expect(res.has_usage).toBe(false)
    }
  })
})

describe('Business Unit cards: created, listed and previewed before the region card', () => {
  const SCOPE = 'anthropic:claude-code'
  let buId = ''
  let teamId = ''
  let otherBuId = ''
  let retiredBuId = ''

  function previewEv(body: unknown, session: Session) {
    const e = ev({ method: 'POST', body, session }) as unknown as { context: Record<string, unknown> }
    e.context.serverClock = { now: '2026-12-08T10:00:00.000Z', today: '2026-12-08', settledThrough: '2026-12-07' }
    return e as unknown as Parameters<typeof createPost>[0]
  }
  const line = (cost: string) => [{ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: cost, model: null }]
  const body = (over: Record<string, unknown> = {}) => ({
    scope_key: SCOPE,
    effective: '[2026-11-01,2026-12-01)',
    basis: 'negotiated',
    provenance: { source: 'test' },
    lines: line('8.00'),
    ...over,
  })

  beforeAll(async () => {
    const unit = async (values: { regionId: string; path: string; code: string; displayName?: string; isCostOwningUnit?: boolean; retiredAt?: Date }) => {
      const [u] = await t.db.insert(schema.orgUnit).values({ displayName: values.code, unitType: 'bu', ...values }).returning()
      return u!.id
    }
    buId = await unit({ regionId, path: 'rc.bu', code: 'rc-bu', displayName: 'Delivery', isCostOwningUnit: true })
    teamId = await unit({ regionId, path: 'rc.bu.team', code: 'rc-bu-team' })
    otherBuId = await unit({ regionId: otherRegionId, path: 'rco.bu', code: 'rco-bu', isCostOwningUnit: true })
    retiredBuId = await unit({ regionId, path: 'rc.gone', code: 'rc-gone', isCostOwningUnit: true, retiredAt: new Date('2026-01-01T00:00:00Z') })
    const [p] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: 'oid-rc-bu-person', email: 'rc-bu@x.test', regionId, orgUnitId: teamId })
      .returning()
    await t.db.insert(schema.spendRollupDaily).values({
      periodStart: new Date('2026-11-10T00:00:00Z'), teammateId: p!.id, regionId, orgUnitId: teamId, tool: 'claude-code',
      model: 'm1', tokenType: 'input', totalTokens: 2_000_000n, totalCostUsd: '0', recordCount: 1,
    })
  }, 60_000)

  it('previews a Business Unit draft against that unit\'s people only, under the region card in force then', async () => {
    const res = (await previewPost(previewEv(body({ cou_id: buId, lines: line('5.00') }), admin()))) as unknown as PreviewResult
    expect(res.has_usage).toBe(true)
    expect(res.now_usd).toBeCloseTo(2 * 3, 6)
    expect(res.new_usd).toBeCloseTo(2 * 5, 6)
  })

  it('a region admin creates a card for a Business Unit in their region; the region is the unit\'s own', async () => {
    const res = (await createPost(ev({ method: 'POST', body: body({ cou_id: buId }), session: admin() }))) as unknown as CreateResult & { cou_id: string | null }
    expect(res.region_id).toBe(regionId)
    expect(res.cou_id).toBe(buId)
    expect(res.version).toBe(1)
    const audits = await t.client<{ payload: { cou_id: string | null; region_id: string | null } }[]>`
      SELECT payload::jsonb AS payload FROM audit_event
      WHERE event_type = 'rate-card-created' AND subject_id = ${res.id}::uuid
    `
    expect(audits[0]!.payload.cou_id).toBe(buId)
    expect(audits[0]!.payload.region_id).toBe(regionId)

    const list = (await listGet(ev({ method: 'GET', session: admin() }))) as unknown as {
      rate_cards: { id: string; cou_id: string | null; cou_name: string | null; cou_code: string | null }[]
    }
    expect(list.rate_cards.find((c) => c.id === res.id)).toMatchObject({ cou_id: buId, cou_name: 'Delivery', cou_code: 'rc-bu' })
  })

  it('a region draft leaves the Business Unit\'s people on their own card', async () => {
    const res = (await previewPost(previewEv(body({ region_id: regionId, effective: '[2027-01-01,2027-02-01)', lines: line('5.00') }), admin()))) as unknown as PreviewResult
    expect(res.now_usd).toBeCloseTo(3 + 4 + 16, 6)
    expect(res.new_usd).toBeCloseTo(5 + 5 + 16, 6)
  })

  it('overlap inside the Business Unit tier is refused; a unit card for a later period is v2', async () => {
    await expect(createPost(ev({ method: 'POST', body: body({ cou_id: buId, effective: '[2026-11-15,2026-12-15)' }), session: admin() })))
      .rejects.toMatchObject({ statusCode: 409 })
    const next = (await createPost(ev({ method: 'POST', body: body({ cou_id: buId, effective: '[2026-12-01,2027-01-01)' }), session: admin() }))) as unknown as CreateResult
    expect(next.version).toBe(2)
  })

  it('refuses a unit that is not a live Business Unit, another region\'s unit, or a region that is not the unit\'s', async () => {
    await expect(createPost(ev({ method: 'POST', body: body({ cou_id: teamId }), session: admin() }))).rejects.toMatchObject({ statusCode: 404 })
    await expect(createPost(ev({ method: 'POST', body: body({ cou_id: retiredBuId }), session: admin() }))).rejects.toMatchObject({ statusCode: 404 })
    await expect(createPost(ev({ method: 'POST', body: body({ cou_id: otherBuId }), session: admin() }))).rejects.toMatchObject({ statusCode: 404 })
    await expect(previewPost(previewEv(body({ cou_id: otherBuId }), admin()))).rejects.toMatchObject({ statusCode: 404 })
    await expect(createPost(ev({ method: 'POST', body: body({ cou_id: otherBuId, region_id: regionId }), session: finops() })))
      .rejects.toMatchObject({ statusCode: 400 })
    const fromAdmin = (await createPost(ev({ method: 'POST', body: body({ cou_id: otherBuId }), session: finops() }))) as unknown as CreateResult
    expect(fromAdmin.region_id).toBe(otherRegionId)
  })
})
