// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import { resolveServerClock } from '../../../shared/reports/clock'
import recapGet from '../../../server/api/v1/me/recap.get'
import recapDismiss from '../../../server/api/v1/me/recap/dismiss.post'
import recapSeen from '../../../server/api/v1/me/recap/seen.post'

let t: TestDb
let regionId = ''
let unitId = ''
let rateCardId = ''
let rateCardVersion = 0
const ME = '9a1e0000-0000-4000-8000-0000000d0a01'

const session = (): Session =>
  ({ teammateId: ME, email: 'rc-me@x.test', displayName: 'Me', role: 'developer', regionId, orgPath: 'rc' }) as Session

function ev(method: 'GET' | 'POST', now: string, body?: unknown) {
  const e = routeEvent({ method, session: session(), ...(body ? { body } : {}) })
  e.context.serverClock = resolveServerClock(new Date(now))
  return e
}
const get = (now: string) => recapGet(ev('GET', now)) as Promise<Record<string, unknown>>
const dismiss = (now: string, month: string) => recapDismiss(ev('POST', now, { month })) as Promise<Record<string, unknown>>
const seen = (now: string, month: string) => recapSeen(ev('POST', now, { month })) as Promise<Record<string, unknown>>

async function cells(day: string, rows: Array<[model: string, tokenType: string, tokens: number, usd: string]>): Promise<void> {
  const start = new Date(`${day}T00:00:00Z`)
  const end = new Date(start.getTime() + 86_400_000)
  for (const [model, tokenType, tokens, usd] of rows) {
    await t.db.insert(schema.attributionAggregate).values({
      scopeType: 'teammate', scopeId: ME, periodStart: start, periodEnd: end, periodKind: 'day',
      tool: 'claude-code', model, tokenType, totalTokens: BigInt(tokens), totalCostUsd: usd, recordCount: 1,
    })
  }
}

async function spend(usd: string, at: Date): Promise<void> {
  const id = randomUUID()
  await t.db.insert(schema.instanceAttestation).values({
    instanceId: id, principalOid: `oid-${id}`, teammateId: ME, projectCodeHash: `h-${id.slice(0, 8)}`, rawProjectCode: 'X',
    tool: 'claude-code', sessionTokenHash: `tok-${id}`, tsStart: at, regionId, orgUnitId: unitId, costOwningUnitId: unitId,
  })
  await t.db.insert(schema.attributionRecord).values({
    instanceId: id, teammateId: ME, projectId: null, regionId, orgUnitId: unitId, costOwningUnitId: unitId, tool: 'claude-code',
    model: 'claude-opus-4-1', tokenType: 'output', tokens: 1000n, costUsd: usd, rateCardId, rateCardVersion,
    fidelityTier: 'tier-1', costBasis: 'estimated', tsEvent: at,
  })
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'rc', displayName: 'RC' }).returning()
  regionId = r!.id
  const [u] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'rc.svc', code: 'rc-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  unitId = u!.id
  await t.db.insert(schema.teammate).values({ id: ME, entraOid: 'oid-rc-me', email: 'rc-me@x.test', regionId, orgUnitId: unitId, signedInAt: new Date() })
  const [rc] = await t.db.select({ id: schema.rateCard.id, version: schema.rateCard.version }).from(schema.rateCard).limit(1)
  rateCardId = rc!.id
  rateCardVersion = rc!.version
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM attribution_record WHERE teammate_id = ${ME}::uuid`
  await t.client`DELETE FROM insight_ack WHERE teammate_id = ${ME}::uuid`
  await t.client`DELETE FROM attribution_aggregate WHERE scope_type = 'teammate' AND scope_id = ${ME}::uuid`
})

describe('GET /me/recap', () => {
  it('shows nothing after day 7 of the month', async () => {
    await spend('10.00', new Date('2026-11-10T10:00:00Z'))
    expect(await get('2026-12-08T10:00:00Z')).toMatchObject({ show: false, reason: 'outside-window' })
  })

  it('shows nothing when there was no usage last month', async () => {
    await spend('10.00', new Date('2026-12-02T10:00:00Z'))
    expect(await get('2026-12-03T10:00:00Z')).toMatchObject({ show: false, reason: 'no-usage' })
  })

  it('shows the last month, and its total is the one My usage gives for that month', async () => {
    await spend('40.00', new Date('2026-10-10T10:00:00Z'))
    await spend('60.00', new Date('2026-11-10T10:00:00Z'))
    const recap = await get('2026-12-03T10:00:00Z')
    expect(recap).toMatchObject({ show: true, month: '2026-11', previous_month: '2026-10', first_view: true })
    expect(Number(recap.total_usd)).toBe(60)
    expect(recap.change_pct).toBeCloseTo(0.5, 5)
    expect(recap).toMatchObject({ thin: true, habits: [], experiments: [], sentence: 'You spent $60 on AI tools.' })
  })

  it("compares the person's habits with their own month before and offers the closed month's top finding first", async () => {
    await spend('100.00', new Date('2026-10-10T10:00:00Z'))
    for (const d of ['03', '06', '12', '18', '24']) await spend('20.00', new Date(`2026-11-${d}T10:00:00Z`))
    // why(invariant): keeping context warm is cache-read dollars over cache dollars (October $3 of $10, November $6 of $10); the cache dollars split across models as each month's output does, so right-sized stays at 50% and 10%.
    await cells('2026-10-10', [
      ['claude-opus-4-1', 'output', 1000, '50.00'],
      ['claude-sonnet-4', 'output', 1000, '50.00'],
      ['claude-opus-4-1', 'cache-read', 150_000, '1.50'],
      ['claude-sonnet-4', 'cache-read', 150_000, '1.50'],
      ['claude-opus-4-1', 'cache-write', 25_000, '3.50'],
      ['claude-sonnet-4', 'cache-write', 25_000, '3.50'],
    ])
    await cells('2026-11-12', [
      ['claude-opus-4-1', 'output', 1000, '90.00'],
      ['claude-sonnet-4', 'output', 1000, '10.00'],
      ['claude-opus-4-1', 'cache-read', 540_000, '5.40'],
      ['claude-sonnet-4', 'cache-read', 60_000, '0.60'],
      ['claude-opus-4-1', 'cache-write', 45_000, '3.60'],
      ['claude-sonnet-4', 'cache-write', 5_000, '0.40'],
    ])
    const recap = await get('2026-12-03T10:00:00Z')
    expect(recap).toMatchObject({ show: true, thin: false })
    expect(recap.habits).toEqual([
      { id: 'on-project', share: 0, previous_share: 0 },
      { id: 'cache-reuse', share: 0.6, previous_share: 0.3 },
      { id: 'right-sized', share: 0.1, previous_share: 0.5 },
    ])
    expect(recap.tone).toBe('plain')
    expect(recap.sentence).toBe('You spent $100 on AI tools, and one of your three habits improved.')
    const experiments = recap.experiments as Array<{ id: string; href: string; savings_usd: string | null }>
    expect(experiments[0]).toMatchObject({ id: 'frontier-overreliance', href: '/usage/playbook#R1' })
    expect(Number(experiments[0]!.savings_usd)).toBeGreaterThan(0)
  })

  it('with no finding and a tenth or more on no project, asks for a repo tag', async () => {
    for (const d of ['03', '06', '12', '18', '24']) await spend('2.00', new Date(`2026-11-${d}T10:00:00Z`))
    const recap = await get('2026-12-03T10:00:00Z')
    expect(recap.experiments).toEqual([expect.objectContaining({ id: 'tag-a-repo', href: '/account#tag-a-repo' })])
    expect(recap.tone).toBe('first')
  })

  it('a first month compares no habit, even when token cells exist for the month before', async () => {
    for (const d of ['03', '06', '12', '18', '24']) await spend('20.00', new Date(`2026-11-${d}T10:00:00Z`))
    await cells('2026-10-10', [['claude-sonnet-4', 'input', 700_000, '0'], ['claude-sonnet-4', 'cache-read', 300_000, '0']])
    await cells('2026-11-12', [['claude-sonnet-4', 'input', 400_000, '0'], ['claude-sonnet-4', 'cache-read', 600_000, '0']])
    const recap = await get('2026-12-03T10:00:00Z')
    expect(recap.tone).toBe('first')
    for (const h of recap.habits as Array<{ previous_share: number | null }>) expect(h.previous_share).toBeNull()
  })

  it('a thin month after a full one says neither good nor steady', async () => {
    await spend('100.00', new Date('2026-10-10T10:00:00Z'))
    await spend('60.00', new Date('2026-11-10T10:00:00Z'))
    expect(await get('2026-12-03T10:00:00Z')).toMatchObject({ thin: true, tone: 'plain', habits: [] })
  })
})

describe('POST /me/recap/seen', () => {
  it('the first visit gets the full review; once seen, every later visit and device gets the one-line form', async () => {
    await spend('60.00', new Date('2026-11-10T10:00:00Z'))
    expect(await get('2026-12-03T10:00:00Z')).toMatchObject({ first_view: true })
    expect(await seen('2026-12-03T10:00:01Z', '2026-11')).toEqual({ seen: true, month: '2026-11' })
    await seen('2026-12-03T10:00:02Z', '2026-11')
    expect(await get('2026-12-04T09:00:00Z')).toMatchObject({ show: true, first_view: false })
    const [n] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM insight_ack WHERE teammate_id = ${ME}::uuid AND finding_id = 'month-recap-seen'`
    expect(n!.n).toBe('1')
    await dismiss('2026-12-04T09:00:01Z', '2026-11')
    expect(await get('2026-12-04T09:00:02Z')).toMatchObject({ show: false, reason: 'dismissed' })
  })

  it('refuses a month other than the one before today, and records nothing', async () => {
    await spend('40.00', new Date('2027-01-12T10:00:00Z'))
    const refused = await seen('2027-02-02T10:00:00Z', '2026-12').then(
      () => null,
      (e: { statusCode?: number }) => e,
    )
    expect(refused?.statusCode).toBe(409)
    expect(await get('2027-02-02T10:00:00Z')).toMatchObject({ show: true, month: '2027-01', first_view: true })
  })
})

describe('POST /me/recap/dismiss', () => {
  it('hides the recap for that month only, and is safe to repeat', async () => {
    await spend('60.00', new Date('2026-11-10T10:00:00Z'))
    expect(await dismiss('2026-12-03T10:00:00Z', '2026-11')).toEqual({ dismissed: true, month: '2026-11' })
    await dismiss('2026-12-04T10:00:00Z', '2026-11')
    expect(await get('2026-12-05T10:00:00Z')).toMatchObject({ show: false, reason: 'dismissed' })
    const [n] = await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM insight_ack WHERE teammate_id = ${ME}::uuid AND finding_id = 'month-recap'`
    expect(n!.n).toBe('1')
    await spend('30.00', new Date('2027-01-10T10:00:00Z'))
    await spend('30.00', new Date('2026-12-10T10:00:00Z'))
    expect(await get('2027-01-03T10:00:00Z')).toMatchObject({ show: true, month: '2026-12' })
  })

  it('refuses a dismissal of last month\'s recap from a tab left open into the next month, and hides nothing', async () => {
    await spend('40.00', new Date('2027-01-12T10:00:00Z'))
    const refused = await dismiss('2027-02-02T10:00:00Z', '2026-12').then(
      () => null,
      (e: { statusCode?: number }) => e,
    )
    expect(refused?.statusCode).toBe(409)
    expect(await get('2027-02-02T10:00:00Z')).toMatchObject({ show: true, month: '2027-01' })
  })
})
