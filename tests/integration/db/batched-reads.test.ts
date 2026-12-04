// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { sql, type SQL } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { batchedReads, type WithDialect } from '../../../server/db/batched-reads'
import {
  requestTimingStorage,
  createRequestTimingStore,
  timePhase,
} from '../../../server/observability/request-timing'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

function counted() {
  const spy = vi.spyOn(t.db, 'execute')
  return { spy, done: () => spy.mockRestore() }
}

describe('batchedReads', () => {
  it('a wave of reads is ONE statement, and each caller gets its own rows in its own order', async () => {
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      const [one, many, none] = await Promise.all([
        b.execute<{ n: number; label: string }>(sql`SELECT 7::int AS n, ${'seven'}::text AS label`),
        b.execute<{ g: number }>(sql`SELECT g::int AS g FROM generate_series(1, 5) g ORDER BY g DESC`),
        b.execute<{ x: number }>(sql`SELECT 1 AS x WHERE false`),
      ])
      expect(spy).toHaveBeenCalledTimes(1)
      expect([...one]).toEqual([{ n: 7, label: 'seven' }])
      expect([...many].map((r) => r.g)).toEqual([5, 4, 3, 2, 1])
      expect([...none]).toEqual([])
    } finally {
      done()
    }
  })

  it('a read that waits for another lands in the next wave: statements = waves', async () => {
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      await Promise.all([
        b.execute(sql`SELECT 1 AS a`).then(() => b.execute(sql`SELECT 2 AS b`)),
        b.execute(sql`SELECT 3 AS c`),
      ])
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      done()
    }
  })

  it('values through a batch: the type changes the header names, and nothing else', async () => {
    const q = sql`SELECT 12.50::numeric AS money, COUNT(*) AS n, 3::int AS i, true AS ok,
                         '2026-07-03'::date AS d, '2026-07-03T01:02:03.5Z'::timestamptz AS ts,
                         'txt'::text AS s, '{"k": 1}'::jsonb AS j
                    FROM generate_series(1, 2)`
    const b = batchedReads(t.db)
    const [[viaBatch]] = await Promise.all([b.execute<Record<string, unknown>>(q), b.execute(sql`SELECT 1`)])
    expect(viaBatch).toEqual({
      money: 12.5,
      n: 2,
      i: 3,
      ok: true,
      d: '2026-07-03',
      ts: '2026-07-03T01:02:03.5+00:00',
      s: 'txt',
      j: { k: 1 },
    })
    const [native] = [...(await t.db.execute<Record<string, unknown>>(q))]
    expect(Number(native!.money)).toBe(Number(viaBatch!.money))
    expect(Number(native!.n)).toBe(Number(viaBatch!.n))
  })

  it('a wave of one read comes back the same way as a larger wave: values never depend on siblings', async () => {
    const b = batchedReads(t.db)
    const [row] = [...(await b.execute<{ money: unknown }>(sql`SELECT 12.50::numeric AS money`))]
    expect(row!.money).toBe(12.5)
  })

  it('a write or a locking read is not batched: it is sent on its own', async () => {
    await t.client`CREATE TABLE batched_reads_probe (v int)`
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      await Promise.all([
        b.execute(sql`INSERT INTO batched_reads_probe (v) VALUES (1)`),
        b.execute(sql`SELECT v FROM batched_reads_probe FOR UPDATE`),
        b.execute(sql`SELECT 1 AS a`),
        b.execute(sql`SELECT 2 AS b`),
      ])
      expect(spy).toHaveBeenCalledTimes(3)
    } finally {
      done()
    }
  })

  it('a data-modifying CTE is sent on its own, even with a comment hiding the keyword', async () => {
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      await Promise.all([
        b.execute(sql.raw('WITH x AS (DELETE/*why*/FROM batched_reads_probe RETURNING v) SELECT * FROM x')),
        b.execute(sql`SELECT 1 AS a`),
        b.execute(sql`SELECT 2 AS b`),
      ])
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      done()
    }
  })

  it('a read built and never awaited is never sent (lazy, as drizzle is)', async () => {
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      void b.execute(sql`SELECT 1 / 0 AS never`)
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      expect(spy).not.toHaveBeenCalled()
    } finally {
      done()
    }
  })

  it('an error in one read reaches every caller of its wave', async () => {
    const b = batchedReads(t.db)
    const results = await Promise.allSettled([
      b.execute(sql`SELECT 1 / 0 AS boom`),
      b.execute(sql`SELECT 1 AS fine`),
    ])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
  })

  it('everything other than execute is the real handle', async () => {
    const b = batchedReads(t.db)
    expect(typeof b.select).toBe('function')
    expect(typeof b.transaction).toBe('function')
  })

  for (const slowAt of [0, 1]) {
    it(`inside a timed request, each read's own time is recorded on its own label (slow read at ${slowAt + 1})`, async () => {
      const store = createRequestTimingStore()
      const { spy, done } = counted()
      try {
        const b = batchedReads(t.db)
        const slow = sql`SELECT 1 AS a FROM pg_sleep(0.3)`
        const fast = sql`SELECT 2 AS a`
        const rows = await requestTimingStorage.run(store, () =>
          timePhase('probe', () =>
            Promise.all((slowAt === 0 ? [slow, fast] : [fast, slow]).map((q) => b.execute<{ a: number }>(q))),
          ),
        )
        expect(spy).toHaveBeenCalledTimes(1)
        expect(rows.map((r) => [...r][0]?.a)).toEqual(slowAt === 0 ? [1, 2] : [2, 1])
        const reads = store.reads ?? []
        expect(reads.map((r) => r.label)).toEqual(['probe-1', 'probe-2'])
        expect(reads[slowAt]!.ms).toBeGreaterThanOrEqual(280)
        expect(reads[1 - slowAt]!.ms).toBeLessThan(100)
      } finally {
        done()
      }
    })
  }

  it('a read returned straight out of a phase keeps that phase in its label', async () => {
    const store = createRequestTimingStore()
    const b = batchedReads(t.db)
    await requestTimingStorage.run(store, async () => {
      await timePhase('direct', () => b.execute(sql`SELECT 1 AS a`) as unknown as Promise<unknown>)
      await b.execute(sql`SELECT 2 AS a`)
    })
    expect((store.reads ?? []).map((r) => r.label)).toEqual(['direct-1', 'other-1'])
  })

  it('outside a timed request the statement carries no clock readings', async () => {
    const { spy, done } = counted()
    try {
      const b = batchedReads(t.db)
      await Promise.all([b.execute(sql`SELECT 1 AS a`), b.execute(sql`SELECT 2 AS b`)])
      expect(spy).toHaveBeenCalledTimes(1)
      const text = (t.db as unknown as WithDialect).dialect.sqlToQuery(spy.mock.calls[0]![0] as SQL).sql
      expect(text).not.toMatch(/clock_timestamp/)
    } finally {
      done()
    }
  })
})
