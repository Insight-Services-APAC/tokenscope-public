// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

const dialect = new PgDialect()
const log: string[] = []
const REGION = '9a1e0000-0000-4000-8000-000000000011'
let role = 'platform-admin'
let usage: Record<string, unknown>[] = []
let cardRows: Record<string, unknown>[] = []
let body: Record<string, unknown> = {}

vi.mock('../../../server/auth/rbac', () => ({
  requireRole: async () => ({ role, teammateId: '9a1e0000-0000-4000-8000-000000000001' }),
  requireRegionScope: async () => undefined,
}))
vi.mock('../../../server/auth/csrf', () => ({ assertSameOrigin: () => undefined }))
vi.mock('../../../server/utils/validated-body', async (orig) => ({
  ...(await orig<typeof import('../../../server/utils/validated-body')>()),
  readValidated: async (_e: unknown, schema: { parse: (v: unknown) => unknown }) => schema.parse(body),
}))
vi.mock('../../../server/db/request-rls', () => ({
  withRequestRls: async (_e: unknown, fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      execute: async (q: SQL) => {
        const text = dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim()
        log.push(text)
        return /FROM spend_rollup_daily/.test(text) ? usage : cardRows
      },
    }),
}))

const { default: handler } = await import('../../../server/api/v1/admin/rate-cards/preview.post')
const { RateCardBody } = await import('../../../server/admin/rate-card-draft')
const { EffectiveRangeSchema } = await import('../../../server/utils/allocation-validation')

const clock = { now: '2026-12-08T10:00:00.000Z', today: '2026-12-08', settledThrough: '2026-12-07' }
const call = () => handler({ node: { req: { headers: {} } }, headers: new Headers(), context: { serverClock: clock } } as never)
const draft = (over: Record<string, unknown> = {}) => ({
  scope_key: 'anthropic:claude-code',
  region_id: null,
  effective: '[2027-01-01,2027-02-01)',
  basis: 'list',
  provenance: {},
  lines: [{ unit: 'input', unit_qty: 1_000_000, unit_cost_usd: '5.00', model: null }],
  ...over,
})

describe('rate card preview route', () => {
  beforeEach(() => {
    log.length = 0
    role = 'platform-admin'
    usage = []
    cardRows = []
    body = draft()
  })

  it('reads the daily spend rollup for the last settled month and writes nothing', async () => {
    const res = (await call()) as { estimate: boolean; month: string; has_usage: boolean; settled_through: string }
    expect(res).toMatchObject({ estimate: true, month: '2026-11', has_usage: false, settled_through: '2026-12-07' })
    expect(log.some((t) => /FROM spend_rollup_daily/.test(t))).toBe(true)
    expect(log.some((t) => /attribution_record/.test(t))).toBe(false)
    expect(log.some((t) => /^(INSERT|UPDATE|DELETE)/i.test(t))).toBe(false)
  })

  it('takes a draft with no end date', async () => {
    body = draft({ effective: '[2027-01-01T00:00:00Z,)' })
    expect(await call()).toMatchObject({ estimate: true })
  })

  it('costs usage under the card in force and under the draft', async () => {
    usage = [{ day: '2026-11-10', region_id: REGION, model: 'm1', token_type: 'input', tokens: '2000000' }]
    cardRows = [{
      id: 'c1', region_id: null, version: 1, from_ts: '2026-10-01T00:00:00Z', to_ts: null,
      unit: 'input', unit_qty: '1000000', unit_cost_usd: '3', model: null,
    }]
    const res = (await call()) as { now_usd: number; new_usd: number; change_usd: number; lines: { label: string }[] }
    expect(res.now_usd).toBeCloseTo(6)
    expect(res.new_usd).toBeCloseTo(10)
    expect(res.change_usd).toBeCloseTo(4)
    expect(res.lines[0]!.label).toBe('m1, input tokens')
  })

  it('prices nothing and reads nothing for a scope the pricing worker does not resolve', async () => {
    for (const scope_key of ['acme:claude-code', 'github:copilot-cli', 'anthropic:other']) {
      log.length = 0
      body = draft({ scope_key })
      const res = (await call()) as { not_priced: boolean; has_usage: boolean }
      expect(res).toMatchObject({ not_priced: true, has_usage: false })
      expect(log).toEqual([])
    }
    body = draft()
    expect(((await call()) as { not_priced: boolean }).not_priced).toBe(false)
  })

  it('refuses a global draft from a region admin and a draft that breaks the create rules', async () => {
    role = 'admin'
    await expect(call()).rejects.toMatchObject({ statusCode: 403 })
    body = draft({ region_id: REGION, lines: [{ unit: 'input', unit_qty: 1, unit_cost_usd: '0', model: null }] })
    await expect(call()).rejects.toBeTruthy()
    body = draft({
      region_id: REGION,
      lines: [
        { unit: 'input', unit_qty: 1, unit_cost_usd: '1', model: null },
        { unit: 'input', unit_qty: 1, unit_cost_usd: '2', model: null },
      ],
    })
    await expect(call()).rejects.toMatchObject({ statusCode: 400 })
    expect(log).toEqual([])
  })
})

describe('rate card effective range', () => {
  it('allows an open end, and only an exactly blank one', () => {
    const ok = (effective: string) => RateCardBody.shape.effective.safeParse(effective).success
    expect(ok('[2027-01-01T00:00:00Z,)')).toBe(true)
    expect(ok('[2027-01-01,2027-02-01)')).toBe(true)
    for (const bad of ['[,)', '[,2027-01-01)', '[2027-01-01, )', '[2027-01-01,soon)', '[2027-01-01T01:00:00Z,)', '[2027-02-01,2027-01-01)']) {
      expect(ok(bad), bad).toBe(false)
    }
    expect(EffectiveRangeSchema.safeParse('[2027-01-01,)').success).toBe(false)
  })
})
