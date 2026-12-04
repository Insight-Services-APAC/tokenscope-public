// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { workerRun } from '../../../drizzle/schema'
import { dispatchWorker } from '../../../server/workers/dispatch'
import { acquireWorkerDispatchLock, DISPATCH_LOCK_POOL_MAX } from '../../../server/workers/dispatch-lock'
import type { WorkerEntry, WorkerRunContext } from '../../../server/workers/registry'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function entry(name: string, run: WorkerEntry['run']): WorkerEntry {
  return { name, run, recommendedCron: '* * * * *', description: 'test worker' }
}

async function latestRun(name: string) {
  const [row] = await t.db.select().from(workerRun).where(eq(workerRun.workerName, name)).limit(1)
  return row
}

describe('dispatchWorker', () => {
  it('happy path: runs the worker, returns its result, records success + rows', async () => {
    const name = 'test-dispatch-ok'
    const out = await dispatchWorker(t.db, entry(name, async () => ({ rowsWritten: 4 })))
    expect(out.worker).toBe(name)
    expect(typeof out.duration_ms).toBe('number')
    expect((out.result as { rowsWritten: number }).rowsWritten).toBe(4)

    const row = await latestRun(name)
    expect(row?.status).toBe('success')
    expect(row?.rowsAffected).toBe(4)
  })

  it('threads runId + opts through to the worker', async () => {
    const name = 'test-dispatch-ctx'
    let seen: WorkerRunContext | undefined
    await dispatchWorker(
      t.db,
      entry(name, async (_db, ctx) => {
        seen = ctx
        return {}
      }),
      { deepRescan: true },
    )
    expect(seen?.opts).toEqual({ deepRescan: true })
    expect(typeof seen?.runId).toBe('string')
  })

  it('failure: re-throws the worker error (never swallowed) and records failure', async () => {
    const name = 'test-dispatch-fail'
    await expect(
      dispatchWorker(t.db, entry(name, async () => {
        throw new Error('boom-from-worker')
      })),
    ).rejects.toThrow('boom-from-worker')

    const row = await latestRun(name)
    expect(row?.status).toBe('failure')
    expect(row?.error).toContain('boom-from-worker')
  })

  it('lock already held: throws 409 and does NOT run the worker', async () => {
    const name = 'test-dispatch-locked'
    const held = await acquireWorkerDispatchLock(t.db, name)
    expect(held.acquired).toBe(true)

    let ran = false
    try {
      await expect(
        dispatchWorker(t.db, entry(name, async () => {
          ran = true
          return {}
        })),
      ).rejects.toMatchObject({ statusCode: 409 })
    } finally {
      await held.release()
    }
    expect(ran).toBe(false)
    expect(await latestRun(name)).toBeUndefined()
  })

  it('a batch larger than the request pool completes — the lock never starves the pool it runs on', async () => {
    const poolMax = 4
    const batch = poolMax * 3
    expect(batch).toBeLessThanOrEqual(DISPATCH_LOCK_POOL_MAX)
    const names = Array.from({ length: batch }, (_, i) => `test-dispatch-batch-${i}`)

    let inFlight = 0
    let peak = 0
    const all = Promise.all(
      names.map((name) =>
        dispatchWorker(
          t.db,
          entry(name, async (db) => {
            inFlight += 1
            peak = Math.max(peak, inFlight)
            try {
              await db.execute(sql`SELECT pg_sleep(0.2)`)
            } finally {
              inFlight -= 1
            }
            return { rowsWritten: 1 }
          }),
        ),
      ),
    )
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('batch deadlocked: dispatches never completed')), 20_000),
    )
    const results = await Promise.race([all, timeout])
    expect(results).toHaveLength(batch)
    expect(peak).toBeGreaterThan(1)
    for (const name of names) expect((await latestRun(name))?.status).toBe('success')
  }, 30_000)
})
