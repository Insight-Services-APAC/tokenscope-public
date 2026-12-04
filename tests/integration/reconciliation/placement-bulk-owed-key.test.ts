// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { enqueueOwedBill } from '../../../server/reconciliation/placement-store'
import { createBillTeammatesAndReplay } from '../../../server/reconciliation/placement-bulk'
import type { BillHome } from '../../../server/reconciliation/placement-service'

let t: TestDb
let unitId = ''

const READ_KEYS_MARKER = 'DISTINCT pp.provider'
const KEYED_SOURCE = 'anthropic-analytics-api:keyed'
const LATE_SOURCE = 'anthropic-analytics-api:arrived-after-keys-were-read'

const home = (): BillHome => ({
  orgUnitId: unitId,
  placedVia: 'cost-centre',
  placed: true,
  provenance: null,
  derivedManager: undefined,
  reason: 'matched',
})

function dbThatInjects(afterKeysRead: () => Promise<void>): TestDb['db'] {
  const dialect = new PgDialect()
  let fired = false
  return new Proxy(t.db, {
    get(target, prop, receiver) {
      if (prop !== 'transaction') return Reflect.get(target, prop, receiver)
      return (cb: (tx: unknown) => Promise<unknown>) =>
        target.transaction((tx) =>
          cb(
            new Proxy(tx, {
              get(txTarget, txProp, txReceiver) {
                if (txProp !== 'execute') return Reflect.get(txTarget, txProp, txReceiver)
                return async (q: SQL) => {
                  const rows = await txTarget.execute(q)
                  if (!fired && dialect.sqlToQuery(q).sql.includes(READ_KEYS_MARKER)) {
                    fired = true
                    await afterKeysRead()
                  }
                  return rows
                }
              },
            }),
          ),
        )
    },
  }) as TestDb['db']
}

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (gen_random_uuid(), 'apac', 'APAC')`
  const [rg] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='apac'`
  await t.client`INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit, cost_centre_code)
    VALUES (gen_random_uuid(), ${rg!.id}, 'apac.digital', 'apac-digital', 'APAC Digital', 'practice', true, 'CC-4310')`
  const [ou] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='apac-digital'`
  unitId = ou!.id
})
afterAll(async () => { await stopTestDb(t) })
beforeEach(async () => {
  await t.client`DELETE FROM actual_spend WHERE tool = 'claude-code'`
  await t.client`DELETE FROM pending_placement`
})

describe('createBillTeammatesAndReplay: owed rows whose governance key was not read', () => {
  it('a row enqueued after the keys were read stays unplaced for the next run, and is never written as unbilled', async () => {
    const email = 'late-key@example.com'
    const row = { provider: 'anthropic', email, tool: 'claude-code', date: '2026-06-10', costUsd: 4 }
    await enqueueOwedBill(t.db, { ...row, actualSource: KEYED_SOURCE })

    const result = await createBillTeammatesAndReplay(
      dbThatInjects(() => enqueueOwedBill(t.db, { ...row, actualSource: LATE_SOURCE })),
      [{ email, dir: null, home: home() }],
    )

    expect(result.replayedBills).toBe(1)
    const pending = await t.client<{ actual_source: string; placed: boolean }[]>`
      SELECT actual_source, placed_at IS NOT NULL AS placed FROM pending_placement ORDER BY actual_source`
    expect(pending.find((p) => p.actual_source === KEYED_SOURCE)?.placed).toBe(true)
    expect(pending.find((p) => p.actual_source === LATE_SOURCE)?.placed).toBe(false)
    const written = await t.client<{ source: string }[]>`SELECT source FROM actual_spend WHERE tool = 'claude-code'`
    expect(written.map((w) => w.source)).toEqual([KEYED_SOURCE])
    const queued = await t.client<{ n: string }[]>`
      SELECT count(*)::text AS n FROM usage_rollup_refresh q JOIN teammate tm ON tm.id = q.teammate_id
       WHERE lower(tm.email) = ${email}`
    expect(queued[0]!.n).toBe('1')
  })
})
