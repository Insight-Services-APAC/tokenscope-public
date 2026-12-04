// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'drizzle-orm'
import {
  reportMonthFloor,
  confirmBelowFloor,
  resetMonthFloorCache,
  monthFloorCacheSize,
  MONTH_FLOOR_TTL_MS,
} from '../../../server/reporting/month-floor'

type FloorTx = Parameters<typeof reportMonthFloor>[0]
function stubTx(floors: (string | null)[]) {
  const calls: unknown[] = []
  let i = 0
  const tx = {
    execute: vi.fn(async (q: unknown) => {
      calls.push(q)
      const v = floors[Math.min(i, floors.length - 1)]
      i += 1
      return [{ floor_month: v }]
    }),
  }
  return { calls, tx: tx as unknown as FloorTx }
}

beforeEach(() => {
  resetMonthFloorCache()
})

describe('reportMonthFloor', () => {
  it('queries once and serves the cached value within the TTL', async () => {
    const { tx, calls } = stubTx(['2026-01'])
    const a = await reportMonthFloor(tx, { key: 'k', where: null }, { now: 1_000, ttlMs: MONTH_FLOOR_TTL_MS })
    const b = await reportMonthFloor(tx, { key: 'k', where: null }, { now: 1_000 + 60_000, ttlMs: MONTH_FLOOR_TTL_MS })
    expect(a).toBe('2026-01')
    expect(b).toBe('2026-01')
    expect(calls.length).toBe(1)
  })

  it('re-queries once the TTL has elapsed, so an archived month is picked up', async () => {
    const { tx, calls } = stubTx(['2026-01', '2026-02'])
    const a = await reportMonthFloor(tx, { key: 'k', where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })
    const b = await reportMonthFloor(tx, { key: 'k', where: null }, { now: MONTH_FLOOR_TTL_MS, ttlMs: MONTH_FLOOR_TTL_MS })
    expect(a).toBe('2026-01')
    expect(b).toBe('2026-02')
    expect(calls.length).toBe(2)
  })

  it('does NOT share a value between different scopes', async () => {
    const { tx, calls } = stubTx(['2026-01', '2026-06'])
    const global = await reportMonthFloor(tx, { key: 'across:global', where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })
    const scoped = await reportMonthFloor(
      tx,
      { key: 'cost-centres:abc', where: sql`u.cost_owning_unit_id = ANY(ARRAY['abc'])` },
      { now: 0, ttlMs: MONTH_FLOOR_TTL_MS },
    )
    expect(global).toBe('2026-01')
    expect(scoped).toBe('2026-06')
    expect(calls.length).toBe(2)
    expect(monthFloorCacheSize()).toBe(2)
  })

  it('caches a null floor, so an empty scope does not re-scan every request', async () => {
    const { tx, calls } = stubTx([null])
    expect(await reportMonthFloor(tx, { key: 'empty', where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })).toBeNull()
    expect(await reportMonthFloor(tx, { key: 'empty', where: null }, { now: 1, ttlMs: MONTH_FLOOR_TTL_MS })).toBeNull()
    expect(calls.length).toBe(1)
  })

  it('bounds the cache so a pathological caller cannot grow it without limit', async () => {
    const { tx } = stubTx(['2026-01'])
    for (let i = 0; i < 300; i += 1) {
      await reportMonthFloor(tx, { key: `scope-${i}`, where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })
    }
    expect(monthFloorCacheSize()).toBeLessThanOrEqual(256)
  })

  it('collapses concurrent cold misses into ONE scan', async () => {
    const { tx, calls } = stubTx(['2026-05'])
    const all = await Promise.all(
      Array.from({ length: 8 }, () =>
        reportMonthFloor(tx, { key: 'hot', where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS }),
      ),
    )
    expect(all.every((v) => v === '2026-05')).toBe(true)
    expect(calls.length).toBe(1)
  })

  it('applies the scope predicate rather than silently reading whole-company', async () => {
    const { tx, calls } = stubTx(['2026-03'])
    await reportMonthFloor(tx, { key: 'k', where: sql`u.region_id = 'r1'` }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })
    expect(JSON.stringify(calls[0])).toContain('region_id')
  })
})

describe('one implementation, not four', () => {
  const strip = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const read = (f: string) => strip(readFileSync(resolve(__dirname, '../../..', f), 'utf8'))

  const FLOOR_VIA: Record<string, string> = {
    'server/reporting/regional.ts': 'server/reporting/engine/kpis.ts',
    'server/reporting/across-regions.ts': 'server/reporting/engine/kpis.ts',
    'server/reporting/cost-centres.ts': 'server/reporting/month-floor.ts',
  }
  const specifier = (file: string) => `./${file.replace('server/reporting/', '').replace(/\.ts$/, '')}`

  it.each(Object.keys(FLOOR_VIA))('%s no longer computes its own month floor', (file) => {
    const code = read(file)
    expect(code).not.toMatch(/MIN\(\s*u?\.?ts_event\s*\)[\s\S]{0,40}YYYY-MM'/)
    const via = FLOOR_VIA[file]!
    expect(code, `${file} must import ${via}`).toContain(specifier(via))
    expect(read(via), `${via} must be the one that calls the helper`).toContain('reportMonthFloor')
  })

  it('the helper holds exactly the two forms of that one query', () => {
    const code = read('server/reporting/month-floor.ts')
    const floors = code.match(/to_char\(MIN\(day\), 'YYYY-MM'\)/g) ?? []
    expect(floors.length).toBe(2)
  })
})

describe('confirmBelowFloor — the cache may never deny an answer', () => {
  it('re-reads uncached and clears a rejection the stale value would have made', async () => {
    const { tx, calls } = stubTx(['2026-03', '2026-01'])
    const cached = await reportMonthFloor(
      tx,
      { key: 's', where: null },
      { now: 0, ttlMs: MONTH_FLOOR_TTL_MS },
    )
    expect(cached).toBe('2026-03')
    const verdict = await confirmBelowFloor(tx, { key: 's', where: null }, '2026-01')
    expect(verdict).toBeNull()
    expect(calls.length).toBe(2)
  })

  it('still reports a genuinely-below-floor month, so the guard keeps working', async () => {
    const { tx } = stubTx(['2026-03'])
    const verdict = await confirmBelowFloor(tx, { key: 's2', where: null }, '2026-01')
    expect(verdict).toBe('2026-03')
  })

  it('refreshes the cache with what it read, so the next request is fast and correct', async () => {
    const { tx, calls } = stubTx(['2026-03', '2026-01'])
    await reportMonthFloor(tx, { key: 's3', where: null }, { now: 0, ttlMs: MONTH_FLOOR_TTL_MS })
    await confirmBelowFloor(tx, { key: 's3', where: null }, '2026-01')
    const after = await reportMonthFloor(
      tx,
      { key: 's3', where: null },
      { ttlMs: MONTH_FLOOR_TTL_MS },
    )
    expect(after).toBe('2026-01')
    expect(calls.length).toBe(2)
  })
})

describe('the VITEST default-TTL guard', () => {
  it("parses VITEST as a value, not as mere presence", () => {
    const src = readFileSync(
      resolve(__dirname, '../../..', 'server/reporting/month-floor.ts'),
      'utf8',
    )
    expect(src).toContain("process.env.VITEST === 'true'")
    expect(src).not.toMatch(/process\.env\.VITEST\s*\?/)
  })
})
