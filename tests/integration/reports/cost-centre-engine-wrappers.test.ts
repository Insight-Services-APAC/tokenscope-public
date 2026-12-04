// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { buildUsageRollup } from '../helpers/usage-rollup'
import {
  fetchCostCentreKpis,
  fetchCostCentrePerPerson,
  fetchCostCentreDailyMetrics,
  fetchCostCentreChargebackTrend,
  fetchCostCentreUsageBudgetCoverage,
  fetchCostCentreSpendTrend,
  fetchCostCentreActiveTrend,
  fetchCostCentreUsageWeeklyLanes,
  fetchCostCentreTierExposure,
} from '../../../server/reporting/cost-centres'
import type { UsageWindow } from '../../../server/reporting/params'
import type { ServerClock } from '../../../shared/reports/clock'

let t: TestDb
let ccId = ''

const win: UsageWindow = {
  startIso: '2026-07-01T00:00:00.000Z',
  endIso: '2026-08-01T00:00:00.000Z',
  isMonth: true,
  monthStr: '2026-07',
  monthRange: { startIso: '2026-07-01T00:00:00.000Z', endIso: '2026-08-01T00:00:00.000Z' },
} as UsageWindow

const clock: ServerClock = {
  now: '2026-07-22T09:00:00.000Z',
  today: '2026-07-22',
  settledThrough: '2026-07-21',
} as ServerClock

beforeAll(async () => {
  t = await startTestDb()
  await t.client`INSERT INTO region (code, display_name) VALUES ('ccw', 'CC Wrappers')`
  const [{ id: regionId }] =
    await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='ccw'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'ccw'::ltree, 'ccw-unit', 'CC Wrappers Unit', 'practice', true)`
  ;[{ id: ccId }] =
    await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='ccw-unit'`
  await buildUsageRollup(t.db)
})

afterAll(async () => {
  await stopTestDb(t)
})

describe('every cost-centre engine wrapper executes against a real database', () => {
  it('fetchCostCentreKpis — UNALIASED usage + finance clamps', async () => {
    const kpis = await fetchCostCentreKpis(t.db, ccId, win, { copilotChargeback: false })
    expect(kpis.genuineUsd).toBe(0)
    expect(kpis.activeUsers).toBe(0)
  })

  it('fetchCostCentrePerPerson — UNALIASED cohort clamp', async () => {
    const pp = await fetchCostCentrePerPerson(t.db, ccId, win)
    expect(pp.medianUsd).toBe(0)
  })

  it('fetchCostCentreDailyMetrics — ALIASED u. clamp', async () => {
    await expect(fetchCostCentreDailyMetrics(t.db, ccId, win, clock)).resolves.toBeInstanceOf(Array)
  })

  it('fetchCostCentreChargebackTrend — UNALIASED finance clamp', async () => {
    await expect(fetchCostCentreChargebackTrend(t.db, ccId, win, clock)).resolves.toBeInstanceOf(Array)
  })

  it('fetchCostCentreUsageBudgetCoverage — ALIASED u. clamp', async () => {
    const cov = await fetchCostCentreUsageBudgetCoverage(t.db, ccId, win, 'CC Wrappers Unit')
    expect(cov.totalUsd).toBe(0)
    expect(cov.scopeLabel).toBe('CC Wrappers Unit')
    expect(cov.untaggedOutsideScope).toBe(true)
  })

  it('fetchCostCentreSpendTrend — ALIASED u. clamp', async () => {
    const trend = await fetchCostCentreSpendTrend(t.db, ccId, win)
    expect(trend.series).toEqual([])
    expect(trend.windowDays).toBe(31)
  })

  it('fetchCostCentreActiveTrend — ALIASED u. clamp', async () => {
    await expect(fetchCostCentreActiveTrend(t.db, ccId, win)).resolves.toEqual([])
  })

  it('fetchCostCentreUsageWeeklyLanes — UNALIASED clamp', async () => {
    await expect(fetchCostCentreUsageWeeklyLanes(t.db, ccId, win)).resolves.toEqual([])
  })

  it('fetchCostCentreTierExposure — UNALIASED finance clamp', async () => {
    const exposure = await fetchCostCentreTierExposure(t.db, ccId, win)
    expect(exposure).toBeTruthy()
  })
})
