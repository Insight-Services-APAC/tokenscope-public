// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { wholeCompanyFinance } from '../../../server/reporting/engine/scope'
import { fetchTierExposure } from '../../../server/reporting/engine/tier-exposure'
import { fetchBilledAxis, BILLED_AXES } from '../../../server/reporting/engine/billed-axis'
import { teammateClaudeWindow } from '../../../server/usage/me-usage-window'
import { PROVIDER_DETAIL_NOTE } from '../../../shared/reports/provider-detail-floor'


const FLOOR = '2026-02-01'
const REGION = '9a1e0000-0000-4000-8000-0000000c0001'
const UNIT = '9a1e0000-0000-4000-8000-0000000c00a1'
const PERSON = '9a1e0000-0000-4000-8000-0000000c00a2'

let t: TestDb

async function fact(date: string, model: string, usd: number): Promise<void> {
  await t.client`
    INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, region_id, org_unit_id, cost_owning_unit_id)
    VALUES ('test-floor', 'anthropic', ${PERSON}::uuid, ${date}::date, 'claude-code', ${model}, 'tokens', ${usd},
            ${REGION}::uuid, ${UNIT}::uuid, ${UNIT}::uuid)`
}

const window = (from: string, to: string) => ({ startIso: `${from}T00:00:00.000Z`, endIso: `${to}T00:00:00.000Z` })

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (id, code, display_name) VALUES (${REGION}::uuid, 'df', 'Detail floor')`
  await t.client`
    INSERT INTO org_unit (id, region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${UNIT}::uuid, ${REGION}::uuid, 'dfu', 'dfu', 'DF unit', 'bu', TRUE)`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id)
    VALUES (${PERSON}::uuid, 'oid-df', 'df@df.test', 'DF', ${REGION}::uuid, ${UNIT}::uuid)`
  await fact('2026-03-10', 'claude-opus-5', 100)
  await fact('2026-03-11', 'claude-sonnet-5', 40)
  await fact('2026-01-10', 'claude-opus-5', 1000)
  await t.client`UPDATE provider_usage_archive_state SET archived_through = ${FLOOR}::date WHERE id = 'singleton'`
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('billed drivers axis at the archive floor', () => {
  it('a window wholly above the floor carries no note', async () => {
    const r = await fetchBilledAxis(t.db as never, sql`TRUE`, window('2026-03-01', '2026-04-01') as never, 'model')
    expect(r.billedLane.detailNote).toBeUndefined()
    expect(r.headlineUsd).toBe(140)
  })

  it('a window crossing the floor is clipped at it, says so, and never counts the older rows', async () => {
    for (const axis of BILLED_AXES) {
      const r = await fetchBilledAxis(t.db as never, sql`TRUE`, window('2026-01-01', '2026-04-01') as never, axis)
      expect(r.billedLane.detailFrom, axis).toBe(FLOOR)
      expect(r.billedLane.detailNote, axis).toBe(PROVIDER_DETAIL_NOTE)
      expect(r.headlineUsd, axis).toBe(140)
    }
  })

  it('a window wholly below the floor has no model split at all, only the note', async () => {
    const r = await fetchBilledAxis(t.db as never, sql`TRUE`, window('2026-01-01', '2026-01-20') as never, 'model')
    expect(r.rows).toEqual([])
    expect(r.headlineUsd).toBe(0)
    expect(r.billedLane.detailNote).toBe(PROVIDER_DETAIL_NOTE)
    expect(r.billedLane.availability).not.toBe('present')
    expect(r.billedLane.detailRetired).toBe(true)
  })

  it('a window crossing the floor is not marked retired', async () => {
    const r = await fetchBilledAxis(t.db as never, sql`TRUE`, window('2026-01-01', '2026-04-01') as never, 'model')
    expect(r.billedLane.detailRetired).toBeFalsy()
  })
})

describe('web-search count in the personal usage window', () => {
  // why(invariant): the web-search rows cost nothing, so they never add to the banded spend the tier exposure tests below read from the same database.
  it('a range crossing the floor says not kept, never a partial count', async () => {
    await t.client`
      INSERT INTO provider_usage_fact
        (source, provider, teammate_id, date, tool, model, cost_type, cost_usd, web_search_requests)
      VALUES ('test-floor', 'anthropic', ${PERSON}::uuid, '2026-01-12'::date, 'claude-code', 'claude-opus-5', 'tokens', 0, 7),
             ('test-floor', 'anthropic', ${PERSON}::uuid, '2026-03-12'::date, 'claude-code', 'claude-opus-5', 'tokens', 0, 3)`
    const w = await teammateClaudeWindow(
      t.db as never,
      PERSON,
      { startIso: '2026-01-01T00:00:00.000Z', endIso: '2026-04-01T00:00:00.000Z' } as never,
      { from: '2026-01-01', to: '2026-03-31' },
    )
    expect(w.webSearches).toBeNull()
    expect(w.webSearchesNote).toBe(PROVIDER_DETAIL_NOTE)
  })

  it('a range wholly above the floor still counts, with no note', async () => {
    const w = await teammateClaudeWindow(
      t.db as never,
      PERSON,
      { startIso: '2026-03-01T00:00:00.000Z', endIso: '2026-04-01T00:00:00.000Z' } as never,
      { from: '2026-03-01', to: '2026-03-31' },
    )
    expect(w.webSearches).toBe(3)
    expect(w.webSearchesNote).toBeNull()
  })
})

describe('tier exposure at the archive floor', () => {
  it('a crossing window is clipped, carries the note, and the bands hold only held months', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, window('2026-01-01', '2026-04-01'))
    expect(e.detailFrom).toBe(FLOOR)
    expect(e.detailNote).toBe(PROVIDER_DETAIL_NOTE)
    const anthropic = e.providers.find((p) => p.provider === 'anthropic')!
    expect(anthropic.bandedSpendUsd).toBe(140)
    expect(e.window.from).toBe(FLOOR)
  })

  it('a window wholly below the floor has no bands', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, window('2026-01-01', '2026-01-20'))
    expect(e.detailNote).toBe(PROVIDER_DETAIL_NOTE)
    expect(e.detailRetired).toBe(true)
    for (const p of e.providers) expect(p.bandedSpendUsd).toBe(0)
  })

  it('a window above the floor has no note', async () => {
    const e = await fetchTierExposure(t.db, wholeCompanyFinance, window('2026-03-01', '2026-04-01'))
    expect(e.detailNote).toBeUndefined()
  })
})
