// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const MIGRATION = '0269_rate_refresh.sql'
const NEXT = '0271_bill_line_view.sql'
const CLAUDE = 'anthropic:claude-code'
const SHIPPED = '90000000-0000-4000-8000-000000000001'
const ADMIN_CARD = '9a1e0000-0000-4000-8000-000000026901'
const NEGOTIATED = '9a1e0000-0000-4000-8000-000000026902'
const ADDED = ['claude-fable-5', 'claude-fable-5-1', 'claude-opus-4-5', 'claude-opus-5', 'claude-opus-5-6', 'claude-sonnet-5', 'claude-sonnet-5-6']

let anchor: TestDb
let db: ReturnType<typeof postgres>
let dbName = ''

const lines = () => db<{ card: string; model: string | null; unit: string; cost: string; set: string | null }[]>`
  SELECT rate_card_id::text AS card, model, unit, trim_scale(unit_cost_usd)::text AS cost, hand_set_at::text AS set
    FROM rate_line ORDER BY 1, 2 NULLS LAST, 3`

beforeAll(async () => {
  anchor = await startTestDb()
  dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const admin = postgres(anchor.url, { max: 1 })
  await admin.unsafe(`CREATE DATABASE ${dbName}`)
  await admin.end({ timeout: 5 })
  const url = new URL(anchor.url)
  url.pathname = `/${dbName}`
  db = postgres(url.toString(), { max: 4, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  await applyMigrations(db, { before: MIGRATION })

  await db`
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, created_at) VALUES
      (${ADMIN_CARD}::uuid, ${CLAUDE}, '[2099-01-01,2100-01-01)', 'list', '{"source":"admin-ui"}'::jsonb, 2, '2026-12-03T09:00:00Z'),
      (${NEGOTIATED}::uuid, ${CLAUDE}, '[2100-01-01,2101-01-01)', 'negotiated', '{"source":"admin-ui"}'::jsonb, 3, '2026-12-03T09:00:00Z')`
  await db`
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model) VALUES
      (${ADMIN_CARD}::uuid, 'input', 1000000, 4.00, 'claude-opus-5-5'),
      (${ADMIN_CARD}::uuid, 'input', 1000000, 3.50, 'claude-opus-5-6'),
      (${NEGOTIATED}::uuid, 'input', 1000000, 3.00, 'claude-opus-5-5')`
  await db`UPDATE rate_line SET unit_cost_usd = 21 WHERE rate_card_id = ${SHIPPED}::uuid AND model = 'claude-opus-4-8' AND unit = 'output'`

  await applyMigrations(db, { from: MIGRATION })
}, 240_000)

afterAll(async () => {
  if (db) await db.end({ timeout: 5 })
  if (!anchor) return
  const admin = postgres(anchor.url, { max: 1 })
  try {
    if (dbName) await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  await stopTestDb(anchor)
}, 60_000)

describe('0269 on an install that already runs', () => {
  it('makes the lines the product shipped Auto, and leaves the model-less ones and a changed price as set by hand', async () => {
    const shipped = (await lines()).filter((l) => l.card === SHIPPED)
    const hand = shipped.filter((l) => l.set !== null).map((l) => `${l.model}/${l.unit}`)
    expect(hand.sort()).toEqual(['claude-opus-4-8/output', 'null/cache-read', 'null/cache-write', 'null/input', 'null/output'].sort())
    expect(shipped.find((l) => l.model === 'claude-opus-4-8' && l.unit === 'output')!.cost).toBe('21')
  })

  it("adds the current models at list price to live organisation list cards, never a model an Admin priced", async () => {
    const all = await lines()
    const autoModels = (card: string) => [...new Set(all.filter((l) => l.card === card && l.set === null && ADDED.includes(l.model!)).map((l) => l.model))].sort()
    expect(autoModels(SHIPPED)).toEqual(ADDED)
    expect(autoModels(ADMIN_CARD)).toEqual(ADDED.filter((m) => m !== 'claude-opus-5-6'))
    expect(all.filter((l) => l.card === NEGOTIATED)).toHaveLength(1)
    expect(all.filter((l) => l.card === SHIPPED && l.model === 'claude-fable-5-1').map((l) => [l.unit, l.cost])).toEqual([
      ['cache-read', '0.25'],
      ['cache-write', '12.5'],
      ['input', '10'],
      ['output', '50'],
    ])
  })

  it("keeps an Admin's own lines as they were, dated from their card, even at the list price", async () => {
    const own = (await lines()).filter((l) => [ADMIN_CARD, NEGOTIATED].includes(l.card) && l.set !== null)
    expect(own.map((l) => [l.model, l.cost, l.set!.slice(0, 10)])).toEqual([
      ['claude-opus-5-5', '4', '2026-12-03'],
      ['claude-opus-5-6', '3.5', '2026-12-03'],
      ['claude-opus-5-5', '3', '2026-12-03'],
    ])
  })

  it('audits each card it changed, once', async () => {
    const rows = await db<{ card: string; n: number }[]>`
      SELECT subject_id::text AS card, jsonb_array_length(payload->'lines') AS n
        FROM audit_event WHERE actor_system = 'migration:0269' ORDER BY 1`
    expect(rows).toEqual([{ card: SHIPPED, n: 28 }, { card: ADMIN_CARD, n: 24 }])
  })

  it('a line written without saying who counts as set by hand', async () => {
    const [r] = await db<{ hand: boolean }[]>`
      INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model)
      VALUES (${NEGOTIATED}::uuid, 'output', 1000000, 9, 'claude-opus-5-5') RETURNING hand_set_at IS NOT NULL AS hand`
    expect(r).toEqual({ hand: true })
  })

  it('changes nothing when it runs again', async () => {
    const before = [await lines(), await db`SELECT count(*)::int AS n FROM audit_event`]
    await applyMigrations(db, { from: MIGRATION, before: NEXT })
    expect([await lines(), await db`SELECT count(*)::int AS n FROM audit_event`]).toEqual(before)
  })
})
