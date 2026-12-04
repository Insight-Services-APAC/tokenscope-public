// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { stripComments } from '../../helpers/strip-comments'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import rawHandler, { redactStatementText } from '../../../server/api/v1/admin/diagnostics/db-performance.get'

const inject = vi.hoisted(() => ({ failCall: null as number | null, calls: 0 }))

vi.mock('../../../server/db/request-rls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/db/request-rls')>()
  return {
    ...actual,
    withRequestRls: async (...args: Parameters<typeof actual.withRequestRls>) => {
      inject.calls += 1
      if (inject.failCall !== null && inject.calls === inject.failCall) {
        throw Object.assign(new Error('relation "pg_statio_user_tables" does not exist'), {
          code: '42P01',
        })
      }
      return actual.withRequestRls(...args)
    },
  }
})

const handler = rawHandler as unknown as (event: unknown) => Promise<DbPerfResp>

interface ReadAvailability {
  available: boolean
  error?: string
  errorCorrelationId?: string
}
interface DbPerfResp {
  generatedAt: string
  topN: number
  budget: { statementTimeoutMs: number; perReadMs: number; deadlineMs: number; elapsedMs: number }
  statements: {
    extension: { preloaded: boolean | null; installed: boolean | null; ready: boolean; note: string }
    rows: { query: string; calls: number; totalMs: number }[]
  }
  sequentialScans: { table: string; seqScan: number; seqTupRead: number; idxScan: number; liveTuples: number; partitions: number }[]
  cache: { table: string; hitRatio: number | null; partitions: number }[]
  unusedIndexes: { minBytes: number; rows: { index: string; table: string; bytes: number }[] }
  sizes: { table: string; tableBytes: number; indexBytes: number; totalBytes: number; partitions: number }[]
  settings: { name: string; setting: string; display: string; source: string; pendingRestart: boolean }[]
  reads: {
    statements: ReadAvailability
    sequentialScans: ReadAvailability
    cache: ReadAvailability
    unusedIndexes: ReadAvailability
    sizes: ReadAvailability
    settings: ReadAvailability
  }
}

let t: TestDb
let regionId: string
let ouId: string
let devId: string
let adminId: string
let platformId: string

function ev(opts: { session: Session; query?: Record<string, string> }) {
  const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
  const path = `/api/v1/admin/diagnostics/db-performance${qs}`
  const e = {
    path,
    node: {
      req: {
        method: 'GET',
        url: path,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof handler>[0]
}

const session = (role: Session['role'], id: () => string, email: string): Session => ({
  teammateId: id(),
  email,
  displayName: role,
  role,
  regionId,
  orgPath: 'dbp.svc',
})
const dev = () => session('developer', () => devId, 'dbp-dev@x.test')
const admin = () => session('admin', () => adminId, 'dbp-admin@x.test')
const platform = () => session('platform-admin', () => platformId, 'dbp-pa@x.test')

const PROBE_TABLE = 'dbperf_unused_index_probe'
const PROBE_INDEX = 'dbperf_unused_index_probe_v_idx'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'dbp-r', displayName: 'DBP R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'dbp.svc', code: 'dbp-svc', displayName: 'Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  ouId = o!.id
  const mk = async (role: string, email: string, oid: string) => {
    const [row] = await t.db
      .insert(schema.teammate)
      .values({ entraOid: oid, email, role, regionId, orgUnitId: ouId })
      .returning()
    return row!.id
  }
  devId = await mk('developer', 'dbp-dev@x.test', 'oid-dbp-dev')
  adminId = await mk('admin', 'dbp-admin@x.test', 'oid-dbp-admin')
  platformId = await mk('platform-admin', 'dbp-pa@x.test', 'oid-dbp-pa')

  await t.client.unsafe(`CREATE TABLE ${PROBE_TABLE} (id int PRIMARY KEY, v text)`)
  await t.client.unsafe(
    `INSERT INTO ${PROBE_TABLE} SELECT g, 'padpadpadpadpadpadpad' || g FROM generate_series(1, 20000) g`,
  )
  await t.client.unsafe(`CREATE INDEX ${PROBE_INDEX} ON ${PROBE_TABLE} (v)`)
  await t.client.unsafe(`ANALYZE ${PROBE_TABLE}`)
  await t.client.unsafe(`SELECT count(*) FROM attribution_record`)
  await t.client.unsafe(`SELECT count(*) FROM ${PROBE_TABLE}`)
  await t.client.unsafe(`SELECT pg_stat_force_next_flush()`)
}, 180_000)

afterAll(async () => {
  await stopTestDb(t)
})

beforeEach(() => {
  inject.failCall = null
  inject.calls = 0
})

describe('GET /admin/diagnostics/db-performance — RBAC', () => {
  it('REJECTS a developer', async () => {
    await expect(handler(ev({ session: dev() }))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('REJECTS a region admin — this names every table and setting in the estate', async () => {
    await expect(handler(ev({ session: admin() }))).rejects.toMatchObject({ statusCode: 403 })
  })


  it('allows platform-admin', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })
})

describe('GET /admin/diagnostics/db-performance — every section answers', () => {
  it('returns all six sections, each declaring itself available', async () => {
    const res = await handler(ev({ session: platform() }))
    for (const key of ['statements', 'sequentialScans', 'cache', 'unusedIndexes', 'sizes', 'settings'] as const) {
      expect(res.reads[key], `reads.${key}`).toEqual({ available: true })
    }
    expect(res.sequentialScans.length).toBeGreaterThan(0)
    expect(res.cache.length).toBeGreaterThan(0)
    expect(res.sizes.length).toBeGreaterThan(0)
    for (const n of [
      'shared_buffers',
      'work_mem',
      'effective_cache_size',
      'max_connections',
      'log_min_duration_statement',
      'track_io_timing',
      'shared_preload_libraries',
    ]) {
      expect(res.settings.map((x) => x.name), `missing setting ${n}`).toContain(n)
    }
  })

  it('reports the seven settings an operator needs, with their restart state', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.settings.map((s) => s.name).sort()).toEqual([
      'effective_cache_size',
      'log_min_duration_statement',
      'max_connections',
      'shared_buffers',
      'shared_preload_libraries',
      'track_io_timing',
      'work_mem',
    ])
    const maxConn = res.settings.find((s) => s.name === 'max_connections')!
    expect(Number(maxConn.setting)).toBeGreaterThan(0)
    expect(maxConn.display).toBe(maxConn.setting)
    expect(res.settings.every((s) => typeof s.pendingRestart === 'boolean')).toBe(true)
  })

  it('names the never-scanned index that is big enough to matter, and not the primary key', async () => {
    const res = await handler(ev({ session: platform(), query: { top: '50' } }))
    const names = res.unusedIndexes.rows.map((r) => r.index)
    expect(names).toContain(PROBE_INDEX)
    const row = res.unusedIndexes.rows.find((r) => r.index === PROBE_INDEX)!
    expect(row.table).toBe(PROBE_TABLE)
    expect(row.bytes).toBeGreaterThanOrEqual(res.unusedIndexes.minBytes)
    expect(names.some((n) => n.includes('pkey'))).toBe(false)
  })

  it('caps the reported rows at `top`', async () => {
    const res = await handler(ev({ session: platform(), query: { top: '3' } }))
    expect(res.topN).toBe(3)
    expect(res.sizes.length).toBeLessThanOrEqual(3)
    expect(res.sequentialScans.length).toBeLessThanOrEqual(3)
    expect(res.cache.length).toBeLessThanOrEqual(3)
  })

  it('defaults `top` to 10 and REFUSES a value outside the cap', async () => {
    expect((await handler(ev({ session: platform() }))).topN).toBe(10)
    await expect(handler(ev({ session: platform(), query: { top: '0' } }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(handler(ev({ session: platform(), query: { top: '51' } }))).rejects.toMatchObject({ statusCode: 400 })
    await expect(handler(ev({ session: platform(), query: { top: 'all' } }))).rejects.toMatchObject({ statusCode: 400 })
  })

  it('carries the bounds it was held to, so a timed-out section is interpretable', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.budget.statementTimeoutMs).toBeGreaterThan(0)
    expect(res.budget.perReadMs).toBeGreaterThan(res.budget.statementTimeoutMs)
    expect(res.budget.deadlineMs).toBe(res.budget.perReadMs * 6)
    expect(res.budget.elapsedMs).toBeLessThanOrEqual(res.budget.deadlineMs)
  })
})

describe('GET /admin/diagnostics/db-performance — partition roll-up', () => {
  it('reports attribution_record ONCE, with its partitions summed', async () => {
    const res = await handler(ev({ session: platform(), query: { top: '50' } }))

    const parent = res.sizes.find((s) => s.table === 'attribution_record')
    expect(parent, 'attribution_record missing from sizes').toBeTruthy()
    expect(parent!.partitions).toBeGreaterThan(0)
    expect(parent!.totalBytes).toBeGreaterThan(0)

    const leaked = res.sizes.filter((s) => /^attribution_record_/.test(s.table))
    expect(leaked.map((s) => s.table)).toEqual([])
  })

  it('sums the partitions sequential-scan counters onto the parent', async () => {
    const res = await handler(ev({ session: platform(), query: { top: '50' } }))
    const row = res.sequentialScans.find((s) => s.table === 'attribution_record')
    expect(row, 'attribution_record missing from sequentialScans').toBeTruthy()
    expect(row!.partitions).toBeGreaterThan(0)
    expect(row!.seqScan).toBeGreaterThanOrEqual(row!.partitions)
    expect(res.sequentialScans.filter((s) => /^attribution_record_/.test(s.table))).toEqual([])
    expect(res.cache.filter((s) => /^attribution_record_/.test(s.table))).toEqual([])
  })
})

describe('GET /admin/diagnostics/db-performance — constraint indexes are not "unused"', () => {
  it('never lists an EXCLUSION-constraint index', async () => {
    //
    await t.client.unsafe(`
      CREATE TABLE IF NOT EXISTS excl_probe (
        id int GENERATED ALWAYS AS IDENTITY,
        k text NOT NULL,
        span int4range NOT NULL
      )`)
    await t.client.unsafe(`
      INSERT INTO excl_probe (k, span)
      SELECT 'k' || g, int4range(g, g + 1) FROM generate_series(1, 4000) g`)
    await t.client.unsafe(`
      ALTER TABLE excl_probe
        ADD CONSTRAINT excl_probe_k_span_excl
        EXCLUDE USING gist (k WITH =, span WITH &&)`)

    const candidates = [
      ...(await t.client<{ name: string; bytes: string; scans: string }[]>`
        SELECT c.relname AS name,
               pg_relation_size(i.indexrelid)::text AS bytes,
               COALESCE(s.idx_scan, 0)::text AS scans
          FROM pg_index i
          JOIN pg_class c ON c.oid = i.indexrelid
          LEFT JOIN pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
         WHERE i.indisexclusion`),
    ]
    expect(candidates.length, 'no exclusion constraints — this test would be vacuous').toBeGreaterThan(0)

    const qualifying = candidates.filter(
      (r) => Number(r.bytes) >= 65_536 && Number(r.scans) === 0,
    )
    expect(
      qualifying.length,
      `no exclusion index meets the query's own thresholds (>=64KiB, 0 scans); ` +
        `sizes/scans were ${JSON.stringify(candidates)} — the guard below cannot fail`,
    ).toBeGreaterThan(0)

    try {
      const res = await handler(ev({ session: platform(), query: { top: '50' } }))
      const listed = res.unusedIndexes.rows.map((r) => r.index)
      expect(listed.filter((n) => qualifying.some((q) => q.name === n))).toEqual([])
    } finally {
      await t.client.unsafe('DROP TABLE IF EXISTS excl_probe')
    }
  })
})

describe('GET /admin/diagnostics/db-performance — the observation window', () => {
  it('reports exactly what the database says the reset time is', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.statsWindow).toBeTruthy()

    const [row] = [
      ...(await t.client<{ reset: string | null }[]>`
        SELECT stats_reset::text AS reset FROM pg_stat_database WHERE datname = current_database()`),
    ]
    const expected = row?.reset ? new Date(row.reset).toISOString() : null
    expect(res.statsWindow.databaseSince).toEqual(expected)

    if (res.statsWindow.databaseSince) {
      expect(Date.parse(res.statsWindow.databaseSince)).toBeLessThanOrEqual(Date.parse(res.generatedAt))
    }
    expect(res.statsWindow.databaseSince).not.toBe(undefined)
    expect(res.statsWindow.available).toBe(true)
  })

  it('rides the settings read rather than adding a seventh transaction', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.reads.settings.available).toBe(true)
    
    expect(Object.keys(res.reads).sort()).toEqual(
      ['cache', 'sequentialScans', 'settings', 'sizes', 'statements', 'unusedIndexes'].sort(),
    )
  })
})

describe('GET /admin/diagnostics/db-performance — ANALYZE freshness', () => {
  it('reports when each table was last analysed, and how stale that is', async () => {
    const res = await handler(ev({ session: platform(), query: { top: '50' } }))
    const row = res.sequentialScans.find((s) => s.table === 'attribution_record')
    expect(row, 'attribution_record missing from sequentialScans').toBeTruthy()

    expect(row!.lastAnalyzed !== null || row!.neverAnalyzed > 0).toBe(true)
    if (row!.lastAnalyzed) expect(Number.isNaN(Date.parse(row!.lastAnalyzed))).toBe(false)
    expect(row!.rowsChangedSinceAnalyze).toBeGreaterThanOrEqual(0)
  })

  it('rolls freshness up to the OLDEST partition, never the newest', async () => {
    const parts = [
      ...(await t.client<{ part: string }[]>`
        SELECT (relid::regclass)::text AS part
          FROM pg_stat_user_tables
         WHERE COALESCE(pg_partition_root(relid), relid) = 'attribution_record'::regclass
           AND relid <> 'attribution_record'::regclass
         ORDER BY 1 LIMIT 2`),
    ]
    expect(parts.length, 'need two partitions to tell MIN from MAX').toBe(2)
    await t.client.unsafe(`ANALYZE ${parts[0]!.part}`)
    await t.client.unsafe(`SELECT pg_sleep(0.05)`)
    await t.client.unsafe(`ANALYZE ${parts[1]!.part}`)

    const [times] = [
      ...(await t.client<{ oldest: string | null; newest: string | null }[]>`
        SELECT MIN(GREATEST(last_analyze, last_autoanalyze))::text AS oldest,
               MAX(GREATEST(last_analyze, last_autoanalyze))::text AS newest
          FROM pg_stat_user_tables
         WHERE COALESCE(pg_partition_root(relid), relid) = 'attribution_record'::regclass`),
    ]
    expect(times?.oldest, 'no analyze times recorded').toBeTruthy()
    expect(
      Date.parse(times!.newest!) - Date.parse(times!.oldest!),
      'oldest and newest analyze times are identical — the roll-up cannot be tested',
    ).toBeGreaterThan(0)

    const res = await handler(ev({ session: platform(), query: { top: '50' } }))
    const row = res.sequentialScans.find((s) => s.table === 'attribution_record')!
    expect(row.lastAnalyzed).toBeTruthy()
    expect(Date.parse(row.lastAnalyzed!)).toBe(Date.parse(times!.oldest!))
    expect(Date.parse(row.lastAnalyzed!)).not.toBe(Date.parse(times!.newest!))
  })
})

describe('GET /admin/diagnostics/db-performance — pg_stat_statements is a CONFIGURATION fact', () => {
  it('reports the extension as not loaded WITHOUT failing the probe, and says what would enable it', async () => {
    const res = await handler(ev({ session: platform() }))
    expect(res.statements.extension.preloaded).toBe(false)
    expect(res.statements.extension.ready).toBe(false)
    expect(res.statements.rows).toEqual([])
    expect(res.reads.statements).toEqual({ available: true })
    expect(res.statements.extension.note).toContain('shared_preload_libraries')
    expect(res.statements.extension.note).toMatch(/restart/i)
    expect(res.statements.extension.note).toContain('CREATE EXTENSION pg_stat_statements')
  })

  it('separates "not preloaded" from "not installed" — creating the extension moves ONE of the two', async () => {
    await t.client.unsafe('DROP EXTENSION IF EXISTS pg_stat_statements')
    const before = await handler(ev({ session: platform() }))
    expect(before.statements.extension.installed).toBe(false)

    await t.client.unsafe('CREATE EXTENSION IF NOT EXISTS pg_stat_statements')

    const after = await handler(ev({ session: platform() }))
    expect(after.statements.extension.installed).toBe(true)
    expect(after.statements.extension.preloaded).toBe(false)
    expect(after.statements.extension.ready).toBe(false)
    expect(after.statements.rows).toEqual([])
    expect(after.reads.statements).toEqual({ available: true })
  })
})

describe('GET /admin/diagnostics/db-performance — an unavailable section never blanks its neighbours', () => {
  it('reports the failed read as unavailable, with a classified reason, and keeps the rest', async () => {
    inject.failCall = 3
    const res = await handler(ev({ session: platform() }))

    expect(res.reads.cache.available).toBe(false)
    expect(res.reads.cache.error).toBe('relation-missing')
    expect(res.reads.cache.errorCorrelationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(res.cache).toEqual([])

    for (const key of ['statements', 'sequentialScans', 'unusedIndexes', 'sizes', 'settings'] as const) {
      expect(res.reads[key], `reads.${key} must survive its neighbour's failure`).toEqual({ available: true })
    }
    expect(res.sequentialScans.length).toBeGreaterThan(0)
    expect(res.sizes.length).toBeGreaterThan(0)
    for (const n of [
      'shared_buffers',
      'work_mem',
      'effective_cache_size',
      'max_connections',
      'log_min_duration_statement',
      'track_io_timing',
      'shared_preload_libraries',
    ]) {
      expect(res.settings.map((x) => x.name), `missing setting ${n}`).toContain(n)
    }
    expect(inject.calls).toBe(6)
  })

  it('does not 500 when the FIRST read fails — the handler still answers', async () => {
    inject.failCall = 1
    const res = await handler(ev({ session: platform() }))
    expect(res.reads.statements.available).toBe(false)
    expect(res.statements.rows).toEqual([])
    expect(res.statements.extension.preloaded).toBeNull()
    expect(res.statements.extension.installed).toBeNull()
    expect(res.reads.sizes).toEqual({ available: true })
  })
})

describe('statement text — a credential must never travel', () => {
  it('withholds the TEXT of a statement carrying a password, and keeps the row', () => {
    const r = redactStatementText("ALTER ROLE app WITH PASSWORD 'hunter2'", 40)
    expect(r.textWithheld).toBe(true)
    expect(r.query).not.toContain('hunter2')
    expect(r.query).not.toMatch(/ALTER ROLE/)
  })

  it('leaves an ordinary statement alone, and flags truncation separately', () => {
    const q = 'SELECT * FROM attribution_record WHERE teammate_id = $1'
    expect(redactStatementText(q, q.length)).toEqual({ query: q, truncated: false, textWithheld: false })
    expect(redactStatementText(q, 5000).truncated).toBe(true)
  })

  it('does not fire on an identifier that merely CONTAINS the word', () => {
    const q = 'SELECT id FROM account WHERE password_hash = $1'
    expect(redactStatementText(q, q.length).textWithheld).toBe(false)
  })
})

describe('GET /admin/diagnostics/db-performance — read-only', () => {
  it('never resets a counter and never runs EXPLAIN', () => {
    const src = stripComments(
      readFileSync(
        resolve(__dirname, '../../../server/api/v1/admin/diagnostics/db-performance.get.ts'),
        'utf8',
      ),
    )
    expect(src).not.toMatch(/pg_stat_statements_reset\s*\(/)
    expect(src).not.toMatch(/\bEXPLAIN\b/)
  })

  it('leaves the counters it read alone — two runs, and nothing went backwards', async () => {
    const a = await handler(ev({ session: platform(), query: { top: '50' } }))
    const b = await handler(ev({ session: platform(), query: { top: '50' } }))
    const seqOf = (r: DbPerfResp, table: string) =>
      r.sequentialScans.find((s) => s.table === table)?.seqScan ?? 0
    for (const table of ['attribution_record', PROBE_TABLE]) {
      expect(seqOf(b, table), `${table} seq_scan went backwards`).toBeGreaterThanOrEqual(seqOf(a, table))
    }
  })
})
