// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import postgres from 'postgres'
import { applyMigrations, startTestDb, stopTestDb, type TestDb } from '../helpers/db'

const MIGRATION = '0260_current_claude_rate_lines.sql'
const NEXT = '0261_instance_usage_import.sql'
const CLAUDE = 'anthropic:claude-code'
const NEW_MODELS = ['claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']
const UNITS = ['cache-read', 'cache-write', 'input', 'output']

const CARD = {
  kept: '90000000-0000-4000-8000-000000000001',
  replacement: '9a1e0000-0000-4000-8000-000000026001',
  partlyPriced: '9a1e0000-0000-4000-8000-000000026002',
  retired: '9a1e0000-0000-4000-8000-000000026003',
  region: '9a1e0000-0000-4000-8000-000000026004',
  businessUnit: '9a1e0000-0000-4000-8000-000000026005',
  negotiated: '9a1e0000-0000-4000-8000-000000026006',
  ended: '9a1e0000-0000-4000-8000-000000026007',
  otherTool: '9a1e0000-0000-4000-8000-000000026008',
} as const

type Sql = ReturnType<typeof postgres>

let anchor: TestDb
let db: Sql
let dbName = ''
let regionId = ''
let unitId = ''
let adminId = ''
let linesBefore = new Map<string, number>()

async function one<T extends Record<string, unknown>>(rows: PromiseLike<T[]>): Promise<T> {
  const [row] = await rows
  if (!row) throw new Error('expected a row')
  return row
}

async function card(
  id: string,
  opts: { effective: string; basis?: string; region?: string | null; unit?: string | null; retired?: boolean; scope?: string; version?: number },
): Promise<void> {
  await db`
    INSERT INTO rate_card (id, scope_key, effective, basis, provenance, version, created_by, region_id, cou_id, retired_at)
    VALUES (${id}::uuid, ${opts.scope ?? CLAUDE}, ${opts.effective}::tstzrange, ${opts.basis ?? 'list'},
            ${db.json({ source: 'admin' })}, ${opts.version ?? 2}, ${adminId}::uuid,
            ${opts.region ?? null}::uuid, ${opts.unit ?? null}::uuid,
            ${opts.retired ? '2026-06-01T00:00:00Z' : null}::timestamptz)`
  await db`
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes)
    VALUES (${id}::uuid, 'input', 1000000, 3.00, NULL, 'fallback'),
           (${id}::uuid, 'output', 1000000, 15.00, NULL, 'fallback')`
}

const modelsOn = async (id: string): Promise<string[]> =>
  (await db<{ model: string }[]>`SELECT DISTINCT model FROM rate_line WHERE rate_card_id = ${id}::uuid AND model IS NOT NULL`)
    .map((r) => r.model)
    .filter((m) => NEW_MODELS.includes(m))
    .sort()

const lineCount = async (id: string): Promise<number> =>
  Number((await one(db<{ n: string }[]>`SELECT count(*)::text AS n FROM rate_line WHERE rate_card_id = ${id}::uuid`)).n)

const auditsFor = (id: string) =>
  db<{ actor_system: string; actor_teammate_id: string | null; subject_kind: string; payload: { models: string[]; lines: { unit: string; model: string; unit_qty: number; unit_cost_usd: string }[] } }[]>`
    SELECT actor_system, actor_teammate_id::text AS actor_teammate_id, subject_kind, payload
      FROM audit_event WHERE event_type = 'rate-card-lines-added' AND subject_id = ${id}::uuid`

beforeAll(async () => {
  anchor = await startTestDb()
  dbName = `tokenscope_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const admin = postgres(anchor.url, { max: 1 })
  try {
    await admin.unsafe(`CREATE DATABASE ${dbName}`)
  } finally {
    await admin.end({ timeout: 5 })
  }
  const url = new URL(anchor.url)
  url.pathname = `/${dbName}`
  db = postgres(url.toString(), { max: 4, idle_timeout: 5, connection: { TimeZone: 'UTC' } })
  await applyMigrations(db, { before: MIGRATION })

  regionId = (await one(db<{ id: string }[]>`INSERT INTO region (code, display_name) VALUES ('mig', 'MIG') RETURNING id::text AS id`)).id
  unitId = (await one(db<{ id: string }[]>`
    INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'mig'::ltree, 'default', 'MIG', 'bu', true) RETURNING id::text AS id`)).id
  adminId = (await one(db<{ id: string }[]>`
    INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id)
    VALUES ('oid-mig-admin', 'admin@mig.test', 'Mig Admin', ${regionId}::uuid, ${unitId}::uuid) RETURNING id::text AS id`)).id

  await card(CARD.replacement, { effective: '[2099-01-01,2100-01-01)' })
  await card(CARD.partlyPriced, { effective: '[2100-01-01,2101-01-01)', version: 3 })
  await db`
    INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes)
    VALUES (${CARD.partlyPriced}::uuid, 'input', 1000000, 3.50, 'claude-opus-5-5', 'Admin price')`
  await card(CARD.negotiated, { effective: '[2101-01-01,2102-01-01)', basis: 'negotiated', version: 4 })
  await card(CARD.ended, { effective: '[2025-01-01,2026-01-01)', version: 1 })
  await card(CARD.retired, { effective: '[2026-01-01,2099-01-01)', retired: true })
  await card(CARD.region, { effective: '[2026-01-01,2099-01-01)', region: regionId, version: 1 })
  await card(CARD.businessUnit, { effective: '[2026-01-01,2099-01-01)', region: regionId, unit: unitId, version: 1 })
  await card(CARD.otherTool, { effective: '[2026-01-01,2099-01-01)', scope: 'openai:codex', version: 1 })

  linesBefore = new Map(await Promise.all(Object.values(CARD).map(async (id) => [id, await lineCount(id)] as const)))

  await applyMigrations(db, { from: MIGRATION, before: NEXT })
}, 240_000)

afterAll(async () => {
  if (db) await db.end({ timeout: 5 })
  if (anchor) {
    const admin = postgres(anchor.url, { max: 1 })
    try {
      if (dbName) await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    await stopTestDb(anchor)
  }
}, 60_000)

describe('0260 adds the current Claude list lines to the cards the costing worker prices with', () => {
  it('starts from the default card as 0004 and 0061 left it: live, organisation-wide, list, 24 lines', async () => {
    const row = await one(db<{ basis: string; region_id: string | null; cou_id: string | null; retired_at: string | null }[]>`
      SELECT basis, region_id::text AS region_id, cou_id::text AS cou_id, retired_at::text AS retired_at
        FROM rate_card WHERE id = ${CARD.kept}::uuid`)
    expect(row).toEqual({ basis: 'list', region_id: null, cou_id: null, retired_at: null })
    expect(linesBefore.get(CARD.kept)).toBe(24)
  })

  it('adds all four models to the kept default card, 16 lines at list price', async () => {
    expect(await modelsOn(CARD.kept)).toEqual(NEW_MODELS)
    expect(await lineCount(CARD.kept)).toBe(40)
    const opus = await db<{ unit: string; unit_cost_usd: string; unit_qty: string }[]>`
      SELECT unit, trim_scale(unit_cost_usd)::text AS unit_cost_usd, trim_scale(unit_qty)::text AS unit_qty
        FROM rate_line WHERE rate_card_id = ${CARD.kept}::uuid AND model = 'claude-opus-5-5' ORDER BY unit`
    expect(opus).toEqual([
      { unit: 'cache-read', unit_cost_usd: '0.2', unit_qty: '1000000' },
      { unit: 'cache-write', unit_cost_usd: '5', unit_qty: '1000000' },
      { unit: 'input', unit_cost_usd: '4', unit_qty: '1000000' },
      { unit: 'output', unit_cost_usd: '20', unit_qty: '1000000' },
    ])
  })

  it("adds them to an Admin's organisation-wide list card that is live or starts later", async () => {
    expect(await modelsOn(CARD.replacement)).toEqual(NEW_MODELS)
    expect(await lineCount(CARD.replacement)).toBe(linesBefore.get(CARD.replacement)! + 16)
  })

  it('leaves a model the card already prices in any unit alone, and adds the others', async () => {
    expect(await modelsOn(CARD.partlyPriced)).toEqual(NEW_MODELS)
    const opus = await db<{ unit: string; unit_cost_usd: string }[]>`
      SELECT unit, trim_scale(unit_cost_usd)::text AS unit_cost_usd
        FROM rate_line WHERE rate_card_id = ${CARD.partlyPriced}::uuid AND model = 'claude-opus-5-5'`
    expect(opus).toEqual([{ unit: 'input', unit_cost_usd: '3.5' }])
    expect(await lineCount(CARD.partlyPriced)).toBe(linesBefore.get(CARD.partlyPriced)! + 12)
  })

  it.each([
    ['a retired card', CARD.retired],
    ['a region card', CARD.region],
    ['a Business Unit card', CARD.businessUnit],
    ['a negotiated card', CARD.negotiated],
    ['a card whose range has ended', CARD.ended],
    ["another tool's card", CARD.otherTool],
  ])('adds nothing to %s', async (_name, id) => {
    expect(await modelsOn(id)).toEqual([])
    expect(await lineCount(id)).toBe(linesBefore.get(id))
    expect(await auditsFor(id)).toEqual([])
  })

  it('writes one audit event per card it changed, by the migration, naming the lines it added', async () => {
    const all = await db<{ subject_id: string }[]>`
      SELECT subject_id::text AS subject_id FROM audit_event WHERE event_type = 'rate-card-lines-added'`
    expect(all.map((r) => r.subject_id).sort()).toEqual([CARD.kept, CARD.replacement, CARD.partlyPriced].sort())

    const [kept] = await auditsFor(CARD.kept)
    expect(kept).toMatchObject({ actor_system: 'migration:0260', actor_teammate_id: null, subject_kind: 'rate-card' })
    expect(kept!.payload.models).toEqual(NEW_MODELS)
    expect(kept!.payload.lines).toHaveLength(16)
    expect(kept!.payload.lines).toContainEqual({ unit: 'output', model: 'claude-fable-5-2', unit_qty: 1000000, unit_cost_usd: '40' })

    const [partly] = await auditsFor(CARD.partlyPriced)
    expect(partly!.payload.models).toEqual(NEW_MODELS.filter((m) => m !== 'claude-opus-5-5'))
    expect(partly!.payload.lines.map((l) => `${l.model}/${l.unit}`)).toEqual(
      NEW_MODELS.filter((m) => m !== 'claude-opus-5-5').flatMap((m) => UNITS.map((u) => `${m}/${u}`)),
    )
  })

  it('adds nothing and audits nothing when it runs again', async () => {
    const lines = await db`SELECT rate_card_id::text, unit, model, unit_cost_usd::text FROM rate_line ORDER BY rate_card_id, unit, model`
    const audits = await db`SELECT id::text FROM audit_event ORDER BY id`
    await applyMigrations(db, { from: MIGRATION, before: NEXT })
    expect(await db`SELECT rate_card_id::text, unit, model, unit_cost_usd::text FROM rate_line ORDER BY rate_card_id, unit, model`).toEqual(lines)
    expect(await db`SELECT id::text FROM audit_event ORDER BY id`).toEqual(audits)
  })
})
