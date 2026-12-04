// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import {
  recordWorkerRunStart,
  recordWorkerRunOutcome,
} from '../../../server/workers/run-health'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

let t: TestDb
let regionId: string

beforeAll(async () => {
  process.env.NUXT_SESSION_SECRET = 'worker-run-health-test-padded-to-thirty-two'
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  vi.resetModules()

  const [region] = await t.db
    .insert(schema.region)
    .values({ code: 'wrh', displayName: 'Worker-Run-Health Region' })
    .returning()
  regionId = region!.id
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function latestRun(workerName: string) {
  const rows = await t.client<
    {
      status: string
      duration_ms: number | null
      error: string | null
      finished_at: string | null
    }[]
  >`
    SELECT status, duration_ms, error, finished_at::text AS finished_at
      FROM worker_run
     WHERE worker_name = ${workerName}
     ORDER BY started_at DESC
     LIMIT 1
  `
  return rows[0]
}

async function dispatchWithBookkeeping(
  db: typeof t.db,
  name: string,
  run: () => Promise<unknown>,
): Promise<unknown> {
  const startedAt = Date.now()
  const runId = await recordWorkerRunStart(db, name)
  let result: unknown
  try {
    result = await run()
  } catch (err) {
    await recordWorkerRunOutcome(db, runId, {
      status: 'failure',
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
  await recordWorkerRunOutcome(db, runId, {
    status: 'success',
    durationMs: Date.now() - startedAt,
  })
  return result
}

describe('worker_run bookkeeping (record start + outcome)', () => {
  it('(a) a successful run records status=success + duration', async () => {
    const result = await dispatchWithBookkeeping(t.db, 'wrh-success', async () => {
      await new Promise((r) => setTimeout(r, 2))
      return { ok: true }
    })
    expect(result).toEqual({ ok: true })

    const run = await latestRun('wrh-success')
    expect(run?.status).toBe('success')
    expect(run?.duration_ms).toBeGreaterThanOrEqual(0)
    expect(run?.finished_at).not.toBeNull()
    expect(run?.error).toBeNull()
  })

  it('(b) a throwing worker records status=failure + error AND re-throws', async () => {
    const boom = new Error('joiner 504 from log-analytics')
    await expect(
      dispatchWithBookkeeping(t.db, 'wrh-fail', async () => {
        throw boom
      }),
    ).rejects.toThrow('joiner 504 from log-analytics')

    const run = await latestRun('wrh-fail')
    expect(run?.status).toBe('failure')
    expect(run?.error).toContain('joiner 504')
    expect(run?.finished_at).not.toBeNull()
  })

  it('(b2) the error is truncated to ~500 chars (never an unbounded blob)', async () => {
    const long = 'x'.repeat(2000)
    await expect(
      dispatchWithBookkeeping(t.db, 'wrh-fail-long', async () => {
        throw new Error(long)
      }),
    ).rejects.toThrow()
    const run = await latestRun('wrh-fail-long')
    expect(run?.error?.length).toBeLessThanOrEqual(500)
  })

  it('(c) a bookkeeping-insert failure does NOT break the worker', async () => {
    const brokenDb = {
      insert: () => {
        throw new Error('bookkeeping table is on fire')
      },
      update: () => {
        throw new Error('bookkeeping table is on fire')
      },
    } as unknown as typeof t.db

    let ran = false
    const result = await dispatchWithBookkeeping(brokenDb, 'wrh-broken', async () => {
      ran = true
      return { value: 42 }
    })
    expect(ran).toBe(true)
    expect(result).toEqual({ value: 42 })
    const run = await latestRun('wrh-broken')
    expect(run).toBeUndefined()
  })

  it('(c2) recordWorkerRunStart returns null when the insert throws', async () => {
    const brokenDb = {
      insert: () => {
        throw new Error('nope')
      },
    } as unknown as typeof t.db
    const id = await recordWorkerRunStart(brokenDb, 'wrh-x')
    expect(id).toBeNull()
    await expect(
      recordWorkerRunOutcome(brokenDb, null, { status: 'success', durationMs: 1 }),
    ).resolves.toBeUndefined()
  })
})

function makeEvent(initialSession: Session) {
  const cookies = new Map<string, string>()
  const headers: Record<string, string> = { host: 'localhost:3450' }
  const ev = {
    cookies,
    method: 'GET',
    path: '/api/v1/admin/diagnostics',
    context: { params: {} },
    node: {
      req: {
        method: 'GET',
        url: '/api/v1/admin/diagnostics',
        get headers() {
          const cookieHeader = Array.from(cookies.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ')
          return { ...headers, cookie: cookieHeader, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(name: string) {
          return this._headers[name.toLowerCase()]
        },
        setHeader(name: string, value: string | string[]) {
          this._headers[name.toLowerCase()] = value
        },
        removeHeader(name: string) {
          this._headers[name.toLowerCase()] = ''
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(ev as unknown as Parameters<typeof injectTestSession>[0], initialSession)
  return ev
}

function orgWideSession(): Session {
  return {
    teammateId: '00000000-0000-0000-0000-000000000001',
    email: 'finops@wrh.test',
    displayName: 'Finops',
    role: 'platform-admin',
    regionId,
    orgPath: 'wrh.svc',
  }
}

interface DiagResp {
  workers: {
    worker: string
    status: string
    consecutiveFailures: number
    rag: 'ok' | 'failing' | 'stale' | 'unknown'
    durationMs: number | null
    ageMinutes: number | null
    startedAgeMinutes: number | null
    finishedAt: string | null
    startedAt: string | null
  }[]
  lastSync: unknown[]
  postgres: { reachable: boolean }
  reads: {
    lastSync: { available: boolean; error?: string; errorCorrelationId?: string }
    pipeline: { available: boolean; error?: string; errorCorrelationId?: string }
    workers: { available: boolean; error?: string; errorCorrelationId?: string }
  }
}

async function insertRun(
  workerName: string,
  status: string,
  startedAtIso: string,
  durationMs: number | null = 10,
) {
  await t.client`
    INSERT INTO worker_run (worker_name, status, started_at, finished_at, duration_ms)
    VALUES (
      ${workerName}, ${status}, ${startedAtIso}::timestamptz,
      ${status === 'running' ? null : startedAtIso}::timestamptz, ${durationMs}
    )
  `
}

describe('GET /api/v1/admin/diagnostics — workers block', () => {
  async function loadHandler() {
    vi.resetModules()
    return (await import('../../../server/api/v1/admin/diagnostics/index.get'))
      .default as (event: unknown) => Promise<DiagResp>
  }

  it('(d) reports a worker with trailing failures as failing, a healthy one as ok', async () => {
    await insertRun('diag-healthy', 'success', '2026-06-05T10:00:00Z')
    await insertRun('diag-failing', 'success', '2026-06-05T08:00:00Z')
    await insertRun('diag-failing', 'failure', '2026-06-05T09:00:00Z')
    await insertRun('diag-failing', 'failure', '2026-06-05T10:00:00Z')
    await insertRun('diag-failing', 'failure', '2026-06-05T11:00:00Z')

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const healthy = result.workers.find((w) => w.worker === 'diag-healthy')
    const failing = result.workers.find((w) => w.worker === 'diag-failing')

    expect(healthy).toBeDefined()
    expect(healthy!.rag).toBe('ok')
    expect(healthy!.status).toBe('success')
    expect(healthy!.consecutiveFailures).toBe(0)

    expect(failing).toBeDefined()
    expect(failing!.rag).toBe('failing')
    expect(failing!.status).toBe('failure')
    expect(failing!.consecutiveFailures).toBe(3)
  })

  it('(d2) failures after a recent success count only the trailing streak', async () => {
    await insertRun('diag-streak', 'failure', '2026-06-05T07:00:00Z')
    await insertRun('diag-streak', 'success', '2026-06-05T08:00:00Z')
    await insertRun('diag-streak', 'failure', '2026-06-05T09:00:00Z')
    await insertRun('diag-streak', 'failure', '2026-06-05T10:00:00Z')

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const streak = result.workers.find((w) => w.worker === 'diag-streak')
    expect(streak!.rag).toBe('failing')
    expect(streak!.consecutiveFailures).toBe(2)
  })

  it('(d2b) a failure and a success with the same start time: the later id (the failure) decides, as in the latest-run pick', async () => {
    const at = '2026-06-05T11:00:00Z'
    await t.client`
      INSERT INTO worker_run (id, worker_name, status, started_at, finished_at, duration_ms) VALUES
        ('9a1e0000-0000-4000-8000-000000000001', 'diag-tie', 'success', ${at}::timestamptz, ${at}::timestamptz, 10),
        ('9a1e0000-0000-4000-8000-000000000002', 'diag-tie', 'failure', ${at}::timestamptz, ${at}::timestamptz, 10)`
    const handler = await loadHandler()
    const tie = (await handler(makeEvent(orgWideSession()))).workers.find((w) => w.worker === 'diag-tie')
    expect(tie!.status).toBe('failure')
    expect(tie!.consecutiveFailures).toBe(1)
    expect(tie!.rag).toBe('failing')
  })

  it('(d6) skipped (admin-disabled) resets the streak like success, and reads disabled — not failing, not ok', async () => {
    await insertRun('diag-disabled', 'failure', '2026-06-05T07:00:00Z')
    await insertRun('diag-disabled', 'failure', '2026-06-05T08:00:00Z')
    await insertRun('diag-disabled', 'failure', '2026-06-05T09:00:00Z')
    await insertRun('diag-disabled', 'skipped', '2026-06-05T10:00:00Z', 0)
    await insertRun('diag-disabled', 'skipped', '2026-06-05T10:30:00Z', 0)

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const w = result.workers.find((w) => w.worker === 'diag-disabled')
    expect(w!.status).toBe('skipped')
    expect(w!.consecutiveFailures).toBe(0)
    expect(w!.rag).toBe('disabled')
  })

  it('(d3) MEDIUM-1: a running row over ≥1 failure is failing with the trailing failure count', async () => {
    await insertRun('diag-killed', 'failure', '2026-06-05T08:00:00Z')
    await insertRun('diag-killed', 'failure', '2026-06-05T09:00:00Z')
    await insertRun('diag-killed', 'running', '2026-06-05T10:00:00Z')

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const killed = result.workers.find((w) => w.worker === 'diag-killed')
    expect(killed!.status).toBe('running')
    expect(killed!.rag).toBe('failing')
    expect(killed!.consecutiveFailures).toBe(2)
  })

  it('(d4) MEDIUM-1: a STALE running (old started_at, no failures beneath) is failing — wedged/killed', async () => {
    await insertRun('diag-wedged', 'running', '2020-01-01T00:00:00Z')

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const wedged = result.workers.find((w) => w.worker === 'diag-wedged')
    expect(wedged!.status).toBe('running')
    expect(wedged!.consecutiveFailures).toBe(0)
    expect(wedged!.rag).toBe('failing')
  })

  it('(d5) MEDIUM-1: a FRESH running (just started, no failures beneath) is NOT failing — in-progress', async () => {
    const justNow = new Date(Date.now() - 30_000).toISOString()
    await insertRun('diag-inflight', 'running', justNow, null)

    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))

    const inflight = result.workers.find((w) => w.worker === 'diag-inflight')
    expect(inflight!.status).toBe('running')
    expect(inflight!.consecutiveFailures).toBe(0)
    expect(inflight!.rag).not.toBe('failing')
    expect(inflight!.rag).toBe('ok')
  })

  it('a healthy request declares every read available', async () => {
    const handler = await loadHandler()
    const result = await handler(makeEvent(orgWideSession()))
    expect(Object.keys(result.reads).sort()).toEqual(['directoryRead', 'lastSync', 'pipeline', 'workers'])
    expect(result.reads.workers).toEqual({ available: true })
    expect(result.reads.lastSync).toEqual({ available: true })
    expect(result.reads.pipeline).toEqual({ available: true })
  })

  it('A FAILED WORKERS READ REPORTS UNAVAILABLE, NOT "no worker runs yet"', async () => {
    await t.client.unsafe('ALTER TABLE worker_run RENAME TO worker_run_hidden_by_test')
    try {
      const handler = await loadHandler()
      const result = await handler(makeEvent(orgWideSession()))
      expect(result.workers).toEqual([])
      expect(result.reads.workers.available).toBe(false)
      expect(result.reads.workers.error).toBe('relation-missing')
      expect(result.reads.workers.errorCorrelationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      )
      expect(JSON.stringify(result.reads.workers)).not.toContain('worker_run')
      expect(result.reads.lastSync).toEqual({ available: true })
      expect(result.reads.pipeline).toEqual({ available: true })
      expect(result.postgres.reachable).toBe(true)
    } finally {
      await t.client.unsafe('ALTER TABLE worker_run_hidden_by_test RENAME TO worker_run')
    }
  })
})
