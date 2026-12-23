// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup, rebuildUsageRollup } from '../helpers/usage-rollup'
import { resolveSessionHistoryGate } from '../../../server/usage/session-rows'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import rawUntagged from '../../../server/api/v1/me/sessions/untagged.get'
import rawActivity from '../../../server/api/v1/me/activity.get'
import type { ActivityListResponse, ActivitySessionRow } from '../../../shared/schemas/activity'
import { resolveRollupGate } from '../../../server/usage/rollup-gate'
import { getUnallocatedSummary } from '../../../server/utils/me-queries'
import { sessionEconomics } from '../../../server/usage/session-economics'
import { resolveServerClock } from '../../../shared/reports/clock'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'

let t: TestDb
let ids: KnownOutcomeIds

const untagged = rawUntagged as unknown as (event: unknown) => Promise<{ sessions: Array<Record<string, unknown>> }>
const activity = rawActivity as unknown as (event: unknown) => Promise<ActivityListResponse>

function ev(session: Session, url = '/x') {
  const e = {
    method: 'GET',
    path: url,
    context: { params: {}, serverClock: resolveServerClock(KO_NOW) },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450' }
        },
      },
      res: {
        _headers: {} as Record<string, unknown>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}

const alice = (): Session =>
  ({
    teammateId: ids.alice,
    email: 'alice@known.test',
    displayName: 'Alice',
    role: 'developer',
    regionId: ids.regionApac,
    orgPath: 'apac',
    issuedAt: KO_NOW.toISOString(),
  }) as unknown as Session

const MONTH = { startIso: '2026-05-01T00:00:00.000Z', endIso: KO_NOW.toISOString() }
let instanceId: string

async function openGate() {
  await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${KO_NOW.toISOString().slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await openRun()
}

const historyGate = () => resolveSessionHistoryGate(t.db, KO_NOW.toISOString(), ids.alice, 'test')

const openRun = () => t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
const shutGate = () => t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`
const monthGate = () => resolveRollupGate(t.db, MONTH, KO_NOW.toISOString(), ids.alice)
const noProjectFigures = async (gate: Awaited<ReturnType<typeof monthGate>>) => {
  const { cut, ...figures } = await getUnallocatedSummary(t.db, ids.alice, MONTH.startIso, 50, MONTH.endIso, gate)
  return { ...figures, underAFloor: cut(Math.floor(figures.totalUsd * 100), true) }
}

const listed = async () =>
  (await untagged(ev(alice()))).sessions.map((s) => ({
    session_id: s.session_id,
    first_event: s.first_event,
    last_event: s.last_event,
    cost_usd: s.cost_usd,
    tokens: s.tokens,
    activity: s.activity,
    tool: s.tool,
    instance_id: s.instance_id,
  }))

async function walk(limit: number, filter = 'kind=session'): Promise<ActivitySessionRow[]> {
  const out: ActivitySessionRow[] = []
  let cursor: string | null = null
  for (let i = 0; i < 200; i++) {
    const q = `${filter}&limit=${limit}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '')
    const page = await activity(ev(alice(), `/x?${q}`))
    out.push(...(page.rows as ActivitySessionRow[]))
    if (!page.has_more) return out
    cursor = page.next_cursor
  }
  throw new Error('walk did not end')
}
const conversations = (filter?: string) => walk(100, filter)
const conversation = (rows: ActivitySessionRow[], id: string) => rows.find((r) => r.id === id)

const ROWS: ReadonlyArray<readonly [string, string, number, number]> = [
  ['conv-768-span', '2026-05-14T22:00:00Z', 1.25, 1000],
  ['conv-768-span', '2026-05-14T22:00:01Z', 0.5, 300],
  ['conv-768-span', '2026-05-15T08:00:00Z', 2.75, 700],
  ['conv-768-settled', '2026-05-10T09:00:00Z', 3.333333, 1234],
  ['conv-768-settled', '2026-05-10T09:00:01Z', 0.111111, 99],
  ['conv-768-old', '2026-02-20T09:00:00Z', 4.2, 4200],
  ['conv-768-old', '2026-02-20T09:00:01Z', 0.8, 800],
]

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  const [inst] = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  instanceId = inst!.id
  const put = (conv: string | null, at: string, usd: number, tokens: number, project: string | null = null) => t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event,
         claude_session_id)
      VALUES (${instanceId}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${project}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', ${tokens}, ${usd}, 'tier-1',
              'estimated', ${at}::timestamptz, ${conv})`
  for (const [conv, at, usd, tokens] of ROWS) await put(conv, at, usd, tokens)
  await put(null, '2026-05-08T10:00:00Z', 0.7, 70)
  await put('conv-762-wm', '2026-02-20T10:00:00Z', 1, 100, ids.projScholarship)
  await put('conv-762-wm', '2026-03-05T10:00:00Z', 2, 200, ids.projScholarship)
  await buildUsageRollup(t.db)
  await openGate()
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
})

describe('session readers on usage_session_daily (issue 768)', () => {
  it('the table holds the sessions the readers will take from it', async () => {
    const rows = await t.client<{ session_key: string }[]>`
      SELECT DISTINCT session_key FROM usage_session_daily
       WHERE teammate_id = ${ids.alice}::uuid AND session_key LIKE 'conv-768-%' ORDER BY 1`
    expect(rows.map((r) => r.session_key)).toEqual(['conv-768-old', 'conv-768-settled', 'conv-768-span'])
  })

  it('the unallocated summary is the same read through the table as read raw', async () => {
    const gate = await monthGate()
    expect(gate).not.toBeNull()
    const split = await noProjectFigures(gate)
    const raw = await noProjectFigures(null)
    expect(split).toEqual(raw)
    expect(Number(split.unallocated.total_cost_usd)).toBeGreaterThanOrEqual(1.25 + 0.5 + 2.75 + 3.333333 + 0.111111 - 0.01)
  })

  it("a session's economics are the same read through the table as read raw", async () => {
    const gate = await monthGate()
    expect(gate).not.toBeNull()
    const split = await sessionEconomics(t.db, ids.alice, MONTH, gate)
    const raw = await sessionEconomics(t.db, ids.alice, MONTH, null)
    expect(split).toEqual(raw)
  })

  it('the untagged list is the same with the gate open as shut, the session before the horizon included', async () => {
    const open = await listed()
    await shutGate()
    try {
      const shut = await listed()
      expect(open).toEqual(shut)
    } finally {
      await openRun()
    }
    const old = open.find((s) => s.session_id === 'conv-768-old')
    expect(old?.cost_usd).toBe('5.0000')
    expect(old?.tokens).toBe(5000)
    const span = open.find((s) => s.session_id === 'conv-768-span')
    expect(span?.cost_usd).toBe('4.5000')
    expect(String(span?.first_event)).toMatch(/^2026-05-14 22:00/)
    expect(String(span?.last_event)).toMatch(/^2026-05-15 08:00/)
  })

  it("Activity's conversations are the same with the gate open as shut, the session before the horizon included (issue 762)", async () => {
    const h = await historyGate()
    expect(h?.gate).not.toBeNull()
    expect(h?.olderTrusted).toBe(true)
    const open = await conversations()
    await shutGate()
    try {
      expect(await conversations()).toEqual(open)
    } finally {
      await openRun()
    }
    expect(conversation(open, 'conv-768-old')?.cost_usd).toBe('5.00')
    expect(conversation(open, 'conv-768-old')?.tokens).toBe(5000)
    expect(conversation(open, 'conv-768-settled')?.tokens).toBe(1333)
    const span = conversation(open, 'conv-768-span')
    expect(span?.cost_usd).toBe('4.50')
    expect(span?.tokens).toBe(2000)
    expect(String(span?.ts_first)).toMatch(/^2026-05-14 22:00/)
    expect(span?.day).toBe('2026-05-15')
    expect(open.some((r) => r.id === instanceId)).toBe(true)
  })

  it('Activity: the tool filter and every page of the cursor walk are the same with the gate open as shut', async () => {
    const tool = await conversations('kind=session&tool=claude-code')
    const pages = await walk(7)
    await shutGate()
    try {
      expect(await conversations('kind=session&tool=claude-code')).toEqual(tool)
      expect(await walk(7)).toEqual(pages)
    } finally {
      await openRun()
    }
    expect(tool.some((r) => r.id === 'conv-768-span')).toBe(true)
    expect(pages.some((r) => r.id === 'conv-768-old')).toBe(true)
  })

  it('with the gate open, Activity reads settled and older days from the table, and today from the ledger', async () => {
    await t.client`UPDATE usage_session_daily SET cost_usd = cost_usd + 100
      WHERE teammate_id = ${ids.alice}::uuid AND session_key IN ('conv-768-old', 'conv-768-settled', 'conv-768-span')`
    try {
      const open = await conversations()
      expect(conversation(open, 'conv-768-old')?.cost_usd).toBe('105.00')
      expect(conversation(open, 'conv-768-settled')?.cost_usd).toBe('103.44')
      expect(conversation(open, 'conv-768-span')?.cost_usd).toBe('104.50')
      await shutGate()
      try {
        expect(conversation(await conversations(), 'conv-768-old')?.cost_usd).toBe('5.00')
      } finally {
        await openRun()
      }
    } finally {
      await t.client`UPDATE usage_session_daily SET cost_usd = cost_usd - 100
        WHERE teammate_id = ${ids.alice}::uuid AND session_key IN ('conv-768-old', 'conv-768-settled', 'conv-768-span')`
    }
  })

  it("a tag of an old session shows on Activity on the next load, before the worker runs (R4)", async () => {
    expect(conversation(await conversations(), 'conv-768-old')?.project_id).toBeNull()
    await t.client`UPDATE attribution_record SET project_id = ${ids.projScholarship}::uuid, ts_recorded = now()
      WHERE teammate_id = ${ids.alice}::uuid AND claude_session_id = 'conv-768-old'`
    try {
      expect(conversation(await conversations(), 'conv-768-old')?.project_id).toBe(ids.projScholarship)
    } finally {
      await t.client`UPDATE attribution_record SET project_id = NULL, ts_recorded = now()
        WHERE teammate_id = ${ids.alice}::uuid AND claude_session_id = 'conv-768-old'`
    }
    expect(conversation(await conversations(), 'conv-768-old')?.project_id).toBeNull()
  })

  it('a tag of a session before the horizon shows on the next load, before the worker runs (R4)', async () => {
    expect((await listed()).some((s) => s.session_id === 'conv-768-old')).toBe(true)
    await t.client`UPDATE attribution_record SET project_id = ${ids.projScholarship}::uuid, ts_recorded = now()
      WHERE teammate_id = ${ids.alice}::uuid AND claude_session_id = 'conv-768-old'`
    try {
      const [{ n }] = await t.client<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM usage_session_daily WHERE session_key = 'conv-768-old' AND project_id IS NULL`
      expect(n).toBeGreaterThan(0)
      expect((await listed()).some((s) => s.session_id === 'conv-768-old')).toBe(false)
    } finally {
      await t.client`UPDATE attribution_record SET project_id = NULL, ts_recorded = now()
        WHERE teammate_id = ${ids.alice}::uuid AND claude_session_id = 'conv-768-old'`
    }
    const back = (await listed()).find((s) => s.session_id === 'conv-768-old')
    expect(back?.cost_usd).toBe('5.0000')
  })

  it('Activity counts a late ledger row below the archive watermark once, with the gate open', async () => {
    await rebuildUsageRollup(t.db)
    await openGate()
    await t.client`UPDATE ledger_archive_state SET archived_through = '2026-03-01T00:00:00Z' WHERE id = 'singleton'`
    try {
      const h = await historyGate()
      expect(h?.gate).not.toBeNull()
      expect(h?.olderTrusted).toBe(true)
      const open = conversation(await conversations(), 'conv-762-wm')
      expect(open?.cost_usd).toBe('3.00')
      expect(open?.tokens).toBe(300)
      expect(String(open?.ts_first)).toMatch(/^2026-02-20 10:00/)
      await shutGate()
      try {
        expect(conversation(await conversations(), 'conv-762-wm')).toEqual(open)
      } finally {
        await openRun()
      }
    } finally {
      await t.client`UPDATE ledger_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })

  it('the list stops at the ledger archive: an archived session is not listed', async () => {
    const before = await listed()
    expect(before.some((s) => s.session_id === 'conv-768-old')).toBe(true)
    await t.client`DELETE FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid AND ts_event < '2026-03-01T00:00:00Z'`
    await t.client`UPDATE ledger_archive_state SET archived_through = '2026-03-01T00:00:00Z' WHERE id = 'singleton'`
    try {
      const [{ n }] = await t.client<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM usage_session_daily WHERE session_key = 'conv-768-old'`
      expect(n).toBeGreaterThan(0)
      const after = await listed()
      expect(after.some((s) => s.session_id === 'conv-768-old')).toBe(false)
      expect(conversation(await conversations(), 'conv-768-old')).toBeUndefined()
      expect(after).toEqual(before.filter((s) => s.session_id !== 'conv-768-old'))
    } finally {
      await t.client`UPDATE ledger_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })
  it('the windowed readers stop at the archive watermark too', async () => {
    await t.client`DELETE FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid AND ts_event < '2026-05-12T00:00:00Z'`
    await t.client`UPDATE ledger_archive_state SET archived_through = '2026-05-12T00:00:00Z' WHERE id = 'singleton'`
    try {
      const gate = await monthGate()
      expect(gate).not.toBeNull()
      expect(await noProjectFigures(gate)).toEqual(await noProjectFigures(null))
      const econ = await sessionEconomics(t.db, ids.alice, MONTH, gate)
      expect(econ).toEqual(await sessionEconomics(t.db, ids.alice, MONTH, null))
    } finally {
      await t.client`UPDATE ledger_archive_state SET archived_through = NULL WHERE id = 'singleton'`
    }
  })
})
