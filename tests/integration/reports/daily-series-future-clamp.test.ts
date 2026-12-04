// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import { injectTestSession } from '../../helpers/auth'
import { grantReportAccess } from '../helpers/report-access'
import type { Session } from '../../../server/utils/auth'
import regionHandler from '../../../server/api/v1/reports/region/index.get'
import { resolveServerClock } from '../../../shared/reports/clock'

let t: TestDb
let regionNear = ''
let regionAhead = ''
let regionQuiet = ''

const CLOCK = resolveServerClock(new Date('2026-08-19T09:14:00Z'))
let today = ''
let settledThrough = ''
let closedMonth = ''
let closedDays = 0

const DAY_MS = 86_400_000
const shift = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
const dayOf = (month: string, d: number) => `${month}-${String(d).padStart(2, '0')}`

const ev = (session: Session, query = '') => {
  const url = '/x' + (query ? `?${query}` : '')
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: 'GET',
    path: url,
    context: { params: {}, serverClock: CLOCK },
    node: {
      req: { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, get headers() { return { ...headers } } },
      res: { _headers: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e as unknown as Parameters<typeof regionHandler>[0]
}

const sess = (): Session =>
  ({
    teammateId: '00000000-0000-0000-0000-000000000009',
    email: 'x@fc.test',
    displayName: 'X',
    role: 'platform-admin',
    regionId: regionNear,
    orgPath: 'near',
    issuedAt: new Date().toISOString(),
  }) as unknown as Session

interface DailyMetric { day: string; genuineUsd: number; tokens: number; activeUsers: number }
interface ChargeDaily { day: string; chargeUsd: number }
interface RegionResp {
  kpis: { genuineUsd: number; anthropicChargeableUsd: number }
  dailyMetrics: DailyMetric[]
  chargeDaily: ChargeDaily[]
}

const report = (region: string, query: string) =>
  regionHandler(ev(sess(), `${query}&region=${region}`)) as unknown as Promise<RegionResp>

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  delete process.env.NUXT_COPILOT_CHARGEBACK_ENABLED

  today = CLOCK.today
  settledThrough = CLOCK.settledThrough
  const [months] = await t.client<{ closed_month: string; closed_days: number }[]>`
    SELECT to_char(${today}::date - INTERVAL '2 months', 'YYYY-MM') AS closed_month,
           EXTRACT(DAY FROM (date_trunc('month', ${today}::date)
                             - INTERVAL '1 month' - INTERVAL '1 day'))::int AS closed_days`
  closedMonth = months!.closed_month
  closedDays = months!.closed_days

  const mkRegion = async (code: string, name: string) => {
    await t.client`INSERT INTO region (code, display_name) VALUES (${code}, ${name})`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code=${code}`
    return r!.id
  }
  regionNear = await mkRegion('fcn', 'Frontier Near')
  regionAhead = await mkRegion('fca', 'Frontier Ahead')
  regionQuiet = await mkRegion('fcq', 'Frontier Quiet')

  const mkUnit = async (region: string, code: string) => {
    await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region}::uuid, ${code}::ltree, ${code}, ${code}, 'bu', true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code=${code}`
    return r!.id
  }
  const unitNear = await mkUnit(regionNear, 'near')
  const unitAhead = await mkUnit(regionAhead, 'ahead')
  const unitQuiet = await mkUnit(regionQuiet, 'quiet')

  await t.client`INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, role, is_active)
    VALUES ('00000000-0000-0000-0000-000000000009'::uuid, 'oid-fc-caller', 'x@fc.test', 'X',
            ${regionNear}::uuid, ${unitNear}::uuid, 'platform-admin', true)`
  await grantReportAccess(t.client, '00000000-0000-0000-0000-000000000009')

  const mkTeammate = async (region: string, unit: string, email: string) => {
    await t.client`INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, is_active)
      VALUES ('oid-'||${email}, ${email}, ${email}, ${region}::uuid, ${unit}::uuid, true)`
    const [r] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM teammate WHERE email=${email}`
    return r!.id
  }
  const mkInstance = async (teammateId: string, region: string, unit: string) => {
    await t.client`INSERT INTO instance_attestation (instance_id, principal_oid, teammate_id, tool, region_id, org_unit_id, project_code_hash, raw_project_code)
      VALUES (gen_random_uuid(), 'p', ${teammateId}::uuid, 'claude-code', ${region}::uuid, ${unit}::uuid, 'h', 'P')`
    const [r] = await t.client<{ id: string }[]>`SELECT instance_id::text AS id FROM instance_attestation WHERE teammate_id=${teammateId}::uuid ORDER BY instance_id LIMIT 1`
    return r!.id
  }

  const near = await mkTeammate(regionNear, unitNear, 'near@fc.test')
  const nearInst = await mkInstance(near, regionNear, unitNear)
  const ahead = await mkTeammate(regionAhead, unitAhead, 'ahead@fc.test')
  const aheadInst = await mkInstance(ahead, regionAhead, unitAhead)
  const quiet = await mkTeammate(regionQuiet, unitQuiet, 'quiet@fc.test')
  const quietInst = await mkInstance(quiet, regionQuiet, unitQuiet)

  const usage = async (
    inst: string, tm: string, region: string, unit: string, day: string, cost: number,
  ) => {
    await t.client`INSERT INTO attribution_record
        (instance_id, teammate_id, region_id, org_unit_id, project_id, tool, model, token_type,
         tokens, cost_usd, fidelity_tier, cost_basis, ts_event, claude_session_id)
      VALUES (${inst}::uuid, ${tm}::uuid, ${region}::uuid, ${unit}::uuid, NULL::uuid, 'claude-code',
              'claude-sonnet-4-6', 'input', 1000, ${cost}, 'tier-1', 'estimated',
              ${day + 'T12:00:00Z'}::timestamptz, ${'conv-' + tm + '-' + day})`
  }
  const bill = async (tm: string, day: string, cost: number) => {
    await t.client`INSERT INTO actual_spend (teammate_id, date, tool, input_tokens, output_tokens, cost_usd, source, chargeback_exempt)
      VALUES (${tm}::uuid, ${day}::date, 'claude-code', 100, 100, ${cost}, 'anthropic-analytics-api', false)`
  }

  await usage(nearInst, near, regionNear, unitNear, shift(today, -2), 7)
  await usage(nearInst, near, regionNear, unitNear, today, 11)
  await bill(near, shift(today, -2), 3)
  await bill(near, today, 4)
  await usage(nearInst, near, regionNear, unitNear, dayOf(closedMonth, 2), 5)
  await usage(nearInst, near, regionNear, unitNear, dayOf(closedMonth, 5), 9)
  await bill(near, dayOf(closedMonth, 2), 2)

  await usage(aheadInst, ahead, regionAhead, unitAhead, today, 13)
  await usage(aheadInst, ahead, regionAhead, unitAhead, shift(today, 3), 17)
  await bill(ahead, today, 6)
  await bill(ahead, shift(today, 3), 8)

  await usage(quietInst, quiet, regionQuiet, unitQuiet, shift(today, -3), 19)
  await bill(quiet, shift(today, -3), 5)

  await buildUsageRollup(t.db)
}, 180_000)

afterAll(async () => {
  if (t) await stopTestDb(t)
}, 30_000)

describe('the axis stops at the FRONTIER — a day that has not happened is not a zero', () => {
  it('the CURRENT month ends at today, not at the month end', async () => {
    const month = today.slice(0, 7)
    const dayOfMonth = Number(today.slice(8, 10))
    const r = await report(regionNear, `month=${month}`)

    expect(r.dailyMetrics.at(-1)!.day).toBe(today)
    expect(r.dailyMetrics.length).toBe(dayOfMonth)
    expect(r.dailyMetrics[0]!.day).toBe(dayOf(month, 1))
    expect(r.dailyMetrics.filter((d) => d.day > today)).toEqual([])

    expect(r.chargeDaily.at(-1)!.day).toBe(today)
    expect(r.chargeDaily.length).toBe(dayOfMonth)
    expect(r.chargeDaily.filter((d) => d.day > today)).toEqual([])
  })

  it('a window running explicitly INTO the future ends at today', async () => {
    const from = shift(today, -2)
    const to = shift(today, 10)
    const r = await report(regionNear, `from=${from}&to=${to}`)

    expect(r.dailyMetrics.map((d) => d.day)).toEqual([from, shift(today, -1), today])
    expect(r.chargeDaily.map((d) => d.day)).toEqual([from, shift(today, -1), today])
    expect(r.dailyMetrics[1]).toMatchObject({ day: shift(today, -1), genuineUsd: 0, activeUsers: 0 })
    expect(r.chargeDaily[1]!.chargeUsd).toBe(0)
    expect(r.dailyMetrics[0]!.genuineUsd).toBe(7)
    expect(r.dailyMetrics[2]!.genuineUsd).toBe(11)
  })

  it('a window entirely in the future is EMPTY — nothing in it has happened', async () => {
    const r = await report(regionNear, `from=${shift(today, 5)}&to=${shift(today, 9)}`)
    expect(r.dailyMetrics).toEqual([])
    expect(r.chargeDaily).toEqual([])
    expect(r.kpis.genuineUsd).toBe(0)
    expect(r.kpis.anthropicChargeableUsd).toBe(0)
  })
})

describe('data BEYOND today re-admits the axis — Σ(series) can never fall short of the headline', () => {
  it('§A: the series runs out to the latest day carrying usage, not to today', async () => {
    const from = shift(today, -5)
    const r = await report(regionAhead, `from=${from}&to=${shift(today, 10)}`)

    expect(r.dailyMetrics.at(-1)!.day).toBe(shift(today, 3))
    expect(r.dailyMetrics.length).toBe(9)
    expect(r.dailyMetrics.map((d) => d.day)).toEqual(
      Array.from({ length: 9 }, (_, i) => shift(from, i)),
    )
    expect(r.dailyMetrics.at(-1)!.genuineUsd).toBe(17)
    expect(r.dailyMetrics.at(-2)!.genuineUsd).toBe(0)
    expect(r.dailyMetrics.at(-3)!.genuineUsd).toBe(0)
  })

  it('§B: the bill series runs out to the latest BILLED day', async () => {
    const r = await report(regionAhead, `from=${shift(today, -5)}&to=${shift(today, 10)}`)
    expect(r.chargeDaily.at(-1)!.day).toBe(shift(today, 3))
    expect(r.chargeDaily.length).toBe(9)
    expect(r.chargeDaily.at(-1)!.chargeUsd).toBe(8)
  })

  it('SUM-TO-HEADLINE holds with the frontier past today (both lanes)', async () => {
    const r = await report(regionAhead, `from=${shift(today, -5)}&to=${shift(today, 10)}`)
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(r.kpis.genuineUsd)
    expect(r.kpis.genuineUsd).toBe(30)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(r.kpis.anthropicChargeableUsd)
    expect(r.kpis.anthropicChargeableUsd).toBe(14)
  })

  it('SUM-TO-HEADLINE holds on a clamped-at-today window too (both lanes)', async () => {
    const month = today.slice(0, 7)
    const r = await report(regionNear, `month=${month}`)
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(r.kpis.genuineUsd)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(r.kpis.anthropicChargeableUsd)
  })
})

describe('a fully-PAST month is unchanged — every calendar day, interior zeros included', () => {
  it('§A: one point per calendar day, in order, with the empty days as real zeros', async () => {
    const r = await report(regionNear, `month=${closedMonth}`)

    expect(r.dailyMetrics.length).toBe(closedDays)
    expect(r.dailyMetrics.map((d) => d.day)).toEqual(
      Array.from({ length: closedDays }, (_, i) => dayOf(closedMonth, i + 1)),
    )
    const byDay = new Map(r.dailyMetrics.map((d) => [d.day, d]))
    expect(byDay.get(dayOf(closedMonth, 2))).toMatchObject({ genuineUsd: 5, activeUsers: 1 })
    expect(byDay.get(dayOf(closedMonth, 5))).toMatchObject({ genuineUsd: 9, activeUsers: 1 })
    expect(byDay.get(dayOf(closedMonth, 3))).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
    expect(byDay.get(dayOf(closedMonth, 4))).toMatchObject({ genuineUsd: 0, tokens: 0, activeUsers: 0 })
    expect(byDay.get(dayOf(closedMonth, 1))).toMatchObject({ genuineUsd: 0, activeUsers: 0 })
    expect(byDay.get(dayOf(closedMonth, closedDays))).toMatchObject({ genuineUsd: 0, activeUsers: 0 })
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(r.kpis.genuineUsd)
    expect(r.kpis.genuineUsd).toBe(14)
  })

  it('§B: the bill series is zero-filled across the whole closed month', async () => {
    const r = await report(regionNear, `month=${closedMonth}`)
    expect(r.chargeDaily.length).toBe(closedDays)
    expect(r.chargeDaily.at(0)!.day).toBe(dayOf(closedMonth, 1))
    expect(r.chargeDaily.at(-1)!.day).toBe(dayOf(closedMonth, closedDays))
    const byDay = new Map(r.chargeDaily.map((d) => [d.day, d.chargeUsd]))
    expect(byDay.get(dayOf(closedMonth, 2))).toBe(2)
    expect(byDay.get(dayOf(closedMonth, 3))).toBe(0)
    expect(byDay.get(dayOf(closedMonth, closedDays))).toBe(0)
    expect(r.chargeDaily.reduce((a, d) => a + d.chargeUsd, 0)).toBe(r.kpis.anthropicChargeableUsd)
    expect(r.kpis.anthropicChargeableUsd).toBe(2)
  })
})

describe('T1/T2 — the SETTLED edge, and today drawn beyond it (never as a dip)', () => {
  it('§A: with NO usage today, the series ends at the SETTLED edge — today is absent', async () => {
    const from = shift(today, -6)
    const r = await report(regionQuiet, `from=${from}&to=${shift(today, 2)}`)

    expect(r.dailyMetrics.at(-1)!.day).toBe(settledThrough)
    expect(r.dailyMetrics.some((d) => d.day === today)).toBe(false)
    expect(r.dailyMetrics.filter((d) => d.day > settledThrough)).toEqual([])
  })

  it('§B: the bill series stops at the same edge', async () => {
    const r = await report(regionQuiet, `from=${shift(today, -6)}&to=${shift(today, 2)}`)
    expect(r.chargeDaily.at(-1)!.day).toBe(settledThrough)
    expect(r.chargeDaily.some((d) => d.day === today)).toBe(false)
  })

  it('the three quantities are DISTINCT at the edge, and the axis uses the right one', async () => {
    const lastDataDay = shift(today, -3)
    expect(settledThrough).not.toBe(today)
    expect(lastDataDay).not.toBe(settledThrough)

    const r = await report(regionQuiet, `from=${shift(today, -6)}&to=${shift(today, 2)}`)
    expect(r.dailyMetrics.at(-1)!.day).toBe(settledThrough)
    expect(r.dailyMetrics.at(-1)!.genuineUsd).toBe(0)
  })

  it('the settled days after the last spend are still measured zeros, not a gap', async () => {
    const r = await report(regionQuiet, `from=${shift(today, -6)}&to=${shift(today, 2)}`)
    const byDay = new Map(r.dailyMetrics.map((d) => [d.day, d.genuineUsd]))
    expect(byDay.get(shift(today, -3))).toBe(19)
    expect(byDay.get(shift(today, -2))).toBe(0)
    expect(byDay.get(shift(today, -1))).toBe(0)
    expect(r.dailyMetrics.reduce((a, d) => a + d.genuineUsd, 0)).toBe(r.kpis.genuineUsd)
    expect(r.kpis.genuineUsd).toBe(19)
  })

  it('today RE-ENTERS the axis the moment it carries a row (region NEAR)', async () => {
    const r = await report(regionNear, `from=${shift(today, -4)}&to=${shift(today, 2)}`)
    expect(r.dailyMetrics.at(-1)!.day).toBe(today)
    expect(r.dailyMetrics.at(-1)!.genuineUsd).toBe(11)
  })
})
