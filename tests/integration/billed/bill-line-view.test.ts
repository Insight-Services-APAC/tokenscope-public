// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedBillEstate, BILL } from '../helpers/bill-seed'
import { billRowsSql, spendBilled, type BillQuery } from '../../../server/usage/spend'
import { GITHUB_FIREWALL_EXCLUSIONS, COPILOT_APP_TOOL } from '../../../shared/usage/github-surface'

type Tx = PostgresJsDatabase<Record<string, unknown>>

let t: TestDb
let tx: Tx

const ALL = { from: '2026-01-01', to: '2027-01-01' }
const JULY = { from: '2026-07-01', to: '2026-08-01' }

beforeAll(async () => {
  t = await startTestDb()
  tx = t.db as unknown as Tx
  await seedBillEstate(t.client)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

const rows = async (query: SQL): Promise<Record<string, unknown>[]> => [...(await tx.execute<Record<string, unknown>>(query))]

const differences = async (old: string, mine: SQL) => ({
  onlyOld: await rows(sql`(${sql.raw(old)}) EXCEPT ALL (${mine})`),
  onlyNew: await rows(sql`(${mine}) EXCEPT ALL (${sql.raw(old)})`),
})
const NONE = { onlyOld: [], onlyNew: [] }

describe('v_bill_line reproduces the four bill views', () => {
  it('showback: every per-person line, exempt and Copilot usage rows included', async () => {
    const d = await differences(
      'SELECT teammate_id, period_date, tool, cost_owning_unit_id, region_id, bill_usd, bill_tokens FROM v_finance_bill_showback',
      sql`SELECT teammate_id, period_date, product, cost_owning_unit_id, region_id, SUM(amount_usd), SUM(tokens) FROM v_bill_line
        WHERE held = 'person' GROUP BY 1, 2, 3, 4, 5`,
    )
    expect(d).toEqual(NONE)
  })

  it('chargeback: spendBilled charged, per person, equals v_finance_bill_chargeback', async () => {
    const d = await differences(
      'SELECT teammate_id, period_date, tool, cost_owning_unit_id, region_id, bill_usd, bill_tokens FROM v_finance_bill_chargeback',
      sql`SELECT teammate_id, day, product, cost_owning_unit_id, region_id, usd, tokens FROM (${billRowsSql({ basis: 'charged', held: 'person', window: ALL, groupBy: ['person', 'day', 'product', 'unit', 'region'] })}) b`,
    )
    expect(d).toEqual(NONE)
  })

  it('pooled: spendBilled charged, pooled, equals v_finance_copilot_pool_chargeback with its allocation', async () => {
    const d = await differences(
      'SELECT cost_owning_unit_id, region_id, tool, period_month, charge_usd FROM v_finance_copilot_pool_chargeback',
      sql`SELECT cost_owning_unit_id, region_id, product, month, usd FROM (${billRowsSql({ basis: 'charged', held: 'pool', window: ALL, groupBy: ['unit', 'region', 'product', 'month'] })}) b`,
    )
    expect(d).toEqual(NONE)
  })

  it('billed: spendBilled billed by provider and month equals v_finance_bill_totals_month, completeness included', async () => {
    const got = (await spendBilled(tx, { basis: 'billed', window: ALL, groupBy: ['month', 'provider'] }))
      .map((r) => `${r.provider}|${r.usd.toFixed(6)}|${!r.complete}`)
      .sort()
    const want = (await t.client<{ provider: string; usd: string; unsettled: boolean }[]>`
      SELECT provider, to_char(bill_usd, 'FM999999990.000000') AS usd, unsettled FROM v_finance_bill_totals_month`)
      .map((r) => `${r.provider}|${r.usd}|${r.unsettled}`)
      .sort()
    expect(got).toEqual(want)
    expect(want.some((r) => r.endsWith('true'))).toBe(true)
  })

  // why(rls): teammate is row-secured and actual_spend is not, so the billed total must not narrow with the people a reader can see, and the charged lines must.
  it('under row-level security, billed and charged narrow exactly as the old views do', async () => {
    const ROLE = 'bill_rls_probe'
    const ROLLBACK = new Error('rollback')
    const read = async (q: SQL) => tx.transaction(async (inner) => {
      await inner.execute(sql.raw(`CREATE ROLE ${ROLE} NOLOGIN`))
      await inner.execute(sql.raw(`GRANT USAGE ON SCHEMA public TO ${ROLE}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${ROLE}`))
      await inner.execute(sql`SELECT set_config('app.user_role', 'developer', true), set_config('app.user_teammate_id', ${BILL.alice}, true)`)
      await inner.execute(sql.raw(`SET LOCAL ROLE ${ROLE}`))
      const out = [...(await inner.execute<Record<string, unknown>>(q))]
      throw Object.assign(ROLLBACK, { out })
    }).catch((e: Error & { out?: Record<string, unknown>[] }) => {
      if (e !== ROLLBACK) throw e
      return e.out!
    })
    const total = (q: BillQuery) => sql`SELECT COALESCE(SUM(usd), 0)::numeric(20,6)::text AS usd FROM (${billRowsSql(q)}) b`
    const view = (name: string, column: string) => sql.raw(`SELECT COALESCE(SUM(${column}), 0)::numeric(20,6)::text AS usd FROM ${name}`)

    const billed = await read(total({ basis: 'billed', window: ALL, groupBy: ['provider'] }))
    const oldBilled = await read(view('v_finance_bill_totals_month', 'bill_usd'))
    const charged = await read(total({ basis: 'charged', held: 'person', window: ALL, groupBy: ['person'] }))
    const oldCharged = await read(view('v_finance_bill_chargeback', 'bill_usd'))
    expect(charged).toEqual(oldCharged)
    expect(billed).toEqual(oldBilled)
    expect(Number(charged[0]!.usd)).toBeGreaterThan(0)
    expect(Number(billed[0]!.usd)).toBeGreaterThan(Number(charged[0]!.usd))
  })

  it('the monthly union equals v_finance_chargeback_month', async () => {
    const d = await differences(
      'SELECT cost_owning_unit_id, region_id, tool, period_month, charge_usd FROM v_finance_chargeback_month',
      sql`SELECT cost_owning_unit_id, region_id, product, month, usd FROM (${billRowsSql({ basis: 'charged', window: { ...ALL, months: true }, groupBy: ['unit', 'region', 'product', 'month'] })}) b`,
    )
    expect(d).toEqual(NONE)
  })

  it('billed and charged differ only by where an allocated overage sits', async () => {
    const by = async (basis: 'billed' | 'charged') =>
      new Map((await spendBilled(tx, { basis, window: JULY, products: ['copilot-usage'], groupBy: ['unit'] })).map((r) => [r.unitId, r.usd]))
    const billed = await by('billed')
    const charged = await by('charged')
    expect(billed.get(BILL.buA)).toBe(100)
    expect(charged.get(BILL.buA)).toBe(60)
    expect(charged.get(BILL.buB)).toBe(30)
    expect(billed.has(BILL.buB)).toBe(false)
  })

  it('a months window counts a line by the first day of its month', async () => {
    const q = { basis: 'charged', held: 'person', groupBy: ['month'] } as const
    const fromMidMonth = await spendBilled(tx, { ...q, window: { from: '2026-06-05', to: '2026-07-05', months: true } })
    const wholeJuly = await spendBilled(tx, { ...q, window: JULY })
    expect(fromMidMonth).toEqual(wholeJuly)
  })

  it('scopes by person, unit, region and a report clamp, and an empty read is no row', async () => {
    const total = async (scope: BillQuery['scope']) =>
      (await spendBilled(tx, { basis: 'charged', window: JULY, scope, groupBy: ['provider'] })).map((r) => r.usd.toFixed(6))
    expect(await total({ teammateId: BILL.carol })).toEqual(['20.250000'])
    expect(await total({ unitIds: [BILL.buC] })).toEqual(await total({ regionId: BILL.regionB }))
    expect(await total({ where: sql`u.cost_owning_unit_id = ${BILL.buC}::uuid` })).toEqual(await total({ unitIds: [BILL.buC] }))
    expect(await spendBilled(tx, { basis: 'charged', window: { from: '2025-01-01', to: '2025-02-01' }, groupBy: [] })).toEqual([])
  })

  it('unclassified Copilot is charged but never chargeable', async () => {
    const q = { basis: 'charged', window: JULY, products: ['copilot-unclassified'], groupBy: ['product'] } as const
    expect((await spendBilled(tx, q))[0]!.usd).toBe(7.5)
    expect(await spendBilled(tx, { ...q, chargeable: true })).toEqual([])
  })

  it("the view's Copilot product list is the GitHub firewall less the App tool", async () => {
    const [row] = await t.client<{ def: string }[]>`SELECT pg_get_viewdef('v_bill_line'::regclass) AS def`
    const lists = [...row!.def.matchAll(/ARRAY\[([^\]]+)\]/g)].map((m) => [...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort())
    const want = GITHUB_FIREWALL_EXCLUSIONS.filter((tool) => tool !== COPILOT_APP_TOOL).sort()
    expect(lists.length).toBeGreaterThan(0)
    for (const list of lists) expect(list).toEqual(want)
  })
})
