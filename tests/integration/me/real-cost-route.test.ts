// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { routeEvent } from '../helpers/route-event'
import { buildUsageRollup } from '../helpers/usage-rollup'
import * as schema from '../../../drizzle/schema'
import { drizzle } from 'drizzle-orm/postgres-js'
import { sql, type SQL } from 'drizzle-orm'
import type { Session } from '../../../server/utils/auth'
import realCostGet from '../../../server/api/v1/me/real-cost.get'
import type { RealCost, SpendCube } from '../../../shared/schemas/my-month'
import { resolveServerClock } from '../../../shared/reports/clock'
import { buildRealCost } from '../../../server/utils/real-cost'

let t: TestDb
let region = ''
let unit = ''
let project = ''
let seats = ''
let openai = ''
const who: Record<string, string> = {}

const now = new Date()
const monthBack = (n: number): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1)).toISOString().slice(0, 10)
const LAST = monthBack(1).slice(0, 7)
const DAY = `${LAST}-03`

const session = (key: string): Session =>
  ({ teammateId: who[key], email: `${key}@rc.test`, displayName: key, role: 'developer', regionId: region, orgPath: 'rc', issuedAt: new Date().toISOString() }) as Session

const get = async (key: string, month: string = LAST) =>
  (await realCostGet(routeEvent({ method: 'GET', session: session(key), query: { month } }))) as RealCost

const used = (key: string, tool: string, usd: string) =>
  t.db.insert(schema.unaccountedUsage).values({ teammateId: who[key]!, regionId: region, orgUnitId: unit, day: DAY, tool, surface: 'interactive', costUsd: usd, tokens: 10n, projectId: project, projectBasis: 'person-tag' })

const billed = (key: string, usd: string, exempt = false) =>
  t.db.insert(schema.actualSpend).values({
    teammateId: who[key]!, date: DAY, tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd: usd, source: 'anthropic-analytics-api',
    ...(exempt ? { chargebackExempt: true, governanceVerdictSource: 'governance:tracked' } : {}),
  })

const plan = (key: string, tool: string, usd: string, declared = monthBack(3), revoked: string | null = null) =>
  t.client`INSERT INTO personal_subscription_declaration (teammate_id, tool, subscription_type, monthly_cost_usd, declared_at, revoked_at)
    VALUES (${who[key]!}::uuid, ${tool}, 'Max', ${usd}::numeric, ${declared}::date, ${revoked}::date)`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'rc', displayName: 'RC' }).returning()
  region = r!.id
  const [ou] = await t.db.insert(schema.orgUnit).values({ regionId: region, path: 'rc', code: 'rc-bu', displayName: 'RC', unitType: 'bu', isCostOwningUnit: true }).returning()
  unit = ou!.id
  const [p] = await t.db.insert(schema.project).values({ code: 'RC-1', codeHash: 'h-rc-1', displayName: 'Real one', type: 'billable', regionId: region, costOwningUnitId: unit }).returning()
  project = p!.id
  for (const k of ['payg', 'planned', 'both', 'free', 'seated', 'codex', 'gpt', 'gptfree', 'other', 'ann', 'ben', 'twoseats', 'freeunpriced', 'undated', 'norate', 'chat', 'mixed', 'unread', 'allread']) {
    const [tm] = await t.db.insert(schema.teammate).values({ entraOid: `oid-rc-${k}`, email: `${k}@rc.test`, regionId: region, orgUnitId: unit }).returning()
    who[k] = tm!.id
  }
  await t.client`UPDATE governance_cutover_state SET status = 'activated' WHERE id = 1`
  const [seatAccount] = await t.db.insert(schema.providerEnterprise).values({ provider: 'github', externalId: 'rc-ent', displayName: 'RC', billing: 'billed', flatSeatPriceUsd: '19' }).returning()
  seats = seatAccount!.id
  const [oa] = await t.db.insert(schema.providerEnterprise).values({ provider: 'openai', externalId: '9a1e0000-0000-4000-8000-000000000001', displayName: 'RC', billing: 'billed', openaiBillingPlan: 'enterprise-usd' }).returning()
  openai = oa!.id

  await used('payg', 'claude-code', '47')
  await billed('payg', '47')
  await used('planned', 'claude-code', '900')
  await plan('planned', 'claude-code', '200')
  await plan('planned', 'claude-chat', '55', monthBack(6), monthBack(3))
  await used('both', 'claude-code', '900')
  await billed('both', '47')
  await plan('both', 'claude-code', '200')
  await used('free', 'claude-code', '30')
  await billed('free', '30', true)
  const seat = (account: string, key: string, login: string, assigned: string | null = monthBack(6)) =>
    t.client`INSERT INTO copilot_seat_roster (provider_enterprise_id, github_login, license_org, teammate_id, seen_at, created_at)
      VALUES (${account}::uuid, ${login}, 'rc-org', ${who[key]!}::uuid, now(), ${assigned}::date)`
  await seat(seats, 'seated', 'rc-seated')
  const [priced, unpricedAccount, tracked] = await t.db.insert(schema.providerEnterprise).values([
    { provider: 'github', externalId: 'rc-priced', displayName: 'P', billing: 'billed', flatSeatPriceUsd: '19' },
    { provider: 'github', externalId: 'rc-unpriced', displayName: 'U', billing: 'billed' },
    { provider: 'github', externalId: 'rc-tracked', displayName: 'T', billing: 'tracked' },
  ]).returning()
  await seat(priced!.id, 'twoseats', 'rc-two-a')
  await seat(unpricedAccount!.id, 'twoseats', 'rc-two-b')
  await seat(tracked!.id, 'freeunpriced', 'rc-fu-a')
  await seat(unpricedAccount!.id, 'freeunpriced', 'rc-fu-b')
  await seat(priced!.id, 'undated', 'rc-undated', null)
  const [device] = await t.db.insert(schema.instanceAttestation).values({
    instanceId: '9a1e0000-0000-4000-8000-000000000900', principalOid: 'oid-rc-norate', teammateId: who.norate!, tool: 'codex',
    projectCodeHash: 'h-rc-norate', rawProjectCode: 'rc', sessionTokenHash: 'tok-rc-norate', tsStart: new Date('2026-01-01T00:00:00Z'),
    regionId: region, orgUnitId: unit, costOwningUnitId: unit,
  }).returning()
  await t.client`INSERT INTO attribution_record
      (instance_id, claude_session_id, teammate_id, project_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, token_type,
       tokens, cost_usd, project_basis, fidelity_tier, cost_basis, ts_event, source_run_id, metadata)
    VALUES (${device!.instanceId}::uuid, 'rc-norate', ${who.norate!}::uuid, ${project}::uuid, ${region}::uuid, ${unit}::uuid, ${unit}::uuid,
            'codex', 'mystery-model', 'input', 1000, 0, 'person-tag', 'tier-1', 'estimated', ${`${DAY}T12:00:00Z`}::timestamptz, gen_random_uuid(),
            '{"cost_availability":"rate-unavailable"}'::jsonb)`
  await used('chat', 'codex', '12')
  await t.client`INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
    VALUES (${openai}::uuid, 'u-chat', ${who.chat!}::uuid, true, now())`
  await t.client`INSERT INTO openai_workspace_bill_day (connection_id, usage_day, provider_user_id, billing_plan, total_cost_usd, codex_cost_usd, other_cost_usd, charged, pulled_at)
    VALUES (${openai}::uuid, ${DAY}::date, 'u-chat', 'enterprise-usd', 16, 9, 5, true, now())`
  await used('seated', 'copilot-cli', '80')
  await used('codex', 'codex', '12')
  for (const k of ['gpt', 'gptfree']) {
    await used(k, 'codex', '12')
    await t.client`INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
      VALUES (${openai}::uuid, ${`u-${k}`}, ${who[k]!}::uuid, true, now())`
    await t.client`INSERT INTO openai_workspace_bill_day (connection_id, usage_day, provider_user_id, billing_plan, total_cost_usd, codex_cost_usd, charged, pulled_at)
      VALUES (${openai}::uuid, ${DAY}::date, ${`u-${k}`}, 'enterprise-usd', 9, 9, ${k === 'gpt'}, now())`
  }
  await used('mixed', 'claude-code', '77')
  await billed('mixed', '47')
  await t.db.insert(schema.actualSpend).values({ teammateId: who.mixed!, date: `${LAST}-04`, tool: 'claude-code', inputTokens: 0n, outputTokens: 0n, costUsd: '30', source: 'anthropic-analytics-api', chargebackExempt: true, governanceVerdictSource: 'governance:tracked' })
  const END = `${monthBack(0)}`
  for (const [k, id, read] of [['unread', '9a1e0000-0000-4000-8000-000000000002', `[${DAY},${LAST}-04)`], ['allread', '9a1e0000-0000-4000-8000-000000000003', `[${LAST}-01,${END})`]] as const) {
    const [ws] = await t.db.insert(schema.providerEnterprise).values({ provider: 'openai', externalId: id, displayName: k, billing: 'billed', openaiBillingPlan: 'enterprise-usd' }).returning()
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'reconciled', openai_bill_due = ${`{[${LAST}-01,)}`}::datemultirange,
      openai_charged = ${`{[${LAST}-01,)}`}::datemultirange, openai_bill_read = ${`{${read}}`}::datemultirange WHERE id = ${ws!.id}::uuid`
    await used(k, 'codex', '12')
    await t.client`INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
      VALUES (${ws!.id}::uuid, ${`u-${k}`}, ${who[k]!}::uuid, true, now())`
    await t.client`INSERT INTO openai_workspace_bill_day (connection_id, usage_day, provider_user_id, billing_plan, total_cost_usd, codex_cost_usd, charged, pulled_at)
      VALUES (${ws!.id}::uuid, ${DAY}::date, ${`u-${k}`}, 'enterprise-usd', 9, 9, true, now())`
    await t.client`INSERT INTO openai_workspace_usage_day (connection_id, usage_day, billing_plan, pulled_at)
      VALUES (${ws!.id}::uuid, ${`${monthBack(3).slice(0, 7)}-02`}::date, 'enterprise-credits', now())`
  }
  await buildUsageRollup(t.db)
}, 300_000)
afterAll(async () => { if (t) await stopTestDb(t) }, 30_000)

describe('GET /api/v1/me/real-cost', () => {
  it('use billed as used is the default case: nothing differs', async () => {
    const r = await get('payg')
    expect(r).toMatchObject({ differs: false, total_usd: '47.00', charged_usd: '47.00', flat_usd: '0.00', at_least: false })
    expect(r.licences).toEqual([{ key: 'claude', label: 'Claude', how: 'Pay for what I use', full_price_usd: '47.00', cost_usd: '47.00', state: 'charged' }])
    expect(r.projects).toEqual([{ code: 'RC-1', name: 'Real one', usd: '47.00' }])
  })

  it('a flat plan costs its monthly price, and a plan revoked before the month costs nothing', async () => {
    const r = await get('planned')
    expect(r).toMatchObject({ differs: true, total_usd: '200.00', flat_usd: '200.00', charged_usd: '0.00' })
    expect(r.licences[0]).toMatchObject({ state: 'flat', full_price_usd: '900.00', cost_usd: '200.00', how: '$200 a month, whatever I use' })
    expect(r.projects).toEqual([])
  })

  it('a plan and billed use on one tool are one line, placed on no project', async () => {
    const r = await get('both')
    expect(r).toMatchObject({ total_usd: '247.00', flat_usd: '200.00', charged_usd: '47.00', projects: [] })
    expect(r.licences).toHaveLength(1)
    expect(r.licences[0]!.how).toBe('A $200 a month plan and $47 of use charged')
  })

  it('use on a free account costs nothing', async () => {
    const r = await get('free')
    expect(r).toMatchObject({ differs: true, total_usd: '0.00' })
    expect(r.licences[0]).toMatchObject({ state: 'free', cost_usd: '0.00', full_price_usd: '30.00' })
  })

  it('a seat costs its configured price only on an account that bills it, and the pool never', async () => {
    expect((await get('seated')).licences[0]).toMatchObject({ key: 'github-copilot', state: 'flat', cost_usd: '19.00', full_price_usd: '80.00' })
    await t.client`UPDATE provider_enterprise SET flat_seat_price_usd = NULL WHERE id = ${seats}::uuid`
    expect(await get('seated')).toMatchObject({ differs: false, at_least: true, total_usd: '0.00', licences: [{ state: 'unknown', how: 'Not known', cost_usd: null }] })
    await t.client`UPDATE provider_enterprise SET billing = 'tracked' WHERE id = ${seats}::uuid`
    expect((await get('seated')).licences[0]).toMatchObject({ state: 'free', cost_usd: '0.00' })
  })

  it('a seat with no configured price beside a priced or a free one makes the total "at least"', async () => {
    expect(await get('twoseats')).toMatchObject({ at_least: true, total_usd: '19.00', licences: [{ key: 'github-copilot', state: 'flat', cost_usd: '19.00' }] })
    expect(await get('freeunpriced')).toMatchObject({ at_least: true, total_usd: '0.00', licences: [{ state: 'free' }] })
  })

  it('a seat with no assignment date is not a known cost of a past month', async () => {
    expect(await get('undated')).toMatchObject({ at_least: true, total_usd: '0.00', licences: [{ state: 'unknown', cost_usd: null }] })
    expect(await get('undated', monthBack(0).slice(0, 7))).toMatchObject({ at_least: false, total_usd: '19.00' })
  })

  it('use that has no price yet, on no known licence, is not known and not an exact nothing', async () => {
    expect(await get('norate')).toMatchObject({ at_least: true, total_usd: '0.00', licences: [{ key: 'codex', state: 'unknown', cost_usd: null }] })
  })

  it('money OpenAI billed for another product counts, but is not called Codex and follows no Codex project', async () => {
    const r = await get('chat')
    expect(r).toMatchObject({ total_usd: '16.00', charged_usd: '16.00', at_least: false, differs: false, projects: [{ code: 'RC-1', usd: '9.00' }] })
    expect(r.licences.map((l) => [l.key, l.label, l.cost_usd])).toEqual([
      ['codex', 'OpenAI Codex', '9.00'],
      ['openai-other', 'OpenAI (other products)', '5.00'],
      ['openai-unsplit', 'OpenAI (product not given)', '2.00'],
    ])
  })

  it('a charged day whose bill was never read makes the total "at least", though the read days are priced', async () => {
    expect(await get('allread')).toMatchObject({ total_usd: '9.00', at_least: false })
    expect(await get('unread')).toMatchObject({ total_usd: '9.00', at_least: true })
  })

  it('use on a free account beside billed use makes the real cost differ from the full price', async () => {
    expect(await get('mixed')).toMatchObject({ differs: true, at_least: false, total_usd: '47.00', licences: [{ state: 'charged', cost_usd: '47.00', full_price_usd: '77.00' }] })
  })

  it('an unconfirmed plan is unknown and makes the total at least; a declared plan is flat', async () => {
    const r = await get('codex')
    expect(r).toMatchObject({ differs: true, at_least: true, total_usd: '0.00' })
    expect(r.licences[0]).toMatchObject({ key: 'codex', state: 'unknown', cost_usd: null })
    await plan('codex', 'codex', '20')
    expect(await get('codex')).toMatchObject({ at_least: false, total_usd: '20.00', licences: [{ key: 'codex', state: 'flat', cost_usd: '20.00', full_price_usd: '12.00' }] })
  })

  it('reads the person’s own OpenAI bill: charged lines cost, uncharged ones are free', async () => {
    expect(await get('gpt')).toMatchObject({ differs: false, total_usd: '9.00', projects: [{ code: 'RC-1', usd: '9.00' }] })
    expect((await get('gptfree')).licences[0]).toMatchObject({ state: 'free', cost_usd: '0.00' })
  })

  it('usage nothing is known about is not known, makes the total at least and alone shows nothing', async () => {
    await used('payg', 'copilot-cli', '10')
    await buildUsageRollup(t.db)
    const r = await get('payg')
    expect(r).toMatchObject({ differs: false, at_least: true, total_usd: '47.00' })
    expect(r.licences.map((l) => [l.key, l.state, l.cost_usd])).toEqual([['claude', 'charged', '47.00'], ['github-copilot', 'unknown', null]])
  })

  it('shows another person nothing, and refuses a month that has not started', async () => {
    expect(await get('other')).toMatchObject({ differs: false, total_usd: '0.00', licences: [] })
    await expect(get('payg', monthBack(-1).slice(0, 7))).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('what a person may read of their own, as a non-owner under row-level security', () => {
  const ADMIN_TABLES = ['copilot_seat_roster', 'openai_workspace_user', 'openai_workspace_usage_day', 'openai_workspace_bill_day'] as const

  it('no table behind it forces row security, which would leave the owner’s functions empty', async () => {
    const forced = await t.client`SELECT relname FROM pg_class WHERE relforcerowsecurity AND relname IN ${t.client([...ADMIN_TABLES, 'provider_enterprise'])}`
    expect([...forced]).toEqual([])
  })

  it('gives each person their own seat, bill lines and plan, and nobody’s when no one is signed in', async () => {
    for (const [k, price] of [['ann', 9], ['ben', 13]] as const) {
      await t.client`INSERT INTO copilot_seat_roster (provider_enterprise_id, github_login, license_org, teammate_id, seen_at)
        VALUES (${seats}::uuid, ${`rc-${k}`}, ${`org-${k}`}, ${who[k]!}::uuid, now())`
      await t.client`INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, last_seen_at)
        VALUES (${openai}::uuid, ${`u-${k}`}, ${who[k]!}::uuid, true, now())`
      await t.client`INSERT INTO openai_workspace_bill_day (connection_id, usage_day, provider_user_id, billing_plan, total_cost_usd, codex_cost_usd, charged, pulled_at)
        VALUES (${openai}::uuid, ${DAY}::date, ${`u-${k}`}, 'enterprise-usd', ${price}, ${price}, true, now())`
      await plan(k, 'claude-code', String(price * 10))
    }
    const ROLLBACK = new Error('rollback')
    const asApp = async <T>(signedIn: string, read: (tx: ReturnType<typeof drizzle>) => Promise<T>): Promise<T> => {
      let out: T
      await drizzle(t.client).transaction(async (inner) => {
        // why(rls): the OpenAI tables carry admin-only policies that no install has switched on yet; they are on here, as the rollout will have them.
        for (const table of ADMIN_TABLES) await inner.execute(sql.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`))
        await inner.execute(sql.raw('CREATE ROLE own_licence_probe NOLOGIN'))
        await inner.execute(sql.raw('GRANT USAGE ON SCHEMA public TO own_licence_probe; GRANT SELECT ON ALL TABLES IN SCHEMA public TO own_licence_probe'))
        await inner.execute(sql`SELECT set_config('app.user_role', 'developer', true), set_config('app.user_teammate_id', ${signedIn}, true)`)
        await inner.execute(sql.raw('SET LOCAL ROLE own_licence_probe'))
        out = await read(inner as unknown as ReturnType<typeof drizzle>)
        throw ROLLBACK
      }).catch((e) => { if (e !== ROLLBACK) throw e })
      return out!
    }
    const own = (q: SQL) => async (tx: ReturnType<typeof drizzle>) => [...(await tx.execute<Record<string, unknown>>(q))]
    const seatsQ = sql`SELECT license_org FROM my_copilot_seats()`
    const linesQ = sql`SELECT amount_usd::float AS usd FROM my_openai_bill_lines(${`${LAST}-01`}::date, ${DAY}::date + 1)`
    const plansQ = sql`SELECT billing_plan FROM my_openai_plans()`

    for (const table of ADMIN_TABLES) expect(await asApp(who.ann!, own(sql.raw(`SELECT 1 FROM ${table}`))), table).toEqual([])
    expect(await asApp(who.ann!, own(seatsQ))).toEqual([{ license_org: 'org-ann' }])
    expect(await asApp(who.ann!, own(linesQ))).toEqual([{ usd: 9 }])
    expect(await asApp(who.ann!, own(plansQ))).toEqual([{ billing_plan: 'enterprise-usd' }])
    const daysQ = sql`SELECT billing_plan FROM my_openai_other_plan_days()`
    expect(await asApp(who.unread!, own(daysQ))).toEqual([{ billing_plan: 'enterprise-credits' }])
    expect(await asApp(who.ann!, own(daysQ))).toEqual([])
    for (const q of [seatsQ, linesQ, plansQ, daysQ]) expect(await asApp('', own(q))).toEqual([])

    const cube = { tools: [], cells: [], projects: [], unpriced_tools: [] } as unknown as SpendCube
    const clock = resolveServerClock(new Date())
    for (const [k, price, total] of [['ann', 9, '99.00'], ['ben', 13, '143.00']] as const) {
      const r = await asApp(who[k]!, (tx) => buildRealCost(tx, { teammateId: who[k]!, clock, month: LAST, cube }))
      expect(r.total_usd, k).toBe(total)
      expect(r.charged_usd, k).toBe(`${price}.00`)
    }
  })
})
