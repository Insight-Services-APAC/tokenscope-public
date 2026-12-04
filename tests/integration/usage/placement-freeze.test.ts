// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
})

async function updateSetList(file: string, marker: string): Promise<string> {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(file, 'utf8')
  const at = src.indexOf(marker)
  expect(at, `marker not found in ${file} — the test is stale, not the code`).toBeGreaterThan(-1)
  const from = src.indexOf('DO UPDATE SET', at)
  return src.slice(from, src.indexOf('RETURNING', from))
}

describe('residual placement freezes at first write', () => {
  it('unaccounted_usage does not refresh region_id or org_unit_id', async () => {
    const setList = await updateSetList(
      'server/usage/unaccounted-reconciliation.ts',
      'ON CONFLICT (teammate_id, day, tool)',
    )
    expect(setList).toContain('cost_usd = EXCLUDED.cost_usd')
    expect(setList).not.toContain('region_id')
    expect(setList).not.toContain('org_unit_id')
  })

  it('over_emission does not refresh region_id or org_unit_id', async () => {
    const setList = await updateSetList(
      'server/usage/over-emission-detection.ts',
      'ON CONFLICT (teammate_id, day, tool)',
    )
    expect(setList).toContain('over_usd = EXCLUDED.over_usd')
    expect(setList).not.toContain('region_id')
    expect(setList).not.toContain('org_unit_id')
  })

  it('the columns are still STAMPED on first write', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of [
      'server/usage/unaccounted-reconciliation.ts',
      'server/usage/over-emission-detection.ts',
    ]) {
      const src = readFileSync(f, 'utf8')
      expect(src).toMatch(/INSERT INTO (unaccounted_usage|over_emission) \([^)]*region_id[^)]*org_unit_id/)
    }
  })
})
