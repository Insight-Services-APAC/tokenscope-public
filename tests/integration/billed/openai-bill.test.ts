// @vitest-environment node
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { createOpenAiShim } from '../../../tools/synthetic-openai-api/server.js'
import { usageRows } from '../../../tools/synthetic-openai-api/seed.js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { billExistsSql, spendBilled, type BillQuery } from '../../../server/usage/spend'
import { markDaysOnCredits, writeOpenAiBillDays } from '../../../server/reconciliation/openai/bill'
import { recordOpenAiBillDue, setOpenAiCharging } from '../../../server/reconciliation/openai/charging'
import { persistOpenAiWorkspaceSlice } from '../../../server/reconciliation/openai/workspace-slice'
import { runOpenAiWorkspaceSync } from '../../../server/workers/openai-workspace-sync'
import { drainBilledDirty, markBilledPlacementMoves } from '../../../server/billed/billed-unit-writer'
import { fetchFinanceBillCheck, fetchFinanceCous, financeLedgerToCsv } from '../../../server/reporting/finance'
import { buildSummary } from '../../../server/ai-budget/summary'
import { buildTools } from '../../../server/ai-budget/tools'
import { buildUnits } from '../../../server/ai-budget/units'
import { summaryToCsv, unitsToCsv } from '../../../server/ai-budget/csv'
import { claudePeopleActive } from '../../../server/ai-budget/usage-lane'
import { buildChart, loadForecastContext } from '../../../server/ai-budget/forecast-loader'
import { loadUnitForecast } from '../../../server/ai-budget/unit-forecast'
import { laterMonthBasis } from '../../../server/ai-budget/forecast'
import { loadUnitChanges as loadOpeningChanges } from '../../../server/ai-budget/unit-opening'
import { openaiUnread } from '../../../server/usage/spend/openai-unread'
import { openaiSettled } from '../../../server/billed/billed-settled'
import { closeReportingSnapshot, reportingSnapshotDelta } from '../../../server/governance/reporting-snapshot'
import { fetchFinanceChangedSinceRecorded } from '../../../server/reporting/finance-recorded'
import { teammateWindowChargeable } from '../../../server/usage/me-usage-window'
import { buildMeLensDisclosure, getMyChargeableMtd } from '../../../server/utils/me-lens'
import { computeUnhomedCauses } from '../../../server/usage/unhomed-causes'
import { removalConditions, removalWindow } from '../../../server/identity/personal-removal'
import { chargeToVendor } from '../../../shared/usage/vendor'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import acrossGet from '../../../server/api/v1/reports/region/index.get'
import regionTrendGet from '../../../server/api/v1/reports/region/trend.get'
import regionDriversGet from '../../../server/api/v1/reports/region/drivers.get'
import financeGet from '../../../server/api/v1/reports/finance/index.get'
import financeUnitGet from '../../../server/api/v1/reports/finance/[couId].get'
import unitGet from '../../../server/api/v1/reports/cost-centres/[ccId].get'
import reportingLinesGet from '../../../server/api/v1/reports/region/reporting-lines.get'
import teammatesGet from '../../../server/api/v1/admin/teammates.get'
import enterprisesGet from '../../../server/api/v1/admin/reconciliation/enterprises.get'
import decompositionGet from '../../../server/api/v1/admin/diagnostics/ab-decomposition.get'
import { fetchFinanceOpenAi } from '../../../server/reporting/finance-openai'
import { fetchBilledNotOnAProject } from '../../../server/reporting/project-chargeback'
import { computeAbDecomposition } from '../../../server/usage/ab-decomposition'

type Tx = PostgresJsDatabase<Record<string, unknown>>

const id = (n: number) => `9a1e0000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`
const region = id(1)
const unitA = id(2)
const unitB = id(3)
const ann = id(4)
const ben = id(5)
const ws1 = id(6)
const ws2 = id(7)
const wsSync = '9a1e0000-0000-4000-8000-000000000002'

let t: TestDb
let tx: Tx

beforeAll(async () => {
  t = await startTestDb()
  tx = t.db as unknown as Tx
  const c = t.client
  await c`INSERT INTO region (id, code, display_name) VALUES (${region}, 'oab', 'Example region')`
  await c`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit) VALUES
    (${unitA}, ${region}, 'oab_a', 'oab-a', 'Unit A', 'bu', true),
    (${unitB}, ${region}, 'oab_b', 'oab-b', 'Unit B', 'bu', true)`
  await c`INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id) VALUES
    (${ann}, ${randomUUID()}, 'enrolled@example.test', ${region}, ${unitA}),
    (${ben}, ${randomUUID()}, 'unenrolled@example.test', ${region}, ${unitB})`
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM provider_enterprise WHERE provider = 'openai'`
  await t.client`DELETE FROM billed_unit_daily`
  await t.client`DELETE FROM billed_unit_dirty`
  await t.client`DELETE FROM actual_spend`
  await t.client`UPDATE teammate SET org_unit_id = ${unitA} WHERE id = ${ann}`
})

async function connection(cid: string, opts: { plan?: string; externalId?: string; since?: string } = {}) {
  await t.client`INSERT INTO provider_enterprise
    (id, provider, external_id, display_name, reconciliation_mode, credential_secret_name, openai_billing_plan)
    VALUES (${cid}, 'openai', ${opts.externalId ?? randomUUID()}, 'Example workspace', 'reconciled', 'openai-test', ${opts.plan ?? 'enterprise-usd'})`
  await recordOpenAiBillDue(tx, cid, opts.since ?? '2026-01-01')
}

// why(invariant): what a save in the workspace's Edit dialog does on that day.
async function switchTo(cid: string, to: { plan?: string; mode?: string }, day: string) {
  await t.client`UPDATE provider_enterprise
    SET openai_billing_plan = COALESCE(${to.plan ?? null}, openai_billing_plan), reconciliation_mode = COALESCE(${to.mode ?? null}, reconciliation_mode)
    WHERE id = ${cid}`
  await recordOpenAiBillDue(tx, cid, day)
}

const onCredits = (cid: string, ...days: string[]) => t.client`
  INSERT INTO openai_workspace_usage_day (connection_id, usage_day, billing_plan, pulled_at)
  SELECT ${cid}::uuid, d::date, 'enterprise-credits', now() FROM unnest(${days}::text[]) AS d`

async function member(cid: string, user: string, teammate: string | null, conflict = false) {
  await t.client`INSERT INTO openai_workspace_user (connection_id, provider_user_id, teammate_id, active_member, identity_conflict, last_seen_at)
    VALUES (${cid}, ${user}, ${teammate}, true, ${conflict}, now())`
}

const secs = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000

function row(day: string, user: string | null, total: number | null, clients: Record<string, number | null> = {}, credits: number | null = null) {
  return {
    object: 'workspace.usage.result' as const,
    start_time: secs(day),
    end_time: secs(day) + 86_400,
    user_id: user,
    totals: { cost_usd: total, credits },
    clients: Object.entries(clients).map(([client_id, cost_usd]) => ({ client_id, cost_usd })),
  } as never
}

interface Day {
  total: number | null
  users?: Record<string, [number | null, Record<string, number | null>?]>
}

const readDays = (cid: string, from: string, to: string) => t.client`
  UPDATE provider_enterprise SET openai_bill_read = openai_bill_read + datemultirange(daterange(${from}::date, ${to}::date)) WHERE id = ${cid}`

// why(invariant): like the daily read, a write also reads the quiet days of its month up to the day of the read; `alone` reads the one day only.
async function write(cid: string, day: string, d: Day, opts: { at?: string; plan?: 'enterprise-usd' | 'enterprise-credits'; alone?: true } = {}) {
  const credits = opts.plan === 'enterprise-credits' ? 1 : null
  await tx.transaction(async (inner) => {
    await writeOpenAiBillDays(inner as never, {
      connectionId: cid,
      billingPlan: opts.plan ?? 'enterprise-usd',
      pulledAt: new Date(opts.at ?? '2026-12-20T00:00:00Z'),
      days: [day],
      userRows: Object.entries(d.users ?? {}).map(([u, [total, clients]]) => row(day, u, total, clients, credits)),
      workspaceRows: [row(day, null, d.total, {}, credits)],
    })
  })
  const [first, last] = [`${day.slice(0, 7)}-01`, (opts.at ?? '2026-12-20').slice(0, 10)]
  if (!opts.alone && opts.plan !== 'enterprise-credits' && first < last) await readDays(cid, first, last)
}

const YEAR = { from: '2026-01-01', to: '2028-01-01' }
// why(invariant): [day, held, product, person, amount or null, complete] for the OpenAI lines of a basis.
const brief = async (q: { basis?: 'billed' | 'charged'; held?: 'person' | 'unmatched' } = {}) =>
  [...(await tx.execute<Record<string, string | boolean | null>>(sql`
    SELECT period_date::text AS day, held, product, teammate_id::text AS person, amount_usd::text AS usd, complete
      FROM v_bill_line
     WHERE provider = 'openai' AND ${q.basis === 'charged' ? sql`in_charged` : sql`in_billed`} AND ${q.held ? sql`held = ${q.held}` : sql`TRUE`}
     ORDER BY period_date, held, product, teammate_id`))].map((r) => [r.day, r.held, r.product, r.person, r.usd === null ? null : Number(r.usd), r.complete])
const total = async (q: Partial<BillQuery> = {}) => (await spendBilled(tx, { basis: 'billed', window: YEAR, provider: 'openai', groupBy: ['provider'], ...q }))[0]

describe('the migration', () => {
  it('runs again without error and keeps the view', async () => {
    const body = await readFile('drizzle/migrations/0275_openai_workspace_bill.sql', 'utf8')
    await t.client.unsafe(body)
    await t.client.unsafe(body)
    const [v] = await t.client`SELECT COUNT(*)::int AS n FROM v_bill_line WHERE provider = 'openai'`
    expect(v!.n).toBe(0)
  })

  it('gives a workspace already on the dollar plan its due days from after its last day on another, or from the day it was added, once', async () => {
    const due = async (cid: string) => (await t.client`SELECT openai_bill_due::text AS days FROM provider_enterprise WHERE id = ${cid}`)[0]!.days
    await connection(ws1)
    await connection(ws2)
    await connection(wsSync, { plan: 'enterprise-credits' })
    await onCredits(ws2, '2026-11-03', '2026-11-08')
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{}', created_at = '2026-10-05T23:00:00Z' WHERE provider = 'openai'`
    const body = await readFile('drizzle/migrations/0275_openai_workspace_bill.sql', 'utf8')
    await t.client.unsafe(body)
    expect([await due(ws1), await due(ws2), await due(wsSync)]).toEqual(['{[2026-10-05,)}', '{[2026-11-09,)}', '{}'])
    await switchTo(ws1, { mode: 'indicative' }, '2026-12-01')
    await t.client.unsafe(body)
    expect(await due(ws1)).toBe('{[2026-10-05,2026-12-01)}')
  })

  it('allows charging only on the dollar plan', async () => {
    await connection(ws1, { plan: 'enterprise-credits' })
    await expect(t.client`UPDATE provider_enterprise SET billing = 'billed' WHERE id = ${ws1}`).rejects.toThrow(/openai_settings_chk/)
  })
})

describe('the lines of a day', () => {
  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await member(ws1, 'u-none', null)
  })

  it('worked example: at least $90 with no workspace total, $100 with $30 not matched', async () => {
    const users = { 'u-ann': [70, { CODEX_CLI: 70 }], 'u-none': [20, { CODEX_CLI: 20 }] } as Day['users']
    await write(ws1, '2026-12-01', { total: null, users })
    expect(await brief()).toEqual([
      ['2026-12-01', 'person', 'codex', ann, 70, true],
      ['2026-12-01', 'unmatched', 'openai-unmatched', null, 20, false],
    ])
    expect(await total()).toMatchObject({ usd: 90, complete: false })

    await write(ws1, '2026-12-01', { total: 100, users }, { at: '2026-12-21T00:00:00Z' })
    expect(await brief({ held: 'unmatched' })).toEqual([['2026-12-01', 'unmatched', 'openai-unmatched', null, 30, true]])
    expect(await total()).toMatchObject({ usd: 100, complete: true })
  })

  it('keeps a negative difference', async () => {
    await write(ws1, '2026-12-01', { total: 50, users: { 'u-ann': [70, { CODEX_CLI: 70 }] } })
    expect(await brief({ held: 'unmatched' })).toEqual([['2026-12-01', 'unmatched', 'openai-unmatched', null, -20, true]])
    expect((await total())!.usd).toBe(50)
  })

  it('shows what the products do not account for, and an unknown client as another product', async () => {
    await write(ws1, '2026-12-01', { total: 12, users: { 'u-ann': [12, { CODEX_CLI: 6, SOMETHING_NEW: 2 }] } })
    expect((await brief({ held: 'person' })).map((l) => [l[2], l[4]])).toEqual([
      ['codex', 6],
      ['openai-other', 2],
      ['openai-unsplit', 4],
    ])
    expect(chargeToVendor('openai-unsplit')).toBe('openai')
    expect(chargeToVendor('openai-unmatched')).toBe('openai')
  })

  it('a person part with no total is the sum of the priced products and never $0, and the day is still known as a whole', async () => {
    await write(ws1, '2026-12-01', { total: 10, users: { 'u-ann': [null, { CODEX_CLI: 4, CODEX_IDE: null }] } })
    expect(await brief()).toEqual([
      ['2026-12-01', 'person', 'codex', ann, 4, true],
      ['2026-12-01', 'unmatched', 'openai-unmatched', null, 6, true],
    ])
    expect(await total()).toMatchObject({ usd: 10, complete: true, unpriced: 0 })
    expect(await total({ held: 'person' })).toMatchObject({ usd: 4, complete: false, unpriced: 1 })
    expect(await total({ held: 'unmatched' })).toMatchObject({ usd: 6, complete: false, unpriced: -1 })
    await write(ws1, '2026-12-02', { total: null, users: { 'u-ann': [null] } })
    const unknown = (await brief()).filter((l) => l[0] === '2026-12-02')
    expect(unknown).toEqual([
      ['2026-12-02', 'person', 'openai-unsplit', ann, null, false],
      ['2026-12-02', 'unmatched', 'openai-unmatched', null, null, false],
    ])
  })

  it('counts unmatched, conflicted and deleted users as not matched, and moves the money when one is matched', async () => {
    await member(ws1, 'u-conflict', ben, true)
    await write(ws1, '2026-12-01', { total: 30, users: { 'u-none': [10], 'u-conflict': [15], 'u-gone': [5] } })
    expect(await brief()).toEqual([['2026-12-01', 'unmatched', 'openai-unmatched', null, 30, true]])

    await t.client`DELETE FROM billed_unit_dirty`
    await t.client`UPDATE openai_workspace_user SET teammate_id = ${ben} WHERE connection_id = ${ws1} AND provider_user_id = 'u-none'`
    expect([...(await t.client`SELECT to_char(month,'YYYY-MM-DD') AS m, scope FROM billed_unit_dirty`)]).toEqual([{ m: '2026-12-01', scope: 'bill' }])
    expect((await brief()).map((l) => [l[1], l[3], l[4]])).toEqual([
      ['person', ben, 10],
      ['unmatched', null, 20],
    ])
    expect((await spendBilled(tx, { basis: 'billed', window: YEAR, provider: 'openai', held: 'person', groupBy: ['unit'] }))[0]!.unitId).toBe(unitB)

    await t.client`UPDATE openai_workspace_user SET identity_conflict = true WHERE connection_id = ${ws1} AND provider_user_id = 'u-none'`
    expect((await brief()).map((l) => [l[1], l[4]])).toEqual([['unmatched', 30]])
  })

  it('adds two workspaces, each against its own total', async () => {
    await connection(ws2)
    await member(ws2, 'u-ben', ben)
    await write(ws1, '2026-12-01', { total: 100, users: { 'u-ann': [70] } })
    await write(ws2, '2026-12-01', { total: 40, users: { 'u-ben': [40] } })
    expect(await total()).toMatchObject({ usd: 140 })
    expect((await total({ held: 'unmatched' }))!.usd).toBe(30)
  })

  it('a credit plan is never a bill', async () => {
    await write(ws1, '2026-12-01', { total: 100, users: { 'u-ann': [70] } }, { plan: 'enterprise-credits' })
    expect(await brief()).toEqual([])
  })

  it('a day keeps the plan it was first read under, and a later read wins only when it is later', async () => {
    await write(ws1, '2026-12-01', { total: 10 })
    await write(ws1, '2026-12-01', { total: 99 }, { at: '2026-12-19T00:00:00Z' })
    expect((await total())!.usd).toBe(10)
    await write(ws1, '2026-12-01', { total: 99 }, { at: '2026-12-21T00:00:00Z', plan: 'enterprise-credits' })
    expect((await total())!.usd).toBe(10)
    await t.client`INSERT INTO openai_workspace_usage_day (connection_id, usage_day, billing_plan, pulled_at)
      VALUES (${ws1}, '2026-12-02', 'enterprise-credits', now())`
    await write(ws1, '2026-12-02', { total: 50 })
    expect((await total())!.usd).toBe(10)
  })

  // why(rls): the view runs as the reader, so what is charged narrows with the people they can see and what was billed does not.
  it('under row-level security, what was billed holds and charged person lines narrow; a unit read leaves out the unmatched line', async () => {
    await member(ws1, 'u-ben', ben)
    await write(ws1, '2026-12-01', { total: 100, users: { 'u-ann': [70], 'u-ben': [20] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-12-15T00:00:00Z'))
    expect((await total({ scope: { unitIds: [unitA] } }))!.usd).toBe(70)
    expect((await total({ held: 'person' }))!.usd).toBe(90)
    const ROLLBACK = new Error('rollback')
    let seen: unknown[] = []
    await tx.transaction(async (inner) => {
      await inner.execute(sql.raw(`CREATE ROLE openai_bill_probe NOLOGIN`))
      await inner.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO openai_bill_probe; GRANT SELECT ON ALL TABLES IN SCHEMA public TO openai_bill_probe`))
      await inner.execute(sql`SELECT set_config('app.user_role', 'developer', true), set_config('app.user_teammate_id', ${ann}, true)`)
      await inner.execute(sql.raw(`SET LOCAL ROLE openai_bill_probe`))
      seen = [...(await inner.execute(sql`
        SELECT SUM(amount_usd) FILTER (WHERE in_billed)::float AS billed,
               SUM(amount_usd) FILTER (WHERE in_charged AND held = 'person')::float AS charged
          FROM v_bill_line WHERE provider = 'openai'`))]
      throw ROLLBACK
    }).catch((e) => {
      if (e !== ROLLBACK) throw e
    })
    expect(seen).toEqual([{ billed: 100, charged: 70 }])
  })
})

describe('a read that returns only part of a day', () => {
  const day = '2026-12-01'
  const read = (part: { users?: Record<string, number>; workspace?: number | null }, at: string) =>
    tx.transaction((inner) =>
      writeOpenAiBillDays(inner as never, {
        connectionId: ws1,
        billingPlan: 'enterprise-usd',
        pulledAt: new Date(at),
        days: [day],
        userRows: Object.entries(part.users ?? {}).map(([u, v]) => row(day, u, v)),
        workspaceRows: part.workspace === undefined ? [] : [row(day, null, part.workspace)],
      }),
    )

  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await member(ws1, 'u-ben', ben)
    await write(ws1, day, { total: 100, users: { 'u-ann': [70], 'u-ben': [20] } })
  })

  it('people only: the stored workspace total stays', async () => {
    await read({ users: { 'u-ann': 75, 'u-ben': 20 } }, '2026-12-21T00:00:00Z')
    expect(await total()).toMatchObject({ usd: 100, complete: true })
    expect((await brief()).map((l) => [l[3], l[4]])).toEqual(expect.arrayContaining([[ann, 75], [ben, 20], [null, 5]]))
  })

  it('the workspace only: the stored people stay', async () => {
    await read({ workspace: 110 }, '2026-12-21T00:00:00Z')
    expect(await total()).toMatchObject({ usd: 110 })
    expect((await brief()).map((l) => [l[3], l[4]])).toEqual(expect.arrayContaining([[ann, 70], [ben, 20], [null, 20]]))
  })

  it('a person OpenAI leaves out after deleting them keeps their amount, and the bill does not drop', async () => {
    await read({ users: { 'u-ann': 70 }, workspace: 100 }, '2026-12-21T00:00:00Z')
    expect(await total()).toMatchObject({ usd: 100 })
    expect((await brief({ held: 'person' })).map((l) => [l[3], l[4]])).toEqual(expect.arrayContaining([[ann, 70], [ben, 20]]))
  })

  it('nothing returned at all: the day is unchanged', async () => {
    await read({}, '2026-12-21T00:00:00Z')
    expect(await total()).toMatchObject({ usd: 100 })
  })
})

describe('days the bill covers', () => {
  const window = { from: '2026-11-01', to: '2026-12-13' }
  const now = new Date('2026-12-12T02:00:00Z')

  it('a day counts once it was read after it ended, with an amount or none', async () => {
    await connection(ws1)
    await write(ws1, '2026-10-31', { total: null }, { at: '2026-11-05T00:00:00Z', alone: true })
    expect((await openaiSettled(tx, now, { from: '2026-10-01', to: '2026-12-13' })).completeDays).toEqual(['2026-10-31'])
    await readDays(ws1, '2026-11-01', '2026-12-12')
    const { completeDays } = await openaiSettled(tx, now, window)
    expect([completeDays[0], completeDays.at(-1), completeDays.length]).toEqual(['2026-11-01', '2026-12-11', 41])
  })

  it('a day read before it ended does not count; a workspace never read holds back nobody, one that stopped being read does', async () => {
    await connection(ws1)
    await write(ws1, '2026-12-05', { total: 4 }, { at: '2026-12-05T12:00:00Z', alone: true })
    expect((await openaiSettled(tx, now, window)).completeDays).toEqual([])
    await readDays(ws1, '2026-11-01', '2026-12-12')
    await connection(ws2)
    const through = async () => {
      const s = await openaiSettled(tx, now, window)
      return [s.completeDays.length, s.completeDays.at(-1), s.reading]
    }
    expect(await through()).toEqual([41, '2026-12-11', true])

    await write(ws2, '2026-12-05', { total: 4 }, { at: '2026-12-06T12:00:00Z', alone: true })
    expect(await through()).toEqual([35, '2026-12-05', true])
  })

  it('a workspace set to Local usage only keeps its days as final and holds nothing back', async () => {
    await connection(ws1)
    await readDays(ws1, '2026-11-01', '2026-12-12')
    await connection(ws2)
    await write(ws2, '2026-12-05', { total: 4 }, { at: '2026-12-06T12:00:00Z', alone: true })
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'indicative' WHERE id = ${ws2}`
    const s = await openaiSettled(tx, now, window)
    expect([s.completeDays.length, s.completeDays.at(-1), s.reading]).toEqual([41, '2026-12-11', true])

    await t.client`DELETE FROM provider_enterprise WHERE id = ${ws1}`
    expect(await openaiSettled(tx, now, window)).toMatchObject({ completeDays: ['2026-12-05'], reading: false })
  })
})

describe('a workspace that was on credits for a while', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const window = { from: '2026-11-01', to: '2026-12-22' }

  beforeEach(async () => {
    await connection(ws2)
    await member(ws2, 'u-ben', ben)
    await readDays(ws2, '2026-11-01', '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-usd' }, '2026-12-05')
    await readDays(ws2, '2026-12-05', '2026-12-22')
  })

  it('from before its switches were kept, those days are neither due nor unread once an earlier dollar day is read', async () => {
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-12-05,)}' WHERE id = ${ws2}`
    await onCredits(ws2, '2026-11-20', '2026-12-04')
    expect(await openaiUnread(tx, { ...window, today: '2026-12-22' }, null)).toBeNull()
    expect((await openaiSettled(tx, now, window)).runDays).toHaveLength(49)
  })

  it('does not hold back the days another workspace read meanwhile', async () => {
    await connection(ws1)
    await readDays(ws1, '2026-11-01', '2026-12-22')
    const s = await openaiSettled(tx, now, window)
    expect([s.completeDays.length, s.settledThrough]).toEqual([51, '2026-12-19'])
  })

  it('on its own, does not break the settled run, and those days are no days of its bill', async () => {
    const s = await openaiSettled(tx, now, window)
    expect([s.runDays.length, s.runDays.at(-1)]).toEqual([49, '2026-12-19'])
    expect(s.completeDays).not.toContain('2026-11-30')
    expect(s.coveredDays).toContain('2026-11-30')
    expect(s.settledThrough).toBe('2026-11-19')

    await write(ws2, '2026-12-10', { total: 6, users: { 'u-ben': [6] } }, { alone: true })
    await drainBilledDirty(tx, 'bill')
    const unit = await loadUnitForecast(tx, { unitId: unitB, clock: { now: now.toISOString(), today: '2026-12-22' } as never })
    expect(unit.month.settledThrough).toBe('2026-12-19')
    expect(unit.incomplete.map((i) => i.reason).join(' ')).not.toContain('coverage has a gap')
  })
})

describe('the forecast around a change of plan', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const clock = { now: now.toISOString(), today: '2026-12-22' } as never
  const tenADay = async (from: number, to: number) => {
    for (let d = from; d <= to; d++) {
      await write(ws2, `2026-12-${String(d).padStart(2, '0')}`, { total: 10, users: { 'u-ben': [10] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    }
    await drainBilledDirty(tx, 'bill')
  }
  const forecasts = async () => {
    const ctx = await loadForecastContext(tx, { now, year: 2026, microsoftOn: false })
    const unit = await loadUnitForecast(tx, { unitId: unitB, clock })
    return { ctx, run: ctx.runs.find((r) => r.tool === 'openai')!, unit }
  }
  const december = (run: { forecast: { months: { month: string; metered_usd: number }[] } }) => run.forecast.months.find((m) => m.month === '2026-12')!.metered_usd

  beforeEach(async () => {
    await connection(ws2)
    await member(ws2, 'u-ben', ben)
  })

  it('leaves days on credits out: no gap, no average spend for them, and the chart draws them settled', async () => {
    await readDays(ws2, '2026-11-01', '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-usd' }, '2026-12-05')
    await readDays(ws2, '2026-12-05', '2026-12-22')
    await tenADay(5, 19)
    const { ctx, run, unit } = await forecasts()
    expect(december(run)).toBe(150 + 10 * (31 - 15 - 4))
    expect(run.forecast.incomplete).toEqual([])
    expect(run.gapsOnlyAdd).toBe(true)
    const chart = buildChart({ ...ctx, runs: [run] }, Array(12).fill(null)).days
    expect(['2026-11-25', '2026-12-04', '2026-12-19', '2026-12-20'].map((d) => chart.find((c) => c.day === d)!.settled)).toEqual([true, true, true, false])
    expect(unit.month.forecastUsd).toBe(270)
    expect(unit.incomplete).toEqual([])
  })

  it('does the same for a workspace that was on credits from the start', async () => {
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-12-05,)}' WHERE id = ${ws2}`
    await onCredits(ws2, '2026-11-20', '2026-12-04')
    await readDays(ws2, '2026-12-05', '2026-12-22')
    await tenADay(5, 19)
    const { run, unit } = await forecasts()
    expect(december(run)).toBe(270)
    expect(run.forecast.incomplete).toEqual([])
    expect(unit.month.forecastUsd).toBe(270)
    expect(unit.incomplete).toEqual([])
  })

  it('leaves days on credits out of a later month\'s average also when they lie before the window the days are read from', async () => {
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-09-21,)}' WHERE id = ${ws2}`
    await onCredits(ws2, '2026-08-01', '2026-09-20')
    await readDays(ws2, '2026-09-21', '2026-12-22')
    for (let d = Date.UTC(2026, 8, 21); d < Date.UTC(2026, 11, 1); d += 86_400_000) {
      await write(ws2, new Date(d).toISOString().slice(0, 10), { total: 10, users: { 'u-ben': [10] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    }
    await tenADay(1, 19)
    const s = await openaiSettled(tx, now, { from: '2026-09-21', to: '2026-12-22', billFrom: '2026-09-01' })
    expect(s.noBillDays).toHaveLength(20)
    expect(s.runDays[0]).toBe('2026-09-21')
    const { run, unit } = await forecasts()
    expect(laterMonthBasis(run.monthBills, '2026-12', run.noBillDays).laterMean).toBeCloseTo((300 + 310 + 300) / 3, 6)
    expect(unit.months.next[0]!.baseForecastUsd!).toBeCloseTo((300 + 310 + 300) / 3, 0)
  })

  it('takes no month into an average that a workspace which left the dollar plan was not read for in full', async () => {
    await connection(ws1)
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-11-01,2026-11-21)}', openai_billing_plan = 'enterprise-credits' WHERE id = ${ws1}`
    await readDays(ws1, '2026-11-01', '2026-11-18')
    await readDays(ws2, '2026-11-01', '2026-12-22')
    await write(ws2, '2026-11-10', { total: 300, users: { 'u-ben': [300] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    await tenADay(1, 19)
    const { run } = await forecasts()
    expect(run.monthBills.get('2026-11')).toMatchObject({ meteredUsd: 300, complete: false })
    await readDays(ws1, '2026-11-18', '2026-11-21')
    expect((await forecasts()).run.monthBills.get('2026-11')).toMatchObject({ complete: true })
  })

  it('takes no month into an average that was read from its middle on, and takes one whose first days were on credits over the rest', async () => {
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-12-01,)}' WHERE id = ${ws2}`
    await readDays(ws2, '2026-11-15', '2026-12-22')
    for (let d = 15; d <= 30; d++) await write(ws2, `2026-11-${d}`, { total: 100, users: { 'u-ben': [100] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    for (let d = 1; d <= 19; d++) await write(ws2, `2026-12-${String(d).padStart(2, '0')}`, { total: 100, users: { 'u-ben': [100] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    await drainBilledDirty(tx, 'bill')
    expect((await forecasts()).run.monthBills.get('2026-11')).toMatchObject({ meteredUsd: 1600, complete: false })

    await tx.transaction((inner) => markDaysOnCredits(inner as never, ws2, Array.from({ length: 14 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`)))
    const { ctx, run, unit } = await forecasts()
    expect(run.monthBills.get('2026-11')).toMatchObject({ meteredUsd: 1600, complete: true })
    expect(laterMonthBasis(run.monthBills, '2026-12', run.noBillDays).laterMean).toBeCloseTo(3000, 6)
    expect(unit.months.next[0]!.baseForecastUsd!).toBeCloseTo(3000, 0)
    expect(ctx.drivers.filter((d) => d.tool === 'openai')).toEqual([])
    expect(await openaiUnread(tx, { from: '2026-11-01', to: '2027-01-01', today: '2026-12-22' }, null)).toBeNull()
  })

  it('a day a workspace never read is due for is a gap, also when the other one was on credits', async () => {
    await readDays(ws2, '2026-11-01', '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2026-11-20')
    await switchTo(ws2, { plan: 'enterprise-usd' }, '2026-12-05')
    await readDays(ws2, '2026-12-05', '2026-12-22')
    await tenADay(5, 19)
    await connection(ws1)
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-12-03,)}' WHERE id = ${ws1}`
    const { run } = await forecasts()
    expect(run.unread?.missedDays).toContain('2026-12-04')
    expect(december(run)).toBe(150 + 10 * (31 - 15 - 2))
    expect(run.forecast.incomplete.join(' ')).toContain('2 days of 2026-12')
  })

  it('compares two months, and draws the line to the month end, over the days with a dollar bill only', async () => {
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2026-11-01')
    await t.client`UPDATE provider_enterprise SET openai_bill_due = '{[2026-10-01,2026-11-01)}' WHERE id = ${ws2}`
    await readDays(ws2, '2026-10-01', '2026-11-01')
    await switchTo(ws2, { plan: 'enterprise-usd' }, '2026-11-21')
    await readDays(ws2, '2026-11-21', '2026-12-10')
    for (let d = 21; d <= 30; d++) await write(ws2, `2026-11-${d}`, { total: 10, users: { 'u-ben': [10] } }, { at: '2026-12-22T00:00:00Z', alone: true })
    await tenADay(1, 9)
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2026-12-10')
    await switchTo(ws2, { plan: 'enterprise-usd' }, '2026-12-20')
    const { ctx, run } = await forecasts()
    expect(december(run)).toBe(90 + 10 * 12)
    const line = buildChart({ ...ctx, runs: [run] }, Array(12).fill(null)).forecast.find((f) => f.tool === 'openai')!
    expect(line.points.at(-1)!.cumulative_usd).toBe(run.forecast.year_usd)
    expect(ctx.drivers.filter((d) => d.tool === 'openai')).toEqual([])
  })

  it.each([{ plan: 'enterprise-credits' }, { mode: 'indicative' }])('forecasts nothing after the last workspace left the dollar bill (%o)', async (to) => {
    await readDays(ws2, '2026-12-01', '2026-12-20')
    await tenADay(1, 19)
    await switchTo(ws2, to, '2026-12-20')
    const { ctx, run, unit } = await forecasts()
    expect(run.forecast).toMatchObject({ status: 'forecast', year_usd: 190, incomplete: [] })
    expect(run.gapsOnlyAdd).toBe(true)
    expect(ctx.drivers.filter((d) => d.tool === 'openai')).toEqual([])
    expect(unit.month.forecastUsd).toBe(190)
    expect(unit.months.next.map((m) => m.baseForecastUsd)).toEqual([0, 0, 0, 0])
  })
})

describe('the first credits read after a switch', () => {
  const day = (d: string, dollars: number | null, credits: number | null) => row(d, null, dollars, {}, credits)
  const state = async () => (await t.client`SELECT openai_bill_read::text AS read, openai_bill_due::text AS due FROM provider_enterprise WHERE id = ${ws1}`)[0]
  const creditsRead = (at: string, days: string[], workspaceRows: ReturnType<typeof day>[]) =>
    tx.transaction((inner) => writeOpenAiBillDays(inner as never, {
      connectionId: ws1, billingPlan: 'enterprise-credits', pulledAt: new Date(at), days, userRows: [], workspaceRows,
    }))
  const lastDays = ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']

  beforeEach(async () => {
    await connection(ws1, { since: '2026-12-01' })
    await readDays(ws1, '2026-12-01', '2026-12-19')
    await setOpenAiCharging(tx, ws1, true, new Date('2026-12-01T00:00:00Z'))
    await setOpenAiCharging(tx, ws1, false, new Date('2026-12-22T09:00:00Z'), { leavesDollars: true })
    await switchTo(ws1, { plan: 'enterprise-credits' }, '2026-12-22')
  })

  it('stores a last day OpenAI priced only in dollars as a charged dollar day, and the days it answered for as read', async () => {
    await creditsRead('2026-12-23T01:00:00Z', lastDays, [day('2026-12-20', 0, null), day('2026-12-21', 100, null), day('2026-12-22', null, 40)])
    expect(await brief({ basis: 'charged' })).toEqual([['2026-12-21', 'unmatched', 'openai-unmatched', null, 100, true]])
    expect(await state()).toEqual({ read: '{[2026-12-01,2026-12-22)}', due: '{[2026-12-01,2026-12-22)}' })
    await creditsRead('2026-12-24T01:00:00Z', ['2026-12-21'], [day('2026-12-21', 110, null)])
    expect((await total())!.usd).toBe(110)
  })

  it('leaves a day priced in both, or in neither, unread, and drops one priced only in credits from the days due', async () => {
    await creditsRead('2026-12-23T01:00:00Z', lastDays, [day('2026-12-19', 5, 5), day('2026-12-20', null, null), day('2026-12-21', null, 40)])
    expect(await brief()).toEqual([])
    expect(await state()).toEqual({ read: '{[2026-12-01,2026-12-19)}', due: '{[2026-12-01,2026-12-21)}' })
    const unread = await openaiUnread(tx, { from: '2026-12-01', to: '2027-01-01', today: '2026-12-30' }, null)
    expect(unread?.missedDays).toEqual(['2026-12-19', '2026-12-20'])
  })
})

describe('a dollar read that reaches back to days on credits', () => {
  const day = (d: string, dollars: number | null, credits: number | null) => row(d, null, dollars, {}, credits)
  const state = async () => (await t.client`SELECT openai_bill_read::text AS read, openai_bill_due::text AS due, openai_on_credits::text AS credits FROM provider_enterprise WHERE id = ${ws1}`)[0]
  const week = ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']
  const readWeek = (workspaceRows: ReturnType<typeof day>[], at = '2026-12-15T01:00:00Z') =>
    tx.transaction((inner) => writeOpenAiBillDays(inner as never, {
      connectionId: ws1, billingPlan: 'enterprise-usd', pulledAt: new Date(at), days: week, userRows: [], workspaceRows,
    }))

  it('takes the days priced only in credits, and the quiet one before them, as days with no dollar bill', async () => {
    await connection(ws1, { since: '2026-12-15' })
    await readWeek([day('2026-12-07', null, 9), day('2026-12-08', null, 9), day('2026-12-09', 0, 9), day('2026-12-10', 5, null), day('2026-12-12', 6, null)])
    expect(await state()).toEqual({ read: '{[2026-12-10,2026-12-13)}', due: '{[2026-12-15,)}', credits: '{[2026-12-06,2026-12-10)}' })
    expect((await brief()).map((r) => r[0])).toEqual(['2026-12-10', '2026-12-12'])
    const s = await openaiSettled(tx, new Date('2026-12-22T00:00:00Z'), { from: '2026-12-01', to: '2026-12-22' })
    expect([s.noBillDays[0], s.noBillDays.at(-1)]).toEqual(['2026-12-01', '2026-12-09'])

    await readWeek([day('2026-12-08', 3, null), day('2026-12-10', 5, null)], '2026-12-16T01:00:00Z')
    expect(await state()).toMatchObject({ read: '{[2026-12-08,2026-12-09),[2026-12-10,2026-12-13)}', credits: '{[2026-12-06,2026-12-08),[2026-12-09,2026-12-10)}' })
  })

  it('leaves a day with an amount, or with no price at all, a dollar day', async () => {
    await connection(ws1, { since: '2026-12-01' })
    await readWeek([day('2026-12-07', 5, null)])
    await readWeek([day('2026-12-07', null, 9), day('2026-12-10', null, null)], '2026-12-16T01:00:00Z')
    expect(await state()).toMatchObject({ read: '{[2026-12-06,2026-12-13)}', due: '{[2026-12-01,)}', credits: '{}' })
  })
})

describe('days the bill was never read for', () => {
  const today = '2027-03-21'
  const now = new Date(`${today}T00:00:00Z`)
  const month = (m: string, next: string) => ({ startIso: `${m}-01T00:00:00.000Z`, endIso: `${next}-01T00:00:00.000Z` }) as never
  const january = month('2027-01', '2027-02')
  const march = month('2027-03', '2027-04')
  const finance = async (w: never) => (await fetchFinanceBillCheck(tx, w, { today })).openai
  const units = async (audience: object, m: string | null = null) =>
    (await buildUnits(tx as never, {
      now, year: 2027, month: m, unit: null, audience: { grants: {}, ...audience } as never, copilotMode: 'pool-utilisation',
      microsoftOn: false, people: { limit: 10, cursor: null, q: null },
    })).body
  const usedCodex = (day: string) => t.client`
    INSERT INTO usage_unit_daily (day, tool, region_id, cost_owning_unit_id, usage_provenance, basis, cost_usd, tokens, record_count)
    VALUES (${day}, 'codex', ${region}, ${unitB}, 'otel', 'own-tag', 300, 10, 1)`

  // why(invariant): the key broke on 10 January and was fixed in March, when only February and March could be read again; February's reads failed.
  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2027-01-05', { total: 4, users: { 'u-ann': [4] } }, { at: '2027-01-10T01:00:00Z' })
    await write(ws1, '2027-03-10', { total: 6, users: { 'u-ann': [6] } }, { at: '2027-03-21T00:00:00Z' })
    await drainBilledDirty(tx, 'bill')
  })
  afterEach(async () => {
    await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${ben}::uuid`
    await t.client`DELETE FROM usage_unit_daily WHERE cost_owning_unit_id = ${unitB}::uuid`
  })

  it('Finance says at least and names them, and a month with quiet days that were read is complete', async () => {
    const jan = await finance(january)
    expect(jan).toMatchObject({ readUsd: 4, readComplete: false, chargedUsd: 0, chargedComplete: true })
    expect([jan!.unreadDays![0], jan!.unreadDays!.at(-1), jan!.unreadDays!.length]).toEqual(['2027-01-10', '2027-01-31', 22])
    const february = await finance(month('2027-02', '2027-03'))
    expect(february).toMatchObject({ readUsd: null, readComplete: false, chargedUsd: 0, chargedComplete: true })
    expect(february!.unreadDays).toHaveLength(28)
    expect(await finance(march)).toEqual({ readUsd: 6, readComplete: true, chargedUsd: 0, chargedComplete: true })
    await setOpenAiCharging(tx, ws1, true, new Date('2027-01-02T00:00:00Z'))
    const check = await fetchFinanceBillCheck(tx, january, { today })
    expect(check.openai).toMatchObject({ chargedUsd: 4, chargedComplete: false })
    const csv = financeLedgerToCsv([], { month: '2027-01', asOfDate: null, anthropicState: '', githubState: '', check } as never)
    expect(csv).toContain('charged=at least 4.00 · days not read in full=2027-01-10 2027-01-11')
  })

  it('the AI budget marks each such month, with one note and one line in the export', async () => {
    const s = await buildSummary(tx, { now, year: 2027, microsoftOn: false, selectedTool: null })
    expect(s.months[0]).toMatchObject({ openai_usd: 4, spent_usd: 4, spend_incomplete: true })
    expect(s.months[1]).toMatchObject({ openai_usd: null, spent_usd: null, spend_incomplete: true })
    expect(s.months[2]).toMatchObject({ openai_usd: 6 })
    expect(s.months[2]).not.toHaveProperty('spend_incomplete')
    expect(s).toMatchObject({ openai_missed_months: ['2027-01', '2027-02'], spent: { billed_usd: 10, spend_incomplete: true } })
    expect(s).not.toHaveProperty('openai_bill_from')
    expect(s.incomplete).toContain("OpenAI's bill was not read in full for 22 days in January 2027 and 28 days in February 2027, so what is missing is not known.")
    const csv = summaryToCsv(s)
    expect(csv).toContain("# OpenAI's bill was not read in full in 2027-01, 2027-02")
    expect(csv).not.toContain('OpenAI gave no price')
  })

  it('By unit marks the unit that used Codex then, for an Admin and for its owner, and puts the rest on no unit', async () => {
    await usedCodex('2027-01-20')
    const all = await units({ kind: 'all' }, '2027-01')
    expect(all.units.find((u) => u.unit_id === unitB)).toMatchObject({ billed_usd: null, spend_incomplete: true })
    expect(all.units.find((u) => u.unit_id === unitA)).toMatchObject({ billed_usd: 4 })
    expect(all.units.find((u) => u.unit_id === unitA)).not.toHaveProperty('spend_incomplete')
    expect(all.unallocated?.find((l) => l.tool === 'openai')).toMatchObject({ usd: null, spend_incomplete: true })
    expect(all.totals).toMatchObject({ billed_usd: 4, spend_incomplete: true })
    expect(unitsToCsv(all)).toMatch(/Unit B,OpenAI Codex,billed-homed,,0\.00,false,false,false,/)

    const owner = await units({ kind: 'owner', unitIds: [unitB] })
    expect(owner.units.find((u) => u.unit_id === unitB)).toMatchObject({ billed_usd: null, spend_incomplete: true })
    const note = "OpenAI's bill was not read in full for 22 days in January 2027 and 28 days in February 2027, so what is missing is not known."
    expect(owner.incomplete).toContain(note)
    const other = await units({ kind: 'owner', unitIds: [unitA] })
    expect(other.incomplete).toContain(note)
    expect(other.units[0]).toMatchObject({ billed_usd: 10 })
    expect(other.units[0]).not.toHaveProperty('spend_incomplete')

    const f = await loadUnitForecast(tx, { unitId: unitB, clock: { now: now.toISOString(), today } as never })
    expect(f.months.past.find((m) => m.month === '2027-01')).toMatchObject({ actualUsd: null, spendIncomplete: true })
  })

  it('Finance says $0 for a month read in full with nothing in it, and not while a workspace or a day is unread', async () => {
    await t.client`DELETE FROM openai_workspace_bill_day`
    await usedCodex('2027-01-20')
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2027-01-20'::date, tm.id, tm.region_id, tm.org_unit_id, ${unitB}::uuid, 'codex', 'gpt-example', 'otel', 'own-tag', 300, 10, 1
        FROM teammate tm WHERE tm.id = ${ben}::uuid`
    const panel = async () => {
      const check = await fetchFinanceBillCheck(tx, january, { today })
      return fetchFinanceOpenAi(tx, january, check, { copilotChargeback: true, today })
    }
    expect(await panel()).toMatchObject({ state: 'read' })
    await readDays(ws1, '2027-01-10', '2027-03-01')
    expect(await panel()).toMatchObject({ state: 'no-bill', readEmpty: true })
    await switchTo(ws1, { plan: 'enterprise-credits' }, '2027-03-01')
    await connection(randomUUID(), { since: '2027-03-01' })
    expect(await panel()).toMatchObject({ state: 'no-bill', plan: 'dollars', readEmpty: true })
    await connection(ws2, { since: '2027-01-15' })
    expect(await panel()).toMatchObject({ state: 'read' })
  })

  it('a second workspace that was never read counts from the day it was added until the day it is set to Local usage only', async () => {
    await connection(ws2, { since: '2027-03-05' })
    const mar = await finance(march)
    expect(mar).toMatchObject({ readUsd: 6, readComplete: false })
    expect([mar!.unreadDays![0], mar!.unreadDays!.at(-1)]).toEqual(['2027-03-05', '2027-03-18'])
    await switchTo(ws2, { mode: 'indicative' }, '2027-03-12')
    const after = await finance(march)
    expect(after!.readComplete).toBe(false)
    expect([after!.unreadDays![0], after!.unreadDays!.at(-1)]).toEqual(['2027-03-05', '2027-03-11'])
    await t.client`DELETE FROM provider_enterprise WHERE id = ${ws2}`
    expect((await finance(march))!.readComplete).toBe(true)
  })

  it('the days between the last read and a switch stay unread, for the workspace and for the unit that used Codex, and none from the day of the switch', async () => {
    for (const day of ['2027-04-12', '2027-04-25']) await usedCodex(day)
    const april = () => openaiUnread(tx, { from: '2027-04-01', to: '2027-05-01', today: '2027-05-10' }, null)
    expect((await april())?.missedDays).toHaveLength(30)
    for (const to of [{ plan: 'enterprise-credits' }, { mode: 'indicative' }]) {
      await switchTo(ws1, to, '2027-04-20')
      const unread = await april()
      expect([unread?.missedDays[0], unread?.missedDays.at(-1), unread?.missedDays.length]).toEqual(['2027-04-01', '2027-04-19', 19])
      expect([...unread!.units].sort()).toEqual([null, unitB].sort())
      const own = await openaiUnread(tx, { from: '2027-04-01', to: '2027-05-01', today: '2027-05-10' }, [unitB])
      expect(own?.missedDays).toEqual(['2027-04-12'])
      await switchTo(ws1, { plan: 'enterprise-usd', mode: 'reconciled' }, '2027-04-20')
    }
  })

  it('a charged month with a broken key still says at least, with its days, after the workspace is switched to credits', async () => {
    await setOpenAiCharging(tx, ws1, true, new Date('2027-01-02T00:00:00Z'))
    const at = (day: string) => fetchFinanceBillCheck(tx, month('2027-04', '2027-05'), { today: day })
    const before = (await at('2027-04-22')).openai
    expect(before).toMatchObject({ chargedUsd: null, chargedComplete: false })
    expect(before!.unreadDays!.at(-1)).toBe('2027-04-19')
    await setOpenAiCharging(tx, ws1, false, new Date('2027-04-22T09:00:00Z'), { leavesDollars: true })
    await switchTo(ws1, { plan: 'enterprise-credits' }, '2027-04-22')
    const after = (await at('2027-04-30')).openai
    expect(after).toMatchObject({ chargedUsd: null, chargedComplete: false })
    expect([after!.unreadDays!.at(-1), after!.unreadDays!.length]).toEqual(['2027-04-21', 21])
  })

  it('leaves out every day from a switch to credits to the switch back, used or not, and the days before the first dollar day when credits came first', async () => {
    await usedCodex('2027-01-20')
    await switchTo(ws1, { plan: 'enterprise-credits' }, '2027-01-12')
    await switchTo(ws1, { plan: 'enterprise-usd' }, '2027-02-21')
    const missed = async () => (await openaiUnread(tx, { from: '2026-12-01', to: '2027-03-01', today }, null))?.missedDays
    expect(await missed()).toEqual(['2027-01-10', '2027-01-11', ...Array.from({ length: 8 }, (_, i) => `2027-02-${21 + i}`)])

    await t.client`DELETE FROM provider_enterprise WHERE id = ${ws1}`
    await connection(ws1, { since: '2027-01-01' })
    await readDays(ws1, '2027-01-01', '2027-03-21')
    await usedCodex('2026-12-15')
    const before = async () => (await openaiUnread(tx, { from: '2026-12-01', to: '2027-01-01', today }, null))?.readFrom ?? null
    expect(await before()).toBe('2027-01')
    await onCredits(ws1, '2026-12-01')
    expect(await before()).toBeNull()
  })

  it('counts a unit that used Codex in a gap of one workspace while another was on credits', async () => {
    await connection(ws2)
    await readDays(ws2, '2027-01-01', '2027-01-02')
    await switchTo(ws2, { plan: 'enterprise-credits' }, '2027-01-02')
    await usedCodex('2027-01-20')
    const unread = await openaiUnread(tx, { from: '2027-01-01', to: '2027-02-01', today }, null)
    expect(unread?.missedDays).toHaveLength(22)
    expect([...unread!.units].sort()).toEqual([null, unitB].sort())
  })

  it('a year in which nothing was read yet is unknown on the overview, not a whole total without OpenAI', async () => {
    const at = { now: new Date('2028-01-12T00:00:00Z'), year: 2028, microsoftOn: false, selectedTool: null }
    const s = await buildSummary(tx, at)
    expect(s.codex).toBeNull()
    expect(s.spent).toMatchObject({ billed_usd: null, spend_incomplete: true })
    expect(s.spent.by_tool.find((b) => b.tool === 'openai')).toMatchObject({ usd: null, spend_incomplete: true })
    expect(s.months[0]).toMatchObject({ openai_usd: null, spend_incomplete: true })
    expect(s.incomplete).toContain("OpenAI's bill was not read in full for 9 days in January 2028, so what is missing is not known.")
  })

  it('the project cost feed says unknown for a charged month nobody read, and at least for one read in part', async () => {
    const feed = (w: never) => fetchBilledNotOnAProject(tx, [region], w, { githubChargeback: false, today })
    const february = month('2027-02', '2027-03')
    expect(await feed(february)).not.toHaveProperty('openai')
    await setOpenAiCharging(tx, ws1, true, new Date('2027-01-02T00:00:00Z'))
    expect((await feed(february)).openai).toEqual({ usd: null, complete: false })
    expect((await feed(january)).openai).toEqual({ usd: 4, complete: false })
    expect((await feed(march)).openai).toEqual({ usd: 6, complete: true })
  })

  it('reading them later, even with nothing in them, makes the month complete', async () => {
    const days = Array.from({ length: 22 }, (_, i) => `2027-01-${i + 10}`)
    await tx.transaction(async (inner) => {
      await writeOpenAiBillDays(inner as never, { connectionId: ws1, billingPlan: 'enterprise-usd', pulledAt: now, days, userRows: [], workspaceRows: [] })
    })
    expect(await finance(january)).toEqual({ readUsd: 4, readComplete: true, chargedUsd: 0, chargedComplete: true })
  })
})

describe('charging', () => {
  const charged = () => brief({ basis: 'charged' })
  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
  })

  it('charges from the first day of the month it is turned on, and keeps earlier months when turned off', async () => {
    await write(ws1, '2026-11-30', { total: 5, users: { 'u-ann': [5] } })
    await write(ws1, '2026-12-01', { total: 8, users: { 'u-ann': [6] } })
    expect(await charged()).toEqual([])

    expect(await setOpenAiCharging(tx, ws1, true, new Date('2026-12-15T12:00:00Z'))).toBe('2026-12-01')
    expect((await charged()).map((l) => [l[0], l[1], l[4]])).toEqual([
      ['2026-12-01', 'person', 6],
      ['2026-12-01', 'unmatched', 2],
    ])
    await write(ws1, '2027-01-02', { total: 3, users: { 'u-ann': [3] } }, { at: '2027-01-05T00:00:00Z' })
    expect((await total({ basis: 'charged' }))!.usd).toBe(11)

    await setOpenAiCharging(tx, ws1, false, new Date('2027-01-10T00:00:00Z'))
    expect((await total({ basis: 'charged' }))!.usd).toBe(8)

    await write(ws1, '2026-12-01', { total: 9, users: { 'u-ann': [9] } }, { at: '2027-01-11T00:00:00Z' })
    await write(ws1, '2026-11-30', { total: 50, users: { 'u-ann': [50] } }, { at: '2027-01-11T00:00:00Z' })
    expect((await total({ basis: 'charged' }))!.usd).toBe(9)
    expect((await total())!.usd).toBe(62)
  })
})

describe('the rollup, Finance and the AI budget', () => {
  const window = { startIso: '2026-12-01T00:00:00.000Z', endIso: '2027-01-01T00:00:00.000Z' }
  const now = new Date('2026-12-22T00:00:00Z')

  async function anthropicBill() {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt, governance_verdict_source)
      VALUES (${ann}, '2026-12-03', 'claude-code', 1, 1, 11, 'anthropic-analytics-api', false, null) ON CONFLICT DO NOTHING`
  }

  async function seedBill() {
    await anthropicBill()
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    for (let d = 1; d <= 16; d++) {
      await write(ws1, `2026-12-${String(d).padStart(2, '0')}`, { total: 10, users: { 'u-ann': [7, { CODEX_CLI: 7 }] } })
    }
  }

  const rollup = async () => {
    await drainBilledDirty(tx, 'bill')
    return [...(await t.client`SELECT tool, cost_owning_unit_id AS unit, charged, SUM(amount_usd)::float AS usd
      FROM billed_unit_daily GROUP BY 1, 2, 3 ORDER BY 1, 2`)]
  }

  it('rolls up what was read, charged or not, beside an unchanged Anthropic amount, and follows a move and a switch', async () => {
    await seedBill()
    expect(await rollup()).toEqual([
      { tool: 'claude-code', unit: unitA, charged: true, usd: 11 },
      { tool: 'codex', unit: unitA, charged: false, usd: 112 },
      { tool: 'openai-unmatched', unit: null, charged: false, usd: 48 },
    ])

    await setOpenAiCharging(tx, ws1, true, now)
    expect((await rollup()).filter((r) => r.tool !== 'claude-code').map((r) => r.charged)).toEqual([true, true])

    await markBilledPlacementMoves(tx)
    await drainBilledDirty(tx, 'bill')
    await t.client`UPDATE teammate SET org_unit_id = ${unitB} WHERE id = ${ann}`
    await markBilledPlacementMoves(tx)
    expect((await rollup()).find((r) => r.tool === 'codex')).toMatchObject({ unit: unitB, usd: 112 })
  })

  it('Finance keeps OpenAI out of the check on both sides and adds it to the unit row only while charged', async () => {
    await anthropicBill()
    const before = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    await seedBill()
    await t.client`DELETE FROM actual_spend`
    await anthropicBill()
    const read = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    expect(read).toMatchObject({ billUsd: before.billUsd, chargebackUsd: before.chargebackUsd, matched: before.matched })
    expect(read.openai).toEqual({ readUsd: 160, readComplete: true, chargedUsd: 0, chargedComplete: true })
    const uncharged = await fetchFinanceCous(tx, window as never, { copilotChargeback: false })
    expect(uncharged.find((r) => r.couId === unitA)).toMatchObject({ anthropicUsd: 11, chargeableUsd: 11 })
    expect(uncharged[0]).not.toHaveProperty('openaiUsd')

    await setOpenAiCharging(tx, ws1, true, now)
    const after = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    expect(after).toMatchObject({ billUsd: before.billUsd, chargebackUsd: before.chargebackUsd })
    expect(after.openai).toMatchObject({ readUsd: 160, chargedUsd: 160 })
    const cous = await fetchFinanceCous(tx, window as never, { copilotChargeback: false })
    expect(cous.find((r) => r.couId === unitA)).toMatchObject({ anthropicUsd: 11, openaiUsd: 112, chargeableUsd: 123 })
    expect(cous.find((r) => r.couId === null)).toMatchObject({ openaiUsd: 48, chargeableUsd: 48 })
    expect(cous.reduce((a, r) => a + (r.chargeableUsd ?? 0), 0)).toBe(171)
    const csv = financeLedgerToCsv(cous, { month: '2026-12', asOfDate: null, anthropicState: 'x', githubState: 'x', check: after })
    expect(csv).toContain('OpenAI, outside the check above')
    expect(csv).toMatch(/,openai,2026-12,112\.00,/)

    const causes = await computeUnhomedCauses(tx as never, window, '2026-12', now)
    expect(causes.causes.find((c) => c.cause === 'openai-unmatched')).toMatchObject({ usd: '48.000000', count: 16 })
    expect(causes.reconciles).toBe(true)
    const decomposed = await computeAbDecomposition(tx as never, window)
    expect(decomposed).toMatchObject({ residual: '0.000000', terms: { openaiGap: '160.000000' } })

    const feed = await fetchBilledNotOnAProject(tx, [region], window as never, { githubChargeback: false, today: '2026-12-22' })
    expect(feed.openai).toEqual({ usd: 112, complete: true })
    await setOpenAiCharging(tx, ws1, false, now)
    expect(await fetchBilledNotOnAProject(tx, [region], window as never, { githubChargeback: false, today: '2026-12-22' })).not.toHaveProperty('openai')
  })

  it('an install with only OpenAI has measured months, and a unit with nothing yet this year keeps its forecast', async () => {
    await seedBill()
    await t.client`DELETE FROM actual_spend`
    await setOpenAiCharging(tx, ws1, true, now)
    const causes = await computeUnhomedCauses(tx as never, window, '2026-12', now)
    expect(causes.history.find((h) => h.month === '2026-12')).toMatchObject({ state: 'measured' })

    await readDays(ws1, '2026-12-01', '2027-01-10')
    await drainBilledDirty(tx, 'bill')
    const unit = await loadUnitForecast(tx, { unitId: unitA, clock: { now: '2027-01-10T00:00:00.000Z', today: '2027-01-10' } as never })
    expect(unit.month.byTool.find((x) => x.tool === 'openai')).toMatchObject({ spentUsd: 0 })
    expect(unit.month.forecastUsd).not.toBeNull()
  })

  it('Finance says what was read, what is not matched, from when it is charged, and what is chargeable with it', async () => {
    const panel = async () => fetchFinanceOpenAi(tx, window as never, await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' }), { copilotChargeback: false, today: '2026-12-22' })
    await anthropicBill()
    expect(await panel()).toBeUndefined()

    await seedBill()
    expect(await panel()).toMatchObject({
      state: 'read', lines: [{ product: 'codex', usd: 112, complete: true }], unmatched: { usd: 48, complete: true },
      chargedFrom: null, chargedLater: false, provisionalUntil: '2027-01', unknownDays: [], chargeableUsd: 11, chargeableComplete: true,
    })
    await setOpenAiCharging(tx, ws1, true, now)
    expect(await panel()).toMatchObject({ chargedFrom: '2026-12-01', chargeableUsd: 171, chargeableComplete: true })
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'indicative' WHERE id = ${ws1}`
    expect(await panel()).toMatchObject({ provisionalUntil: null })
  })

  it('the AI budget shows the read bill in place of the indicative Codex amount, once', async () => {
    await anthropicBill()
    const args = { now, year: 2026, microsoftOn: false, selectedTool: null }
    const before = await buildSummary(tx, args)
    expect(before.codex).not.toBeNull()

    await seedBill()
    await rollup()
    const after = await buildSummary(tx, args)
    expect(after.codex).toBeNull()
    expect(after.spent.codex_indicative_usd).toBeNull()
    expect(after.spent.by_tool.filter((b) => b.tool === 'openai')).toEqual([{ tool: 'openai', label: 'OpenAI Codex', usd: 160, estimated: false }])
    expect(after.spent.billed_usd).toBe(171)
    expect(after.tools.filter((b) => b.tool === 'openai')).toHaveLength(1)
    expect(after.months[11]).toMatchObject({ openai_usd: 160, anthropic_usd: 11 })
    expect(after.months[0]!.openai_usd).toBeNull()
    expect(summaryToCsv(after)).toContain('openai_billed_usd')
    expect(after.forecast.included).toContain('openai')
    const tools = await buildTools(tx, { ...args, namesVisible: false })
    expect(tools.panels.filter((p) => p.tool === 'openai').map((p) => p.shape)).toEqual(['metered'])
    expect(tools.footer.tools.filter((x) => x.tool === 'openai')).toHaveLength(1)

    const unit = await loadUnitForecast(tx, { unitId: unitA, clock: { now: now.toISOString(), today: '2026-12-22' } as never })
    expect(unit.month.byTool.find((x) => x.tool === 'openai')).toMatchObject({ spentUsd: 112 })
  })
})

describe('the AI budget and the settled day', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const settledThrough = async () => {
    await drainBilledDirty(tx, 'bill')
    const s = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    const unit = await loadUnitForecast(tx, { unitId: unitA, clock: { now: now.toISOString(), today: '2026-12-22' } as never })
    return { s, company: s.clock.settled_through, unit: unit.month.settledThrough }
  }

  beforeEach(async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      SELECT ${ann}::uuid, d::date, 'claude-code', 1, 1, 5, 'anthropic-analytics-api', false FROM generate_series('2026-12-01'::date, '2026-12-19', '1 day') d`
    await t.client`INSERT INTO billed_day_coverage (provider, day, covered_at)
      SELECT p, d::date, ${now.toISOString()}::timestamptz FROM unnest(ARRAY['anthropic', 'github']) p, generate_series('2026-12-01'::date, '2026-12-19', '1 day') d ON CONFLICT DO NOTHING`
  })
  afterEach(async () => {
    await t.client`DELETE FROM billed_day_coverage`
  })

  it('an OpenAI bill with no settled day says so itself and leaves the other tools their day', async () => {
    const before = await settledThrough()
    expect(before.company).not.toBeNull()
    expect(before.unit).not.toBeNull()

    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-12-05', { total: 4, users: { 'u-ann': [4] } }, { at: '2026-12-05T12:00:00Z', alone: true })
    const after = await settledThrough()
    expect([after.company, after.unit]).toEqual([before.company, before.unit])
    expect(after.s.tools.find((x) => x.tool === 'openai')).toMatchObject({ settled_through: null })
    expect(summaryToCsv(after.s)).toContain('OpenAI has no settled day yet')
  })

  it('a workspace set to Local usage only does not hold the settled day at its last read', async () => {
    const before = await settledThrough()
    expect(before.company).not.toBeNull()
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-12-02', { total: 4, users: { 'u-ann': [4] } }, { at: '2026-12-05T12:00:00Z' })
    await t.client`UPDATE provider_enterprise SET reconciliation_mode = 'indicative' WHERE id = ${ws1}`
    const after = await settledThrough()
    expect([after.company, after.unit]).toEqual([before.company, before.unit])
  })
})

describe('whether what is missing can only add to the forecast', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const flag = async () => {
    await drainBilledDirty(tx, 'bill')
    const ctx = await loadForecastContext(tx, { now, year: 2026, microsoftOn: false, withDrivers: false })
    const run = ctx.runs.find((r) => r.tool === 'openai')!
    expect(run.forecast.status).toBe('forecast')
    expect(run.incomplete.length).toBeGreaterThan(0)
    return run.gapsOnlyAdd === true
  }
  const paid = async (from: number, to: number) => {
    for (let d = from; d <= to; d++) {
      await write(ws1, `2026-12-${String(d).padStart(2, '0')}`, { total: 100, users: { 'u-ann': [100] } }, { at: '2026-12-21T00:00:00Z', alone: true })
    }
  }

  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await readDays(ws1, '2026-10-01', '2026-10-10')
    await readDays(ws1, '2026-10-12', '2026-12-01')
  })

  it('yes for an unread day before the 14 days it averages', async () => {
    await readDays(ws1, '2026-12-01', '2026-12-21')
    await paid(1, 19)
    expect(await flag()).toBe(true)
  })

  it('no for days never read after the last settled one, which it fills with the average', async () => {
    await readDays(ws1, '2026-12-01', '2026-12-16')
    await paid(1, 15)
    expect(await flag()).toBe(false)
  })

  it('yes for a day with part of its price inside the 14 days: the average holds that part, which can only be too little', async () => {
    await readDays(ws1, '2026-12-01', '2026-12-21')
    await paid(1, 19)
    await write(ws1, '2026-12-10', { total: null, users: { 'u-ann': [50] } }, { at: '2026-12-21T01:00:00Z', alone: true })
    expect(await flag()).toBe(true)
  })

  it('no for a day with no price at all inside the 14 days', async () => {
    await readDays(ws1, '2026-12-01', '2026-12-21')
    await paid(1, 9)
    await paid(11, 19)
    await write(ws1, '2026-12-10', { total: null, users: { 'u-ann': [null] } }, { at: '2026-12-21T01:00:00Z', alone: true })
    expect(await flag()).toBe(false)
  })
})

describe('months with Codex usage before the first month a bill was read', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const note = "OpenAI's bill is read from December 2026, so what Codex cost before then is not known."
  const units = (month: string | null) =>
    buildUnits(tx as never, {
      now, year: 2026, month, unit: null, audience: { kind: 'all', grants: {} as never }, copilotMode: 'pool-utilisation',
      microsoftOn: false, people: { limit: 10, cursor: null, q: null },
    })

  beforeEach(async () => {
    await t.client`
      INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
      SELECT '2026-11-10'::date, tm.id, tm.region_id, tm.org_unit_id, ${unitB}::uuid, 'codex', 'gpt-example', 'otel', 'own-tag', 300, 10, 1
        FROM teammate tm WHERE tm.id = ${ben}::uuid`
    await t.client`
      INSERT INTO usage_unit_daily (day, tool, region_id, cost_owning_unit_id, usage_provenance, basis, cost_usd, tokens, record_count)
      VALUES ('2026-11-10', 'codex', ${region}, ${unitB}, 'otel', 'own-tag', 300, 10, 1) ON CONFLICT DO NOTHING`
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-12-01', { total: 8, users: { 'u-ann': [8] } })
    await drainBilledDirty(tx, 'bill')
  })
  afterEach(async () => {
    await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id = ${ben}::uuid`
    await t.client`DELETE FROM usage_unit_daily WHERE cost_owning_unit_id = ${unitB}::uuid`
  })

  it('make the year at least, with one note, and leave a month with no Codex usage alone', async () => {
    const s = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    expect(s).toMatchObject({ openai_bill_from: '2026-12', spent: { billed_usd: 8, spend_incomplete: true } })
    expect(s.months[10]).toMatchObject({ openai_usd: null, spend_incomplete: true })
    expect(s.months[9]).not.toHaveProperty('spend_incomplete')
    expect(s.months[11]).not.toHaveProperty('spend_incomplete')
    expect(s.incomplete.filter((n) => n === note)).toHaveLength(1)
    const csv = summaryToCsv(s)
    expect(csv).toContain("OpenAI's bill is read from 2026-12: Codex was used in 2026-11 and its cost is unknown")
    expect(csv).not.toContain('OpenAI gave no price')
  })

  it('make the year of the unit that used Codex unknown, not $0, and not the year of another', async () => {
    const { body } = await units(null)
    expect(body.units.find((u) => u.unit_id === unitB)).toMatchObject({ billed_usd: null, spend_incomplete: true })
    const other = body.units.find((u) => u.unit_id === unitA)
    expect(other).toMatchObject({ billed_usd: 8 })
    expect(other).not.toHaveProperty('spend_incomplete')
    expect(body.totals).toMatchObject({ billed_usd: 8, spend_incomplete: true })
    expect(body.reconciliation?.find((r) => r.tool === 'openai')).toMatchObject({ total_usd: 8, spend_incomplete: true, units_incomplete: true })
    expect(body.incomplete.filter((n) => n === note)).toHaveLength(1)
  })

  it('are unknown when that month is opened by Business Unit, and this month is not', async () => {
    expect((await units('2026-11')).body.units.find((u) => u.unit_id === unitB)).toMatchObject({ billed_usd: null, spend_incomplete: true })
    expect((await units('2026-12')).body.incomplete).not.toContain(note)
  })
})

describe('the AI budget with amounts OpenAI gave no price for', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const units = () =>
    buildUnits(tx as never, {
      now, year: 2026, month: '2026-12', unit: null, audience: { kind: 'all', grants: {} as never }, copilotMode: 'pool-utilisation',
      microsoftOn: false, people: { limit: 10, cursor: null, q: null },
    })

  beforeEach(async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await member(ws1, 'u-ben', ben)
    await write(ws1, '2026-12-01', { total: null, users: { 'u-ann': [null, { CODEX_CLI: 4, CODEX_IDE: null }], 'u-ben': [null] } })
    await drainBilledDirty(tx, 'bill')
  })

  it('the company figures are flagged, and the export says so', async () => {
    const s = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    expect(s.spent.by_tool.find((b) => b.tool === 'openai')).toMatchObject({ usd: 4, spend_incomplete: true })
    expect(s.spent).toMatchObject({ billed_usd: 4, spend_incomplete: true })
    expect(s.months[11]).toMatchObject({ openai_usd: 4, spent_usd: 4, spend_incomplete: true })
    expect(s.months[10]).not.toHaveProperty('spend_incomplete')
    expect(summaryToCsv(s)).toContain('OpenAI gave no price for part of its bill in 2026-12')
  })

  it('the tools panel and its footer are flagged for the year and the month', async () => {
    const tools = await buildTools(tx, { now, year: 2026, microsoftOn: false, selectedTool: null, namesVisible: false })
    const panel = tools.panels.find((p) => p.tool === 'openai')!
    expect(panel).toMatchObject({ shape: 'metered', spent_year_usd: 4, spend_incomplete: true, month: { spent_usd: 4, spend_incomplete: true } })
    expect(panel.chart[11]).toMatchObject({ spent_usd: 4, spend_incomplete: true })
    expect(panel.chart[10]).toMatchObject({ spent_usd: null })
    expect(tools.footer).toMatchObject({ spent_usd: 4, spend_incomplete: true })
  })

  it('a bill with no price at all is said to be read, and the indicative figure stays out of the billed total', async () => {
    await t.client`DELETE FROM openai_workspace_bill_day`
    await write(ws1, '2026-12-01', { total: null, users: { 'u-ben': [null] } })
    await drainBilledDirty(tx, 'bill')
    const s = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    expect(s.codex).toMatchObject({ bill_unpriced: true })
    expect(s.codex!.note).toContain('it has no prices yet')
    expect(s.codex!.note).not.toContain('No OpenAI bill is connected')
    expect(s.spent.billed_usd).toBe(0)
    expect(summaryToCsv(s)).not.toContain('no OpenAI bill is connected')
    const tools = await buildTools(tx, { now, year: 2026, microsoftOn: false, selectedTool: null, namesVisible: false })
    expect(tools.panels.find((p) => p.tool === 'openai')).toMatchObject({ shape: 'indicative-usage', codex: { bill_unpriced: true } })

    await t.client`UPDATE provider_enterprise SET openai_bill_read = openai_bill_read - '{[2026-12-10,2026-12-11)}'::datemultirange WHERE id = ${ws1}`
    expect((await openaiUnread(tx, { from: '2026-12-01', to: '2027-01-01', today: '2026-12-22' }, null))?.missedDays).toEqual(['2026-12-10'])
    const gap = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    expect(gap.codex).toMatchObject({ bill_unpriced: true })
    expect(gap.spent.billed_usd).toBe(0)
  })

  it('a unit whose every line lacks a price is unknown, and one with some is incomplete', async () => {
    const { body } = await units()
    expect(body.units.find((u) => u.unit_id === unitA)).toMatchObject({ billed_usd: 4, spend_incomplete: true })
    expect(body.units.find((u) => u.unit_id === unitB)).toMatchObject({ billed_usd: null, spent_usd: null, spend_incomplete: true })
    expect(body.reconciliation?.find((r) => r.tool === 'openai')).toMatchObject({ total_usd: 4, units_usd: 4, spend_incomplete: true })
    const csv = unitsToCsv(body)
    expect(csv).toContain('empty is unknown, not $0')
    expect(csv.split('\n').find((l) => l.startsWith('oab-b,'))).toMatch(/^oab-b,Unit B,OpenAI Codex,[^,]*,,/)
  })

  it('a unit forecast gives no month total for it, and flags the spend', async () => {
    const at = { now: now.toISOString(), today: '2026-12-22' } as never
    const unknown = await loadUnitForecast(tx, { unitId: unitB, clock: at })
    expect(unknown.month).toMatchObject({ spentUsd: null, spendIncomplete: true, forecastUsd: null })
    const partial = await loadUnitForecast(tx, { unitId: unitA, clock: at })
    expect(partial.month).toMatchObject({ spentUsd: 4, spendIncomplete: true })
  })
})

describe('Claude figures and Codex usage (issue 1288)', () => {
  const clock = { now: '2026-12-22T00:00:00.000Z', today: '2026-12-22', settledThrough: '2026-12-21' } as never
  const claudeModel = 'claude-example'

  // why(invariant): Ben uses only Codex; Ann uses both, and the Codex part must not raise the Claude figures.
  beforeAll(async () => {
    for (const [person, unit, tool, model, usd] of [
      [ben, unitB, 'codex', 'gpt-example', 300],
      [ann, unitA, 'codex', 'gpt-example', 400],
      [ann, unitA, 'claude-code', claudeModel, 100],
    ] as const) {
      await t.client`
        INSERT INTO usage_rollup_daily (day, teammate_id, region_id, org_unit_id, cost_owning_unit_id, tool, model, usage_provenance, basis, cost_usd, tokens, record_count)
        SELECT '2026-11-10'::date, tm.id, tm.region_id, tm.org_unit_id, ${unit}::uuid, ${tool}, ${model}, 'otel', 'own-tag', ${usd}, 10, 1
          FROM teammate tm WHERE tm.id = ${person}::uuid`
    }
  })

  afterAll(async () => {
    await t.client`DELETE FROM usage_rollup_daily WHERE teammate_id IN (${ann}::uuid, ${ben}::uuid)`
  })

  it('counts a person who uses both as active on Claude, and one who uses only Codex not', async () => {
    expect(await claudePeopleActive(tx, '2026-11')).toBe(1)
  })

  it('leaves Codex out of the typical person and the model mix, and never puts it under GitHub Copilot', async () => {
    const both = await loadUnitForecast(tx, { unitId: unitA, clock })
    expect(both.typicalPerActivePersonUsd).toEqual([{ tool: 'anthropic', medianUsd: 100, people: 1 }])
    expect(both.modelMix).toMatchObject({ totalUsd: 100, rows: [{ model: claudeModel, usd: 100 }] })
    const codexOnly = await loadUnitForecast(tx, { unitId: unitB, clock })
    expect(codexOnly.typicalPerActivePersonUsd).toEqual([])
    expect(codexOnly.modelMix).toBeNull()
  })

  it("shows Codex as its own tool in a unit's opening, and its models in no Claude line", async () => {
    const both = await loadOpeningChanges(tx, { unitId: unitA, clock })
    const models = both.usageMovers.filter((m) => m.kind === 'model')
    expect(models.map((m) => m.key)).toEqual([claudeModel])
    expect(models[0]!.line).toContain('was 100%')
    expect(both.movers.map((m) => m.line).join(' ')).toContain('OpenAI Codex')
    const codexOnly = await loadOpeningChanges(tx, { unitId: unitB, clock })
    expect(codexOnly.usageMovers.filter((m) => m.kind === 'model')).toEqual([])
    expect(codexOnly.movers.map((m) => m.line).join(' ')).toContain('OpenAI Codex')
  })
})

describe('the report routes', () => {
  const admin = id(8)
  const get = <T>(handler: (e: never) => unknown, query: string, params: Record<string, string> = {}) => {
    const url = `/x?${query}`
    const event = {
      method: 'GET',
      path: url,
      context: { params },
      node: {
        req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3450' } },
        res: { statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, headersSent: false },
      },
    }
    injectTestSession(event as never, { teammateId: admin, email: 'a@example.test', displayName: 'A', role: 'platform-admin', regionId: region, orgPath: 'oab_a', issuedAt: new Date().toISOString() } as never)
    return handler(event as never) as Promise<T>
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = t.url
    await t.client`INSERT INTO teammate (id, entra_oid, email, region_id, org_unit_id, role) VALUES
      (${admin}, ${randomUUID()}, 'admin@example.test', ${region}, ${unitA}, 'platform-admin')`
    await grantReportAccess(t.client, admin)
  })

  it('gives Finance, the unit pages and the company pages one total, with the unmatched amount in no unit', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ann}, '2026-11-03', 'claude-code', 1, 1, 11, 'anthropic-analytics-api', false)`
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-11-04', { total: 160, users: { 'u-ann': [112, { CODEX_CLI: 112 }] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-02T00:00:00Z'))

    type Kpis = { kpis: { chargeableUsd: number; anthropicChargeableUsd: number; openaiChargeableUsd?: number; billedTeammates: number } }
    const q = 'month=2026-11&region=all'
    const across = await get<Kpis & { chargeDaily: { day: string; chargeUsd: number }[]; regionCards: { regionId: string | null; chargeableUsd: number }[]; chargebackByRegion: { chargeableUsd: number }[]; chargebackProviderSplit: { openaiUsd?: number } }>(acrossGet, q)
    expect(across.kpis).toMatchObject({ chargeableUsd: 171, anthropicChargeableUsd: 11, openaiChargeableUsd: 160, billedTeammates: 1 })
    expect(across.chargebackProviderSplit.openaiUsd).toBe(160)
    const sum = (rows: number[]) => rows.reduce((a, v) => a + v, 0)
    expect(sum(across.chargeDaily.map((d) => d.chargeUsd))).toBe(171)
    // why(invariant): a region gets a card from its usage; the unmatched amount has its own card without any.
    expect(across.regionCards.find((c) => c.regionId === null)?.chargeableUsd).toBe(48)
    expect(sum(across.chargebackByRegion.map((c) => c.chargeableUsd))).toBe(171)
    const trend = await get<{ chargeSeries: { chargeUsd: number }[] }>(regionTrendGet, q)
    expect(sum(trend.chargeSeries.filter((d) => d.chargeUsd > 0).map((d) => d.chargeUsd))).toBe(171)
    const drivers = await get<{ chargebackCoverage?: { gaps: { provider: string }[] } }>(regionDriversGet, `${q}&axis=practice&lane=chargeback`)
    expect(drivers.chargebackCoverage?.gaps.map((g) => g.provider)).toContain('openai')
    // why(invariant): Ann's unit is charged for OpenAI and Ben's is not, so only a report that holds Ann's says something is left out.
    const leftOut = async (unit: string) =>
      (await get<typeof drivers>(regionDriversGet, `month=2026-11&region=${region}&ou=${unit}&axis=practice&lane=chargeback`)).chargebackCoverage?.gaps.map((g) => g.provider)
    expect(await leftOut(unitA)).toContain('openai')
    expect(await leftOut(unitB)).not.toContain('openai')

    const finance = await get<{ billCheck: { billUsd: number }; cous: { couId: string | null; chargeableUsd: number }[] }>(financeGet, 'month=2026-11')
    expect(finance.billCheck.billUsd).toBe(11)
    expect(sum(finance.cous.map((c) => c.chargeableUsd))).toBe(171)
    const drill = await get<{ chargeableUsd: number; openai?: unknown }>(financeUnitGet, 'month=2026-11', { couId: unitA })
    expect(drill).toMatchObject({ chargeableUsd: 123, openai: { chargeUsd: 112, complete: true } })
    const unit = await get<{ chargeableUsd?: number; kpis: { chargeableUsd: number } }>(unitGet, 'month=2026-11', { ccId: unitA })
    expect(JSON.stringify(unit)).toContain('123')

    // why(invariant): a team below the unit holds no Business Unit, and its people are charged all the same. Last here, because the move changes who the figures above belong to.
    const team = '9a1e0000-0000-4000-8000-0000000277a1'
    await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${team}, ${region}, 'oab_a.team', 'oab-a-team', 'Team in Unit A', 'team', false)`
    await t.client`UPDATE teammate SET org_unit_id = ${team} WHERE id = ${ann}`
    try {
      expect(await leftOut(team)).toContain('openai')
    } finally {
      await t.client`UPDATE teammate SET org_unit_id = ${unitA} WHERE id = ${ann}`
      await t.client`DELETE FROM org_unit WHERE id = ${team}`
    }
  })

  // why(invariant): Ann's unit has $11 of Claude and a day OpenAI priced only in part; Ben's has nothing but a day with no price.
  async function unpricedMonth() {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ann}, '2026-11-03', 'claude-code', 1, 1, 11, 'anthropic-analytics-api', false)`
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await member(ws1, 'u-ben', ben)
    await write(ws1, '2026-11-04', { total: null, users: { 'u-ann': [null, { CODEX_CLI: 4, CODEX_IDE: null }], 'u-ben': [null] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-02T00:00:00Z'))
  }

  interface Charged { chargeableUsd: number | null; chargeIncomplete?: true }

  it('the company, region and unit pages say unknown or incomplete, never $0', async () => {
    await unpricedMonth()
    const across = await get<{ kpis: Charged & { openaiChargeableUsd?: number | null }; chargeDaily: { day: string; chargeUsd: number | null; chargeIncomplete?: true }[]; chargebackByRegion: (Charged & { regionId: string | null })[] }>(acrossGet, 'month=2026-11&region=all')
    expect(across.kpis).toMatchObject({ chargeableUsd: 15, openaiChargeableUsd: 4, chargeIncomplete: true })
    expect(across.chargeDaily.find((d) => d.day === '2026-11-04')).toMatchObject({ chargeUsd: 4, chargeIncomplete: true })
    expect(across.chargeDaily.find((d) => d.day === '2026-11-03')).not.toHaveProperty('chargeIncomplete')
    expect(across.chargebackByRegion.find((c) => c.regionId === region)).toMatchObject({ chargeableUsd: 15, chargeIncomplete: true })

    const unknown = await get<{ kpis: Charged }>(unitGet, 'month=2026-11', { ccId: unitB })
    expect(unknown.kpis).toMatchObject({ chargeableUsd: null, chargeIncomplete: true })
    const partial = await get<{ kpis: Charged }>(unitGet, 'month=2026-11', { ccId: unitA })
    expect(partial.kpis).toMatchObject({ chargeableUsd: 15, chargeIncomplete: true, anthropicChargeableUsd: 11, openaiChargeableUsd: 4 })
  })

  it('the reporting lines keep an amount with no price as unknown', async () => {
    await unpricedMonth()
    const q = 'month=2026-11&region=all&lane=chargeback'
    const report = await get<{ headlineUsd: number | null; chargeIncomplete?: true; rows: { usd: number | null; chargeIncomplete?: true }[] }>(reportingLinesGet, q)
    expect(report).toMatchObject({ headlineUsd: 15, chargeIncomplete: true })
    expect(report.rows.some((r) => r.chargeIncomplete === true)).toBe(true)
    expect(report.rows.filter((r) => r.chargeIncomplete === true).map((r) => r.usd)).not.toContain(0)
  })

  it('the diagnostics keep the flag, so chargeable is a floor and not a firm figure', async () => {
    await unpricedMonth()
    const d = await get<{ reachable: boolean; sectionB: string; chargeIncomplete?: true; unhomed: { chargeIncomplete?: true; history: { month: string; chargeIncomplete?: true; sharePct: number | null }[] } }>(decompositionGet, 'from=2026-11')
    expect(d).toMatchObject({ reachable: true, sectionB: '15.000000', chargeIncomplete: true, unhomed: { chargeIncomplete: true } })
    expect(d.unhomed.history.find((h) => h.month === '2026-11')).toMatchObject({ chargeIncomplete: true, sharePct: null })
  })

  it('the Admin list of connections says from which month OpenAI is charged', async () => {
    await connection(ws1)
    const from = async () => {
      const list = await get<{ enterprises: { id: string; openaiChargedFrom: string | null }[] }>(enterprisesGet, '')
      return list.enterprises.find((e) => e.id === ws1)!.openaiChargedFrom
    }
    expect(await from()).toBeNull()
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-20T00:00:00Z'))
    expect(await from()).toBe('2026-11-01')
    await setOpenAiCharging(tx, ws1, false, new Date('2026-12-20T00:00:00Z'))
    expect(await from()).toBeNull()
  })

  // why(invariant): every field and CSV line this bill added is optional, so an install with no OpenAI workspace answers with the fields and lines it had before.
  it('an install with no OpenAI workspace gets the answers and exports it had before', async () => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${ann}, '2026-11-03', 'claude-code', 1, 1, 11, 'anthropic-analytics-api', false)`
    await drainBilledDirty(tx, 'bill')
    const added = ['openaiUsd', 'openaiComplete', 'openaiChargeableUsd', 'openaiPlan', 'openaiPriced', 'chargeIncomplete', 'spendIncomplete', 'spend_incomplete', 'charge_incomplete', 'bill_unpriced',
      'openaiMayFall', 'mayFall', 'openai_bill_from', 'openai_missed_months', 'unreadDays', 'units_incomplete', 'unallocated_incomplete', 'unhomedIncomplete', 'chargeableIncomplete']
    const keysOf = (v: unknown): string[] =>
      Array.isArray(v) ? v.flatMap(keysOf) : v !== null && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []
    const q = 'month=2026-11&region=all'
    const now = new Date('2026-12-22T00:00:00Z')
    const summary = await buildSummary(tx, { now, year: 2026, microsoftOn: false, selectedTool: null })
    const answers: Record<string, unknown> = {
      across: await get(acrossGet, q),
      trend: await get(regionTrendGet, q),
      drivers: await get(regionDriversGet, `${q}&axis=practice&lane=chargeback`),
      lines: await get(reportingLinesGet, `${q}&lane=chargeback`),
      finance: await get(financeGet, 'month=2026-11'),
      financeUnit: await get(financeUnitGet, 'month=2026-11', { couId: unitA }),
      unit: await get(unitGet, 'month=2026-11', { ccId: unitA }),
      people: await get(teammatesGet, `region=${region}`),
      diagnostics: await get(decompositionGet, 'from=2026-11'),
      summary,
      tools: await buildTools(tx, { now, year: 2026, microsoftOn: false, selectedTool: null, namesVisible: false }),
    }
    for (const [name, body] of Object.entries(answers)) {
      expect(keysOf(body).filter((k) => added.includes(k)), name).toEqual([])
    }
    expect(keysOf(answers.finance)).not.toContain('openai')
    expect(keysOf(answers.financeUnit)).not.toContain('openai')

    const window = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }
    const check = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    const cous = await fetchFinanceCous(tx, window as never, { copilotChargeback: false })
    expect(financeLedgerToCsv(cous, { month: '2026-11', asOfDate: null, anthropicState: 'x', githubState: 'x', check })).toBe([
      '# tokenscope finance ledger · month=2026-11 · as_of=n/a · reconciliation=matched · chargeback=11.00 · bill=11.00',
      'cost_centre,region,provider,month,charge_usd,chargeback_pending,settling_state,lane,finance_code',
      'Unit A,oab,anthropic,2026-11,11.00,false,x,,',
      '',
    ].join('\n'))
    expect(summary.codex!.note).toMatch(/^No OpenAI bill is connected\./)
    expect(summaryToCsv(summary).split('\n').find((l) => l.startsWith('month,'))).toBe(
      'month,state,budget_usd,claude_usd,github_copilot_usd,microsoft_estimated_usd,openai_codex_indicative_usd,spent_usd,forecast_usd')
  })

  it('Finance, its unit answer and its export do the same', async () => {
    await unpricedMonth()
    const drill = await get<Charged>(financeUnitGet, 'month=2026-11', { couId: unitB })
    expect(drill).toMatchObject({ chargeableUsd: null, chargeIncomplete: true, openai: { chargeUsd: null, complete: false } })
    const window = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }
    const cous = await fetchFinanceCous(tx, window as never, { copilotChargeback: false })
    expect(cous.find((r) => r.couId === unitA)).toMatchObject({ openaiUsd: 4, openaiComplete: false, chargeableUsd: 15 })
    expect(cous.find((r) => r.couId === unitB)).toMatchObject({ openaiUsd: null, openaiComplete: false, chargeableUsd: null })
    const check = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    expect(check.openai).toMatchObject({ chargedUsd: 4, chargedComplete: false })
    const csv = financeLedgerToCsv(cous, { month: '2026-11', asOfDate: null, anthropicState: 'x', githubState: 'x', check })
    expect(csv).toMatch(/Unit A,oab,openai,2026-11,4\.00,false,at-least,/)
    expect(csv).toMatch(/Unit B,oab,openai,2026-11,unknown,false,unknown,/)
  })

  it('a $0 line beside one with no price is an unknown charge, not a charge of at least $0', async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await member(ws1, 'u-ben', ben)
    await write(ws1, '2026-11-04', { total: 0, users: { 'u-ann': [0, { CODEX_CLI: 0 }] } })
    await write(ws1, '2026-11-05', { total: null, users: { 'u-ben': [null] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-02T00:00:00Z'))
    const check = await fetchFinanceBillCheck(tx, { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' } as never, { today: '2026-12-22' })
    expect(check.openai).toEqual({ readUsd: null, readComplete: false, chargedUsd: null, chargedComplete: false })
  })

  // why(invariant): the workspace total is known, so what is unknown is only how it splits between Ann and the remainder.
  it('a known workspace total is exact for the company, at least for the person and incomplete for the remainder, on every screen', async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-11-04', { total: 10, users: { 'u-ann': [null, { CODEX_CLI: 4, CODEX_IDE: null }] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-02T00:00:00Z'))
    await drainBilledDirty(tx, 'bill')

    const window = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }
    const cous = await fetchFinanceCous(tx, window as never, { copilotChargeback: false })
    const person = cous.find((r) => r.couId === unitA)
    expect(person).toMatchObject({ openaiUsd: 4, openaiComplete: false })
    expect(person).not.toHaveProperty('openaiMayFall')
    expect(cous.find((r) => r.couId === null)).toMatchObject({ openaiUsd: 6, openaiComplete: false, openaiMayFall: true })
    const check = await fetchFinanceBillCheck(tx, window as never, { today: '2026-12-22' })
    expect(check.openai).toEqual({ readUsd: 10, readComplete: true, chargedUsd: 10, chargedComplete: true })
    const csv = financeLedgerToCsv(cous, { month: '2026-11', asOfDate: null, anthropicState: 'x', githubState: 'x', check })
    expect(csv).toMatch(/Unit A,oab,openai,2026-11,4\.00,false,at-least,/)
    expect(csv).toMatch(/,openai,2026-11,6\.00,false,incomplete,/)

    const across = await get<{ kpis: Charged; chargebackByRegion: { regionId: string | null; chargeableUsd: number; chargeIncomplete?: true | 'may-fall' }[] }>(acrossGet, 'month=2026-11&region=all')
    expect(across.kpis.chargeableUsd).toBe(10)
    expect(across.kpis).not.toHaveProperty('chargeIncomplete')
    expect(across.chargebackByRegion.find((c) => c.regionId === region)).toMatchObject({ chargeableUsd: 4, chargeIncomplete: true })
    expect(across.chargebackByRegion.find((c) => c.regionId === null)).toMatchObject({ chargeableUsd: 6, chargeIncomplete: 'may-fall' })

    const causes = await computeUnhomedCauses(tx as never, window, '2026-11', new Date('2026-12-22T00:00:00Z'))
    expect(causes.causes.find((c) => c.cause === 'openai-unmatched')).toMatchObject({ usd: '6.000000', chargeIncomplete: 'may-fall' })
    expect(causes).not.toHaveProperty('chargeIncomplete')

    const { body } = await buildUnits(tx as never, {
      now: new Date('2026-12-22T00:00:00Z'), year: 2026, month: '2026-11', unit: null, audience: { kind: 'all', grants: {} as never },
      copilotMode: 'pool-utilisation', microsoftOn: false, people: { limit: 10, cursor: null, q: null },
    })
    const sum = body.reconciliation?.find((r) => r.tool === 'openai')
    expect(sum).toMatchObject({ total_usd: 10, units_usd: 4, units_incomplete: true, unallocated_usd: 6, unallocated_incomplete: 'may-fall' })
    expect(sum).not.toHaveProperty('spend_incomplete')
    expect(body.totals).not.toHaveProperty('spend_incomplete')
    expect(unitsToCsv(body)).toContain('usd can go up or down')
  })

  it('the unhomed list names an unmatched amount with no price as unknown', async () => {
    await connection(ws1)
    await write(ws1, '2026-11-04', { total: null, users: { 'u-none': [null] } })
    await setOpenAiCharging(tx, ws1, true, new Date('2026-11-02T00:00:00Z'))
    const causes = await computeUnhomedCauses(tx as never, { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' }, '2026-11', new Date('2026-12-22T00:00:00Z'))
    expect(causes.causes.find((c) => c.cause === 'openai-unmatched')).toMatchObject({ usd: null, chargeIncomplete: true, count: 1 })
    expect(causes).toMatchObject({ unhomedUsd: null, chargeableUsd: null, chargeIncomplete: true })
  })

  it('a recorded month keeps that an amount had no price, and shows no change until one arrives', async () => {
    await unpricedMonth()
    const window = { startIso: '2026-11-01T00:00:00.000Z', endIso: '2026-12-01T00:00:00.000Z' } as never
    const ROLLBACK = new Error('rollback')
    await tx.transaction(async (inner) => {
      await closeReportingSnapshot(inner as never, { periodMonth: '2026-11', actorTeammateId: admin })
      const stored = await inner.execute<{ usd: number; complete: boolean }>(sql`
        SELECT charge_usd::float AS usd, complete FROM reporting_snapshot_charge WHERE cost_owning_unit_id = ${unitB}::uuid`)
      expect([...stored]).toEqual([{ usd: 0, complete: false }])
      const same = await reportingSnapshotDelta(inner as never, '2026-11')
      expect(same).toMatchObject({ snapshot: { chargeableUsd: 15, chargeableIncomplete: true }, deltaUsd: { chargeable: null }, chargeableUnchanged: true })
      const opts = { copilotChargeback: false }
      const moved = async () => fetchFinanceChangedSinceRecorded(inner as never, '2026-11', await fetchFinanceCous(inner as never, window, opts), opts)
      expect(await moved()).toBeNull()

      await writeOpenAiBillDays(inner as never, {
        connectionId: ws1, billingPlan: 'enterprise-usd', pulledAt: new Date(Date.now() + 60_000), days: ['2026-11-04'],
        userRows: [row('2026-11-04', 'u-ben', 9)], workspaceRows: [],
      })
      const after = await moved()
      expect(after?.units.find((u) => u.couId === unitB)).toMatchObject({ thenUsd: null, nowUsd: 9, diffUsd: null, chargeIncomplete: true })
      expect(after?.lastLandedAt).not.toBeNull()
      expect(await reportingSnapshotDelta(inner as never, '2026-11')).toMatchObject({
        current: { chargeableUsd: 24, chargeableIncomplete: true }, deltaUsd: { chargeable: null }, chargeableUnchanged: false,
      })
      throw ROLLBACK
    }).catch((e) => {
      if (e !== ROLLBACK) throw e
    })
  })

  it('a person is told unknown or incomplete, and both reads of their charge agree', async () => {
    await unpricedMonth()
    const now = new Date('2026-11-20T00:00:00Z')
    for (const [person, usd] of [[ann, 15], [ben, null]] as const) {
      const own = await getMyChargeableMtd(tx as never, person, now)
      const lens = await buildMeLensDisclosure(tx as never, { teammateId: person, attributedUsageUsd: '0', providerReportedUsd: '0', now })
      expect(own.complete).toBe(false)
      expect(own.usd === null ? null : Number(own.usd)).toBe(usd)
      expect(lens).toMatchObject({ chargeable_usd: own.usd, charge_incomplete: true })
      expect(lens.billing_states.find((s) => s.tool !== 'claude-code' && s.state === 'charged')).toMatchObject({ charge_incomplete: true })
      expect((await teammateWindowChargeable(tx as never, person, { from: '2026-11-01', to: '2026-11-20' })).total).toEqual({ usd, complete: false })
    }
  })

  it('the Admin list of people shows unknown, not $0, for a person whose charge has no price', async () => {
    const today = new Date()
    const first = `${today.toISOString().slice(0, 7)}-01`
    await connection(ws1)
    await member(ws1, 'u-ben', ben)
    await write(ws1, first, { total: null, users: { 'u-ben': [null] } })
    await setOpenAiCharging(tx, ws1, true, today)
    const list = await get<{ teammates: { id: string; spend_usd: string | null; spend_incomplete?: true }[] }>(teammatesGet, `region=${region}`)
    expect(list.teammates.find((p) => p.id === ben)).toMatchObject({ spend_usd: null, spend_incomplete: true })
    const known = list.teammates.find((p) => p.id === ann)
    expect(known?.spend_usd).toBe('0.000000')
    expect(known).not.toHaveProperty('spend_incomplete')
  })
})

describe('retention', () => {
  it('a recent bill row keeps a person from removal', async () => {
    await connection(ws1)
    await member(ws1, 'u-ann', ann)
    await write(ws1, '2026-12-01', { total: 5, users: { 'u-ann': [5] } })
    const recent = removalConditions(removalWindow(12)).find((c) => c.key === 'recent-usage')!
    const [r] = await tx.execute<{ kept: boolean }>(sql`SELECT ${recent.keeps} AS kept FROM teammate t WHERE t.id = ${ann}`)
    expect(r!.kept).toBe(true)
  })
})

describe('the daily pull', () => {
  const servers: Server[] = []
  afterEach(async () => {
    vi.unstubAllEnvs()
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))))
  })

  async function serve(failFrom?: string, options: Record<string, string> = {}, before?: (url: string) => Promise<unknown>, usage?: (query: URLSearchParams) => unknown[]) {
    const key = randomUUID()
    vi.stubEnv('NUXT_OPENAI_ADMIN_KEY_OPENAI_TEST', key)
    const server = createOpenAiShim({ OPENAI_SHIM_ADMIN_KEY: key, OPENAI_SHIM_FIRST_DAY: '2026-11-03', ...options }) as Server
    if (failFrom) {
      const handle = server.listeners('request')[0] as (q: IncomingMessage, s: ServerResponse) => void
      server.removeAllListeners('request')
      server.on('request', (q: IncomingMessage, s: ServerResponse) => {
        if (q.url!.includes(`start_time=${secs(failFrom)}`)) {
          s.writeHead(500).end('{}')
          return
        }
        handle(q, s)
      })
    }
    if (before) {
      const handle = server.listeners('request')[0] as (q: IncomingMessage, s: ServerResponse) => void
      server.removeAllListeners('request')
      server.on('request', (q: IncomingMessage, s: ServerResponse) => {
        void before(q.url!).then(() => handle(q, s))
      })
    }
    if (usage) {
      const handle = server.listeners('request')[0] as (q: IncomingMessage, s: ServerResponse) => void
      server.removeAllListeners('request')
      server.on('request', (q: IncomingMessage, s: ServerResponse) => {
        const url = new URL(q.url!, 'http://127.0.0.1')
        if (!url.pathname.endsWith('/usage')) return handle(q, s)
        s.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'page', data: usage(url.searchParams), has_more: false, next_page: null }))
      })
    }
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }

  const days = async () =>
    [...(await t.client`SELECT DISTINCT usage_day::text AS d FROM openai_workspace_bill_day ORDER BY 1`)].map((r) => r.d)

  it('reads the current and previous month again, bill rows only, once a day', async () => {
    await connection(wsSync, { externalId: wsSync })
    const now = new Date('2026-12-12T01:00:00Z')
    await runOpenAiWorkspaceSync(t.db, { now, baseUrl: await serve() })
    expect(await days()).toContain('2026-11-03')
    expect(await days()).not.toContain('2026-11-02')
    // why(provider): yesterday ended an hour before this read, so it counts from the next one on.
    expect(await read()).toBe('{[2026-11-01,2026-12-11)}')
    const [usage] = await t.client`SELECT COUNT(*)::int AS n FROM openai_workspace_usage_day WHERE usage_day < '2026-12-01'`
    expect(usage!.n).toBe(0)

    await t.client`DELETE FROM openai_workspace_bill_day`
    await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T03:00:00Z'), baseUrl: await serve() })
    expect(await days()).not.toContain('2026-11-03')
    await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-13T01:00:00Z'), baseUrl: await serve() })
    expect(await days()).toContain('2026-11-03')
  })

  const read = async () => (await t.client`SELECT openai_bill_read::text AS days FROM provider_enterprise WHERE id = ${wsSync}`)[0]!.days

  it('a failed week keeps its rows, is reported, and is tried again', async () => {
    await connection(wsSync, { externalId: wsSync })
    await write(wsSync, '2026-11-03', { total: 777 }, { at: '2026-11-05T00:00:00Z' })
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T01:00:00Z'), baseUrl: await serve('2026-11-01') })
    expect(result.billWeekFailures).toEqual([{ connectionId: wsSync, from: '2026-11-01', category: 'provider-unavailable', httpStatus: 500 }])
    expect(result.partsFailed).toBe(1)
    expect(result.conditions?.openaiBillReread?.count).toBe(1)
    const [kept] = await t.client`SELECT total_cost_usd::float AS usd FROM openai_workspace_bill_day WHERE usage_day = '2026-11-03' AND provider_user_id = ''`
    expect(kept!.usd).toBe(777)
    const [mark] = await t.client`SELECT openai_bill_reread_at FROM provider_enterprise WHERE id = ${wsSync}`
    expect(mark!.openai_bill_reread_at).toBeNull()
    expect(await read()).toBe('{[2026-11-01,2026-11-05),[2026-11-08,2026-12-11)}')
  })

  it('settings changed during the read: nothing more is written under the old ones, and both months stay due', async () => {
    await connection(wsSync, { externalId: wsSync })
    const change = async (url: string) => {
      if (url.includes(`start_time=${secs('2026-11-08')}`)) {
        await t.client`UPDATE provider_enterprise SET openai_billing_plan = 'enterprise-credits' WHERE id = ${wsSync}`
      }
    }
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T01:00:00Z'), baseUrl: await serve(undefined, {}, change) })
    expect(result.billWeekFailures).toBeUndefined()
    const november = (await days()).filter((d) => d < '2026-12-01')
    expect(november).toContain('2026-11-03')
    expect(november.filter((d) => d >= '2026-11-08')).toEqual([])
    const [mark] = await t.client`SELECT openai_bill_reread_at FROM provider_enterprise WHERE id = ${wsSync}`
    expect(mark!.openai_bill_reread_at).toBeNull()
  })

  // why(provider): this stand-in workspace answers in credits, as a real one does for the days before it moved to the dollar plan.
  const credits = '9a1e0000-0000-4000-8000-000000000001'
  const stamp = async () => (await t.client`SELECT openai_bill_reread_at AS at FROM provider_enterprise WHERE id = ${credits}`)[0]!.at

  it('days stored under an earlier plan are done: no failure, and the read is not repeated', async () => {
    await connection(credits, { externalId: credits, since: '2026-11-04' })
    await write(credits, '2026-11-03', { total: 1 }, { at: '2026-11-05T00:00:00Z', plan: 'enterprise-credits' })
    await onCredits(credits, '2026-11-03')
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T01:00:00Z'), baseUrl: await serve() })
    expect(result.failures).toEqual([])
    expect(result.billWeekFailures).toBeUndefined()
    expect(await stamp()).not.toBeNull()
    const [marked] = await t.client`SELECT openai_bill_read::text AS days FROM provider_enterprise WHERE id = ${credits}`
    expect(marked!.days).toBe('{[2026-11-04,2026-12-11)}')
    const [kept] = await t.client`SELECT billing_plan, total_cost_usd::float AS usd FROM openai_workspace_bill_day WHERE usage_day = '2026-11-03' AND provider_user_id = ''`
    expect(kept).toEqual({ billing_plan: 'enterprise-credits', usd: 1 })
  })

  it('credits with no earlier plan stored are still reported as the wrong plan', async () => {
    await connection(credits, { externalId: credits })
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T01:00:00Z'), baseUrl: await serve() })
    expect(result.billWeekFailures).toEqual([{ connectionId: credits, from: '2026-11-01', category: 'plan-mismatch' }])
    expect(await stamp()).toBeNull()
  })

  const answering = (byDay: Record<string, 'credits' | 'usd'>) => (query: URLSearchParams) =>
    Object.entries(byDay)
      .filter(([d]) => secs(d) >= Number(query.get('start_time')) && secs(d) < Number(query.get('end_time')))
      .flatMap(([d, plan]) => usageRows(plan, secs(d), query.get('group'), false).filter((r: { start_time: number }) => r.start_time === secs(d)))

  it('weeks on credits before the first dollar day are no failure and no gap, and the read is not repeated', async () => {
    await connection(credits, { externalId: credits, since: '2026-12-11' })
    const usage = answering({ '2026-11-03': 'credits', '2026-11-10': 'credits', '2026-11-16': 'usd' })
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T13:00:00Z'), baseUrl: await serve(undefined, {}, undefined, usage) })
    expect([result.failures, result.billWeekFailures, result.partsFailed]).toEqual([[], undefined, 0])
    expect(await stamp()).not.toBeNull()
    const [w] = await t.client`SELECT openai_bill_read::text AS read, openai_on_credits::text AS credits FROM provider_enterprise WHERE id = ${credits}`
    expect(w).toEqual({ read: '{[2026-11-15,2026-12-12)}', credits: '{[2026-11-01,2026-11-15)}' })
  })

  it('after a switch to credits, the last dollar days are read although nobody has used Codex since', async () => {
    await connection(wsSync, { externalId: wsSync, since: '2026-12-01' })
    await switchTo(wsSync, { plan: 'enterprise-credits' }, '2026-12-11')
    const result = await runOpenAiWorkspaceSync(t.db, { now: new Date('2026-12-12T01:00:00Z'), baseUrl: await serve(undefined, {}, undefined, answering({ '2026-12-10': 'usd' })) })
    expect(result.failures).toEqual([])
    expect(await days()).toEqual(['2026-12-10'])
    expect(await read()).toBe('{[2026-12-08,2026-12-11)}')
  })

  it('writes the bill for a day whose totals have no client breakdown, which usage drops', async () => {
    await connection(ws1)
    const [c] = await t.client`SELECT external_id FROM provider_enterprise WHERE id = ${ws1}`
    const result = await persistOpenAiWorkspaceSlice(
      t.db,
      {
        connection: { id: ws1, externalId: c!.external_id, credentialSecretName: 'openai-test', billingPlan: 'enterprise-usd' },
        pulledAt: new Date('2026-12-05T00:00:00Z'),
        days: ['2026-12-01'],
        roster: [],
        userRows: [row('2026-12-01', 'u-x', 4)],
        workspaceRows: [row('2026-12-01', null, 4)],
      } as never,
      async () => undefined,
    )
    expect(result.daysWritten).toBe(0)
    expect((await total())!.usd).toBe(4)
  })

  it('says a charged bill exists', async () => {
    await connection(ws1)
    await write(ws1, '2026-12-01', { total: 4 })
    const exists = async () => (await tx.execute<{ p: boolean }>(sql`SELECT ${billExistsSql({ basis: 'charged', provider: 'openai', window: YEAR })} AS p`))[0]!.p
    expect(await exists()).toBe(false)
    await setOpenAiCharging(tx, ws1, true, new Date('2026-12-02T00:00:00Z'))
    expect(await exists()).toBe(true)
  })
})
