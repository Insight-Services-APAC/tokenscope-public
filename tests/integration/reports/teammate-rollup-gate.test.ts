// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { seedKnownOutcomeCompany, KO_NOW, type KnownOutcomeIds } from '../helpers/known-outcome-fixture'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { grantReportAccess } from '../helpers/report-access'
import { injectTestSession } from '../../helpers/auth'
import { resetReportCache } from '../../../server/reporting/report-cache'
import { resolveRollupGate, splitBounds } from '../../../server/usage/rollup-gate'
import { resolveServerClock } from '../../../shared/reports/clock'
import { REFRESH_DAYS } from '../../../server/workers/usage-rollup'
import type { Session } from '../../../server/utils/auth'
import teammateReport from '../../../server/api/v1/reports/teammate/[id]/index.get'

let t: TestDb
let ids: KnownOutcomeIds
let adminId = ''

const MONTH = 'month=2026-05'
const WINDOW = { startIso: '2026-05-01T00:00:00.000Z', endIso: '2026-06-01T00:00:00.000Z' }

function ev(session: Session, query: string, id: string) {
  const url = '/x?' + query
  const headers: Record<string, unknown> = {}
  const e = {
    method: 'GET',
    path: url,
    context: { params: { id }, serverClock: resolveServerClock(KO_NOW) },
    node: {
      req: {
        method: 'GET',
        url,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { host: 'localhost:3450', origin: 'http://localhost:3450' }
        },
      },
      res: {
        _headers: headers,
        statusCode: 200,
        getHeader(k: string) {
          return headers[k.toLowerCase()]
        },
        setHeader(k: string, v: unknown) {
          headers[k.toLowerCase()] = v
        },
        removeHeader(k: string) {
          headers[k.toLowerCase()] = undefined
        },
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof teammateReport>[0]
}

const admin = (): Session =>
  ({
    teammateId: adminId,
    email: 'gate-admin@ko.test',
    displayName: 'Admin',
    role: 'platform-admin',
    regionId: ids.regionApac,
    orgPath: 'apac',
    issuedAt: KO_NOW.toISOString(),
  }) as unknown as Session

async function call(subject: string, query = `src=across&${MONTH}`) {
  resetReportCache()
  const body = (await teammateReport(ev(admin(), query, subject))) as unknown as Record<string, unknown>
  if (!('headlineUsd' in body)) throw new Error(`the drill returned no figures: ${JSON.stringify(body).slice(0, 800)}`)
  return body
}

const gateOpen = async () =>
  (await resolveRollupGate(t.db, WINDOW, KO_NOW.toISOString(), ids.alice)) !== null
const openRun = () =>
  t.client`INSERT INTO worker_run (worker_name, status, started_at) VALUES ('usage-rollup', 'success', now())`
const closeGate = () => t.client`DELETE FROM worker_run WHERE worker_name = 'usage-rollup'`

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  ids = await seedKnownOutcomeCompany(t)
  await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
    VALUES ('oid-gate-admin', 'gate-admin@ko.test', 'Gate Admin', ${ids.regionApac}::uuid, ${ids.uApacCto}::uuid, true)`
  const [a] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email = 'gate-admin@ko.test'`
  adminId = a!.id
  await grantReportAccess(t.client, adminId)

  const inst = await t.client<{ id: string }[]>`
    SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
  const rows: Array<[string, number, string | null, string | null]> = [
    ['2026-05-15T09:00:00Z', 7, ids.projScholarship, null],
    ['2026-05-15T10:00:00Z', 2, null, null],
    ['2026-05-14T09:00:00Z', 11, ids.projScholarship, null],
    ['2026-05-14T23:59:00Z', 1.5, null, null],
    ['2026-05-13T09:00:00Z', 4, null, 'code-review'],
    ['2026-05-02T09:00:00Z', 13, ids.projScholarship, null],
    ['2026-05-02T18:00:00Z', 3, null, null],
  ]
  for (const [at, cost, project, activity] of rows) {
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id, activity,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${project}::uuid, ${activity},
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1',
              'estimated', ${at}::timestamptz, ${'conv-drill-' + at})`
  }
  await t.client`INSERT INTO provider_usage_fact
      (source, provider, teammate_id, date, tool, cost_type, cost_usd, pulled_at)
    VALUES ('github-api', 'github', ${ids.alice}::uuid, '2026-05-10'::date, 'copilot-cli',
            'ai-credit', 0, now())`
  await buildUsageRollup(t.db)
  await t.client`INSERT INTO kv_store (mount, key, value) VALUES ('usage-rollup', 'backfill-complete', now()::text)
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await t.client`INSERT INTO kv_store (mount, key, value)
    VALUES ('usage-rollup', 'wide-through', ${KO_NOW.toISOString().slice(0, 10)}),
           ('usage-rollup', 'wide-days', ${String(REFRESH_DAYS)})
    ON CONFLICT (mount, key) DO UPDATE SET value = EXCLUDED.value`
  await openRun()
}, 300_000)

afterAll(async () => {
  await stopTestDb(t)
}, 60_000)

describe('the teammate drill splits at the subject gate (issue 768)', () => {
  it('the split puts today on the live arm and the boundary day on the rollup arm', async () => {
    const gate = await resolveRollupGate(t.db, WINDOW, KO_NOW.toISOString(), ids.alice)
    expect(gate, 'the gate must be OPEN, or this compares live with live').not.toBeNull()
    expect(gate!.settledThrough).toBe('2026-05-14')
    expect(splitBounds(gate!, WINDOW)).toMatchObject({ rollupTo: '2026-05-14', liveFrom: '2026-05-15T00:00:00.000Z' })
  })

  it('with the gate open every figure equals the live read, and the fixture exercises each one', async () => {
    expect(await gateOpen()).toBe(true)
    const viaRollup = await call(ids.alice)
    const tokens = viaRollup.tokensheet as { project_code: string; contribution_usd: string }[]
    const wl = viaRollup.worklistPressure as Record<string, string | number>
    expect(tokens.length, 'a per-project row').toBeGreaterThan(0)
    expect(Number(wl.untagged_usd), 'untagged spend, on the boundary day and on today').toBeGreaterThanOrEqual(6.5)
    expect(Number(wl.untagged_days)).toBeGreaterThanOrEqual(3)
    expect(Number(wl.activity_tagged_usd), 'the activity-tagged state').toBeGreaterThanOrEqual(4)
    expect(Number(viaRollup.activeDays)).toBeGreaterThanOrEqual(4)

    await closeGate()
    try {
      expect(await gateOpen(), 'without a recent run the gate must shut').toBe(false)
      const live = await call(ids.alice)
      expect(viaRollup).toEqual(live)
    } finally {
      await openRun()
    }
  })

  it('settled days come from the rollup, today from the view (a sentinel moves only the open-gate read)', async () => {
    const before = await call(ids.alice)
    const [cell] = await t.client<{ id: string; code: string }[]>`
      SELECT r.id::text AS id, p.code FROM usage_rollup_daily r JOIN project p ON p.id = r.project_id
       WHERE r.teammate_id = ${ids.alice}::uuid AND r.day = '2026-05-14' AND r.project_id IS NOT NULL LIMIT 1`
    expect(cell, 'the boundary day must have a project cell in the rollup').toBeDefined()
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 1000 WHERE id = ${cell!.id}::uuid`
    await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd + 5000
      WHERE teammate_id = ${ids.alice}::uuid AND day = '2026-05-15'`
    try {
      expect(await gateOpen()).toBe(true)
      const open = await call(ids.alice)
      expect(Number(open.headlineUsd) - Number(before.headlineUsd)).toBeCloseTo(1000, 6)
      type Sheet = { project_code: string; contribution_usd: string; project_window_usd: string }[]
      const row = (r: Record<string, unknown>) => (r.tokensheet as Sheet).find((x) => x.project_code === cell!.code)
      expect(Number(row(open)!.contribution_usd) - Number(row(before)!.contribution_usd)).toBeCloseTo(1000, 2)
      expect(Number(row(open)!.project_window_usd) - Number(row(before)!.project_window_usd)).toBeCloseTo(1000, 2)
      await closeGate()
      try {
        const live = await call(ids.alice)
        expect(Number(live.headlineUsd)).toBeCloseTo(Number(before.headlineUsd), 6)
      } finally {
        await openRun()
      }
    } finally {
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd - 1000 WHERE id = ${cell!.id}::uuid`
      await t.client`UPDATE usage_rollup_daily SET cost_usd = cost_usd - 5000
        WHERE teammate_id = ${ids.alice}::uuid AND day = '2026-05-15'`
    }
  })

  it('a frame narrower than the person gives the same figures through the rollup as live', async () => {
    const frame = `src=cc:${ids.uApacCto}&${MONTH}`
    const viaRollup = await call(ids.alice, frame)
    await closeGate()
    try {
      expect(viaRollup).toEqual(await call(ids.alice, frame))
    } finally {
      await openRun()
    }
  })

  it('a late write of her own to a settled day shuts the gate for her and is in the figures at once', async () => {
    const inst = await t.client<{ id: string }[]>`
      SELECT instance_id::text AS id FROM attribution_record WHERE teammate_id = ${ids.alice}::uuid LIMIT 1`
    const before = await call(ids.alice)
    await t.client`
      INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, cost_owning_unit_id, project_id,
         tool, model, token_type, tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst[0]!.id}::uuid, ${ids.alice}::uuid, ${ids.regionApac}::uuid,
              ${ids.uApacCto}::uuid, ${ids.uApacCto}::uuid, ${ids.projScholarship}::uuid,
              'claude-code', 'claude-sonnet-4-6', 'input', 1000, 21, 'tier-1',
              'estimated', '2026-05-13T20:00:00Z'::timestamptz, 'conv-drill-late')`
    const late = await call(ids.alice)
    expect(Number(late.headlineUsd) - Number(before.headlineUsd)).toBeCloseTo(21, 6)
  })
})
