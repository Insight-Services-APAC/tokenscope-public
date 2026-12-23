// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { injectTestSession } from '../../helpers/auth'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import type { RateCardLinesResponse } from '../../../shared/admin/rate-card-line-table'
import { runRateRefresh } from '../../../server/workers/rate-refresh'
import heldPost from '../../../server/api/v1/admin/rate-cards/held/[id].post'
import listGet from '../../../server/api/v1/admin/rate-cards/index.get'
import linesGet from '../../../server/api/v1/admin/rate-cards/[id]/lines.get'
import createPost from '../../../server/api/v1/admin/rate-cards/index.post'
import retirePost from '../../../server/api/v1/admin/rate-cards/[id]/retire.post'
import { claude, openai, priceFile } from '../../fixtures/rate-refresh/price-file'

const CLAUDE = 'anthropic:claude-code'
const CODEX = 'openai:codex'
const COPILOT = 'github:copilot-cli'
const SHIPPED = '90000000-0000-4000-8000-000000000001'

let t: TestDb
let server: Server
let env: NodeJS.ProcessEnv
let answer: { status: number; body: string }
let regionId = ''
let adminId = ''

const serve = (over: Record<string, unknown> = {}) => {
  answer = { status: 200, body: JSON.stringify(priceFile(over)) }
}
const run = (at: string) => runRateRefresh(t.db, { env, now: new Date(at) })

interface CardRow extends Record<string, unknown> {
  id: string
  version: number
  from: string
  to: string | null
  retired: boolean
  source: string | null
  created_by: string | null
}
const cards = async (scope: string): Promise<CardRow[]> => [
  ...(await t.client<CardRow[]>`
    SELECT id::text AS id, version, to_char(lower(effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS from,
           to_char(upper(effective) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS to,
           retired_at IS NOT NULL AS retired, provenance->>'source' AS source, created_by::text AS created_by
      FROM rate_card WHERE scope_key = ${scope} AND region_id IS NULL AND cou_id IS NULL ORDER BY version`),
]
const newest = async (scope: string) => (await cards(scope)).at(-1)!
const prices = async (cardId: string, model: string | null) =>
  Object.fromEntries(
    (
      await t.client<{ unit: string; cost: string; auto: boolean }[]>`
        SELECT unit, trim_scale(unit_cost_usd)::text AS cost, hand_set_at IS NULL AS auto
          FROM rate_line WHERE rate_card_id = ${cardId}::uuid AND model IS NOT DISTINCT FROM ${model} ORDER BY unit`
    ).map((r) => [r.unit, `${r.cost}${r.auto ? ' auto' : ' hand'}`]),
  )
const held = async () => [
  ...(await t.client<{ id: string; line: string; old: string | null; proposed: string; reason: string; dismissed: boolean }[]>`
    SELECT id::text AS id, model || '/' || unit AS line, trim_scale(old_cost_usd)::text AS old,
           trim_scale(proposed_cost_usd)::text AS proposed, reason, dismissed_at IS NOT NULL AS dismissed
      FROM rate_refresh_held ORDER BY model, unit`),
]
const audits = async (type: string) => [
  ...(await t.client<{ actor_system: string | null; actor: string | null; subject: string | null; payload: Record<string, unknown> }[]>`
    SELECT actor_system, actor_teammate_id::text AS actor, subject_id::text AS subject, payload
      FROM audit_event WHERE event_type = ${type} ORDER BY ts_recorded, id`),
]

type Handler = (event: never) => Promise<unknown>
function call(handler: Handler, o: { role?: string; at?: string; id?: string; body?: unknown; origin?: string }) {
  const method = o.body === undefined ? 'GET' : 'POST'
  const e = {
    method,
    path: '/x',
    context: { params: { id: o.id }, serverClock: resolveServerClock(new Date(o.at ?? '2026-12-24T09:00:00Z')) },
    node: {
      req: {
        method,
        url: '/x',
        body: o.body,
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: 'localhost:3450', origin: o.origin ?? 'http://localhost:3450', 'content-type': 'application/json' },
      },
      res: { statusCode: 200, getHeader: () => undefined, setHeader: () => undefined, removeHeader: () => undefined, appendHeader: () => undefined, headersSent: false },
    },
  }
  const session: Session = { teammateId: adminId, email: 'rr-admin@x.test', displayName: 'Rr Admin', role: (o.role ?? 'platform-admin') as Session['role'], regionId, orgPath: 'rr' }
  injectTestSession(e as never, session)
  return handler(e as never)
}
const decide = (id: string, action: string, over: Record<string, unknown> = {}) =>
  call(heldPost as Handler, { id, body: { action }, ...over }) as Promise<{ rate_card_id: string | null }>
interface ListedCard {
  id: string
  held_count?: number
}
const readList = async (role: string, at: string) =>
  (await call(listGet as Handler, { role, at })) as { now: string; rate_cards: ListedCard[] }
const readLines = (id: string, role: string, at: string) => call(linesGet as Handler, { id, role, at }) as Promise<RateCardLinesResponse>

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'rr', displayName: 'RR' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'rr', code: 'rr', displayName: 'RR', unitType: 'bu' }).returning()
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-rr-admin', email: 'rr-admin@x.test', role: 'platform-admin', regionId, orgUnitId: o!.id })
    .returning()
  adminId = a!.id
  server = createServer((_req, res) => {
    res.writeHead(answer.status, answer.status === 302 ? { location: 'http://127.0.0.1:1/' } : {})
    res.end(answer.body)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  env = { NUXT_RATE_REFRESH_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/prices.json` }
}, 180_000)

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await stopTestDb(t)
}, 30_000)

beforeEach(() => serve())

describe('the daily refresh, day by day', () => {
  it('first run: starts a card for Codex and Copilot, writes no version of a Claude card already at list price', async () => {
    const r = await run('2026-12-22T05:50:00Z')
    expect(r).toMatchObject({ modelsRead: 4, cardsWritten: 2, rowsWritten: 5, pricesHeld: 0 })

    expect(await cards(CLAUDE)).toHaveLength(1)
    const [codex] = await cards(CODEX)
    expect(codex).toMatchObject({ version: 1, from: '2026-12-22 00:00', to: null, retired: false, source: 'rate-refresh', created_by: null })
    expect(await prices(codex!.id, 'gpt-6.1-codex')).toEqual({ input: '1.25 auto', output: '10 auto', 'cache-read': '0.125 auto' })
    expect(await prices((await newest(COPILOT)).id, 'claude-opus-5.5')).toEqual({ input: '4 auto', output: '20 auto' })

    const applied = await audits('rate-refresh-applied')
    expect(applied.map((a) => [a.actor_system, a.payload.scope_key])).toEqual(expect.arrayContaining([['rate-refresh', CODEX], ['rate-refresh', COPILOT]]))
    const [dropped] = await audits('rate-refresh-model-dropped')
    expect(dropped!.payload.models).toContain('claude-opus-4-8')
    expect(dropped!.payload.models).not.toContain('claude-opus-5-5')
  })

  it('the same file again writes no version and no audit', async () => {
    const before = await t.client`SELECT count(*)::int AS n FROM audit_event`
    expect(await run('2026-12-23T05:50:00Z')).toMatchObject({ cardsWritten: 0, rowsWritten: 0, pricesHeld: 0, modelsDropped: 0 })
    expect(await t.client`SELECT count(*)::int AS n FROM audit_event`).toEqual(before)
    expect(await cards(CODEX)).toHaveLength(1)
  })

  it('a changed price is a new version from that UTC day; the old card ends there with its prices as they were', async () => {
    serve({ 'claude-opus-5-5': claude(5e-6, 1e-4, 2e-7, 5e-6), 'claude-new-1': claude(1e-6, 0) })
    expect(await run('2026-12-24T05:50:00Z')).toMatchObject({ cardsWritten: 1, rowsWritten: 1, pricesHeld: 2 })

    const [old, now] = await cards(CLAUDE)
    expect(old).toMatchObject({ id: SHIPPED, version: 1, from: '2026-01-01 00:00', to: '2026-12-24 00:00', retired: false })
    expect(now).toMatchObject({ version: 2, from: '2026-12-24 00:00', to: '2099-01-01 00:00', retired: false, source: 'rate-refresh' })
    expect((await prices(SHIPPED, 'claude-opus-5-5')).input).toBe('4 auto')
    expect(await prices(now!.id, 'claude-opus-5-5')).toEqual({ input: '5 auto', output: '20 auto', 'cache-read': '0.2 auto', 'cache-write': '5 auto' })
    expect((await prices(now!.id, null)).input).toBe('3 hand')
    expect(await prices(now!.id, 'claude-opus-4-8')).toEqual(await prices(SHIPPED, 'claude-opus-4-8'))

    expect(await prices(now!.id, 'claude-new-1')).toEqual({})
    expect((await held()).map((h) => [h.line, h.old, h.proposed, h.reason])).toEqual([
      ['claude-new-1/output', null, '0', 'not-positive'],
      ['claude-opus-5-5/output', '20', '100', 'moved'],
    ])
    const [a] = await audits('rate-refresh-held')
    expect(a).toMatchObject({ actor_system: 'rate-refresh', subject: now!.id })
  })

  it('a second change the same day retires the version of that day instead of leaving an empty one', async () => {
    serve({ 'claude-opus-5-5': claude(6e-6, 1e-4, 2e-7, 5e-6), 'claude-new-1': claude(1e-6, 0) })
    expect(await run('2026-12-24T11:00:00Z')).toMatchObject({ cardsWritten: 1, pricesHeld: 0 })
    const all = await cards(CLAUDE)
    expect(all.map((c) => [c.version, c.from, c.retired])).toEqual([
      [1, '2026-01-01 00:00', false],
      [2, '2026-12-24 00:00', true],
      [3, '2026-12-24 00:00', false],
    ])
    expect((await prices(all[2]!.id, 'claude-opus-5-5')).input).toBe('6 auto')
    expect(await audits('rate-refresh-held')).toHaveLength(1)
  })

  it('two runs at once write one version', async () => {
    serve({ 'gpt-6.1-codex': openai(1.5e-6, 1e-5, 1.25e-7), 'claude-opus-5-5': claude(6e-6, 1e-4, 2e-7, 5e-6), 'claude-new-1': claude(1e-6, 0) })
    const [a, b] = await Promise.all([run('2026-12-25T05:50:00Z'), run('2026-12-25T05:50:00Z')])
    expect((a.cardsWritten ?? 0) + (b.cardsWritten ?? 0)).toBe(1)
    expect((await cards(CODEX)).map((c) => [c.version, c.to])).toEqual([[1, '2026-12-25 00:00'], [2, null]])
  })

  it.each([
    [404, 'gone', 'unreachable'],
    [302, '', 'unreachable'],
    [200, '<html>', 'unreadable'],
    [200, '{"gpt-6.1-codex":{}}', 'invalid'],
  ])('an answer of %s %s fails the run, says why and keeps every price', async (status, body, reason) => {
    answer = { status, body }
    const before = await t.client`SELECT id::text, version FROM rate_card ORDER BY id`
    await expect(run('2026-12-26T05:50:00Z')).rejects.toMatchObject({ name: 'RateRefreshError', reason })
    expect(await t.client`SELECT id::text, version FROM rate_card ORDER BY id`).toEqual(before)
    const [s] = await t.client`SELECT last_failure_reason, last_success_at < last_failure_at AS after, jsonb_array_length(list_prices) > 0 AS kept FROM rate_refresh_status`
    expect(s).toEqual({ last_failure_reason: reason, after: true, kept: true })
  })
})

describe('held changes', () => {
  const HELD_FILE = { 'claude-opus-5-5': claude(6e-6, 1e-4, 2e-7, 5e-6), 'claude-new-1': claude(1e-6, 0), 'gpt-6.1-codex': openai(1.5e-6, 1e-5, 1.25e-7) }
  const idOf = async (line: string) => (await held()).find((h) => h.line === line)!.id

  it('only an Admin on our own page may decide', async () => {
    const id = await idOf('claude-opus-5-5/output')
    for (const role of ['admin', 'finops', 'manager', 'developer']) {
      await expect(decide(id, 'accept', { role })).rejects.toMatchObject({ statusCode: 403 })
    }
    await expect(decide(id, 'accept', { origin: 'https://elsewhere.example.test' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(decide(id, 'overwrite')).rejects.toMatchObject({ statusCode: 400 })
    await expect(decide('not-a-uuid', 'accept')).rejects.toMatchObject({ statusCode: 400 })
    expect(await held()).toHaveLength(2)
  })

  it('the lines of the card in force carry the status and the held changes, for an Admin only', async () => {
    const id = (await newest(CLAUDE)).id
    const forAdmin = await readLines(id, 'platform-admin', '2026-12-26T09:00:00Z')
    expect(forAdmin.refresh).toMatchObject({ reference_only: false, status: { kind: 'failed', at: '2026-12-26T05:50:00.000Z', reason: 'invalid' } })
    expect(forAdmin.refresh!.held.map((h) => `${h.model}/${h.unit}`)).toEqual(['claude-new-1/output', 'claude-opus-5-5/output'])
    expect((await readLines(id, 'admin', '2026-12-26T09:00:00Z')).refresh).toBeUndefined()

    const ended = await readLines(SHIPPED, 'platform-admin', '2026-12-26T09:00:00Z')
    expect(ended.refresh).toEqual({ reference_only: false, status: null, list: null, held: [] })
    const copilot = await readLines((await newest(COPILOT)).id, 'platform-admin', '2026-12-26T09:00:00Z')
    expect(copilot.refresh!.reference_only).toBe(true)
  })

  it("the list counts what the lines of the card in force hold, for an Admin only, and leaves Copilot's reference prices out", async () => {
    const at = '2026-12-26T09:00:00Z'
    const now = (await newest(CLAUDE)).id
    const copilot = (await newest(COPILOT)).id
    await t.client`
      INSERT INTO rate_refresh_held (scope_key, model, unit, old_cost_usd, proposed_cost_usd, reason)
      VALUES (${COPILOT}, 'claude-opus-5.5', 'input', 4, 40, 'moved')`
    try {
      const forAdmin = await readList('platform-admin', at)
      expect(forAdmin.now).toBe('2026-12-26T09:00:00.000Z')
      const counts = new Map(forAdmin.rate_cards.map((c) => [c.id, c.held_count]))
      expect(counts.get(now)).toBe(2)
      expect((await readLines(now, 'platform-admin', at)).refresh!.held).toHaveLength(2)
      expect((await readLines(copilot, 'platform-admin', at)).refresh!.held).toHaveLength(1)
      expect([...counts].filter(([id]) => id !== now).every(([, n]) => n === 0)).toBe(true)
      expect(counts.get(copilot)).toBe(0)
      expect(counts.get(SHIPPED)).toBe(0)

      const forRegion = await readList('admin', at)
      expect(forRegion.rate_cards.map((c) => c.id)).toContain(now)
      expect(forRegion.rate_cards.every((c) => !('held_count' in c))).toBe(true)
    } finally {
      await t.client`DELETE FROM rate_refresh_held WHERE scope_key = ${COPILOT}`
    }
  })

  it('a dismissed change stays dismissed while the file repeats it, and returns with a new id when it differs', async () => {
    const id = await idOf('claude-opus-5-5/output')
    expect(await decide(id, 'dismiss')).toEqual({ rate_card_id: null })
    const listed = (await readList('platform-admin', '2026-12-26T09:00:00Z')).rate_cards
    const inForce = (await newest(CLAUDE)).id
    expect(listed.find((c) => c.id === inForce)!.held_count).toBe(1)
    await expect(decide(id, 'dismiss')).rejects.toMatchObject({ statusCode: 409 })
    await expect(decide(id, 'accept')).rejects.toMatchObject({ statusCode: 409 })
    serve(HELD_FILE)
    expect(await run('2026-12-27T05:50:00Z')).toMatchObject({ pricesHeld: 0 })
    expect((await held()).find((h) => h.id === id)!.dismissed).toBe(true)

    serve({ ...HELD_FILE, 'claude-opus-5-5': claude(6e-6, 9e-5, 2e-7, 5e-6) })
    expect(await run('2026-12-28T05:50:00Z')).toMatchObject({ pricesHeld: 1 })
    const back = (await held()).find((h) => h.line === 'claude-opus-5-5/output')!
    expect(back).toMatchObject({ proposed: '90', dismissed: false })
    expect(back.id).not.toBe(id)
    const [a] = await audits('rate-refresh-dismissed')
    expect(a).toMatchObject({ actor: adminId, actor_system: null })
  })

  it('accepting writes the price on a new version, as an Auto line, in the name of the Admin', async () => {
    const res = await decide(await idOf('claude-opus-5-5/output'), 'accept', { at: '2026-12-28T09:00:00Z' })
    const now = await newest(CLAUDE)
    expect(res.rate_card_id).toBe(now.id)
    expect(now).toMatchObject({ from: '2026-12-28 00:00', created_by: adminId })
    expect((await prices(now.id, 'claude-opus-5-5')).output).toBe('90 auto')
    expect((await held()).map((h) => h.line)).toEqual(['claude-new-1/output'])
    const [a] = await audits('rate-refresh-accepted')
    expect(a).toMatchObject({ actor: adminId, subject: now.id, payload: { lines: [{ model: 'claude-opus-5-5', unit: 'output', old: '20', cost: '90' }] } })
  })

  it('two Accepts of one change write one version', async () => {
    const id = await idOf('claude-new-1/output')
    const before = (await cards(CLAUDE)).length
    const done = await Promise.allSettled([decide(id, 'accept', { at: '2026-12-29T09:00:00Z' }), decide(id, 'accept', { at: '2026-12-29T09:00:00Z' })])
    expect(done.map((d) => d.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await cards(CLAUDE)).toHaveLength(before + 1)
  })

  it('accepting a held price of a new model adds its other prices with it', async () => {
    expect(await prices((await newest(CLAUDE)).id, 'claude-new-1')).toEqual({ input: '1 auto', output: '0 auto' })
  })

  it('a price below zero is held and can never be accepted', async () => {
    serve({ ...HELD_FILE, 'claude-opus-5-5': claude(6e-6, 9e-5, 2e-7, -1e-6) })
    await run('2026-12-30T05:50:00Z')
    const id = await idOf('claude-opus-5-5/cache-write')
    await expect(decide(id, 'accept', { at: '2026-12-30T09:00:00Z' })).rejects.toMatchObject({ statusCode: 409 })
    expect(await held()).toHaveLength(1)
  })

  it.each([
    ['only that price', { 'claude-opus-5-5': claude(6e-6, 9e-5, 2e-7) }],
    ['the whole model', { 'claude-opus-5-5': undefined }],
  ])('a dismissed price stays dismissed when the file leaves out %s for a day and then repeats it', async (_what, without) => {
    const repeated = { ...HELD_FILE, 'claude-opus-5-5': claude(6e-6, 9e-5, 2e-7, -1e-6) }
    serve(repeated)
    await run('2026-12-30T09:30:00Z')
    const id = await idOf('claude-opus-5-5/cache-write')
    if (!(await held())[0]!.dismissed) await decide(id, 'dismiss', { at: '2026-12-30T10:00:00Z' })
    for (const file of [{ ...HELD_FILE, ...without }, repeated]) {
      serve(file)
      expect(await run('2026-12-30T11:00:00Z')).toMatchObject({ pricesHeld: 0, cardsWritten: 0 })
      expect((await held()).map((h) => [h.id, h.dismissed])).toEqual([[id, true]])
    }
  })
})

describe('what a person set', () => {
  it("an Accept left open on the page is refused once an Admin's own card has the line, and the refresh never touches it", async () => {
    serve({ 'claude-opus-5-5': claude(6e-6, 9e-5, 2e-6, 5e-6) })
    await run('2026-12-31T05:50:00Z')
    const id = (await held()).find((h) => h.line === 'claude-opus-5-5/cache-read')!.id

    await call(retirePost as Handler, { id: (await newest(CLAUDE)).id, body: {} })
    const created = (await call(createPost as Handler, {
      body: {
        scope_key: CLAUDE,
        effective: '[2026-12-31T00:00:00Z,)',
        basis: 'list',
        provenance: { source: 'admin-ui' },
        lines: [{ unit: 'cache-read', unit_qty: 1_000_000, unit_cost_usd: '0.35', model: 'claude-opus-5-5' }],
      },
    })) as { id: string }
    await expect(decide(id, 'accept', { at: '2026-12-31T09:00:00Z' })).rejects.toMatchObject({ statusCode: 409 })

    expect(await run('2027-01-01T05:50:00Z')).toMatchObject({ cardsWritten: 1 })
    const now = await newest(CLAUDE)
    expect(now.id).not.toBe(created.id)
    expect(await prices(now.id, 'claude-opus-5-5')).toEqual({ 'cache-read': '0.35 hand' })
    expect((await prices(now.id, 'claude-haiku-5-5')).input).toBe('0.1 auto')
    expect(await held()).toEqual([])

    const res = await readLines(now.id, 'platform-admin', '2027-01-01T09:00:00Z')
    expect(res.refresh).toMatchObject({ status: { kind: 'refreshed' }, list: { current: true } })
    expect(res.refresh!.list!.prices).toContainEqual({ model: 'claude-opus-5-5', unit: 'cache-read', cost: '2' })
    expect(res.refresh!.list!.prices.every((p) => p.model === 'claude-opus-5-5')).toBe(true)
  })

  it('retiring a card that a refresh replaces meanwhile is refused, and the successor stays in force', async () => {
    const before = await newest(CLAUDE)
    const [{ was }] = (await t.client<{ was: string }[]>`SELECT effective::text AS was FROM rate_card WHERE id = ${before.id}::uuid`) as unknown as [{ was: string }]
    let retire: Promise<unknown> | undefined
    let waited = false
    await t.client.begin(async (tx) => {
      await tx`UPDATE rate_card SET effective = tstzrange(lower(effective), lower(effective) + interval '1 day') WHERE id = ${before.id}::uuid`
      retire = call(retirePost as Handler, { id: before.id, body: {} }).then(() => 'retired', (e: { statusCode: number }) => e.statusCode)
      // why(invariant): commit only once the retire waits on this row, or it would simply read the new state.
      for (let i = 0; i < 250 && !waited; i++) {
        const [w] = await t.client<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%UPDATE rate_card SET retired_at%'`
        waited = w!.n > 0
        if (!waited) await new Promise((r) => setTimeout(r, 20))
      }
    })
    expect(await retire).toBe(409)
    expect(waited).toBe(true)
    expect((await newest(CLAUDE)).retired).toBe(false)
    await t.client`UPDATE rate_card SET effective = ${was}::text::tstzrange WHERE id = ${before.id}::uuid`
  })

  it('a card an Admin retired is not brought back', async () => {
    await call(retirePost as Handler, { id: (await newest(CODEX)).id, body: {} })
    const before = (await cards(CODEX)).length
    await run('2027-01-02T05:50:00Z')
    expect(await cards(CODEX)).toHaveLength(before)
  })

  it('a negotiated organisation card is left alone', async () => {
    await t.client`
      INSERT INTO rate_card (scope_key, effective, basis, provenance, version)
      VALUES (${CODEX}, '[2027-01-02,)', 'negotiated', '{}'::jsonb, 9)`
    await run('2027-01-03T05:50:00Z')
    expect(await newest(CODEX)).toMatchObject({ version: 9, to: null, retired: false })
  })

  it('a region card is never written', async () => {
    await t.client`
      INSERT INTO rate_card (scope_key, effective, basis, provenance, version, region_id)
      VALUES (${CLAUDE}, '[2027-01-01,)', 'list', '{}'::jsonb, 1, ${regionId}::uuid)`
    serve({ 'claude-haiku-5-5': claude(1.5e-7, 5e-7, 1e-8, 1.25e-7) })
    await run('2027-01-04T05:50:00Z')
    const regional = await t.client`
      SELECT version, (SELECT count(*)::int FROM rate_line l WHERE l.rate_card_id = c.id) AS lines, upper(effective) IS NULL AS open
        FROM rate_card c WHERE region_id IS NOT NULL`
    expect(regional).toEqual([{ version: 1, lines: 0, open: true }])
    expect((await prices((await newest(CLAUDE)).id, 'claude-haiku-5-5')).input).toBe('0.15 auto')
  })

  it('a card begun part way through the day is replaced from that instant, not from midnight', async () => {
    const before = await newest(CLAUDE)
    await t.client`UPDATE rate_card SET effective = tstzrange(lower(effective), '2027-01-05T02:00:00Z') WHERE id = ${before.id}::uuid`
    await t.client`
      INSERT INTO rate_card (scope_key, effective, basis, provenance, version)
      VALUES (${CLAUDE}, '[2027-01-05T02:00:00Z,)', 'list', '{}'::jsonb, ${before.version + 1})`
    expect(await run('2027-01-05T05:50:00Z')).toMatchObject({ cardsWritten: 1 })
    expect((await cards(CLAUDE)).slice(-3).map((c) => [c.version, c.from, c.to, c.retired])).toEqual([
      [before.version, before.from, '2027-01-05 02:00', false],
      [before.version + 1, '2027-01-05 02:00', null, true],
      [before.version + 2, '2027-01-05 02:00', null, false],
    ])
  })
})
