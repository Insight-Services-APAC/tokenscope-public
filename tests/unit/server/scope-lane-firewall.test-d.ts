import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import {
  clampedFinance,
  clampedUsage,
  wholeCompanyFinance,
  wholeCompanyUsage,
} from '../../../server/reporting/engine/scope'
import { fetchUsageWeeklyLanes } from '../../../server/reporting/engine/usage-series'
import { fetchChargebackTrend } from '../../../server/reporting/engine/chargeback-series'
import { fetchKpiCore } from '../../../server/reporting/engine/kpis'
import { fetchDrivers } from '../../../server/reporting/engine/drivers'
import { resolveServerClock } from '../../../shared/reports/clock'

const CLOCK = resolveServerClock(new Date('2026-12-31T12:00:00Z'))

type Tx = PostgresJsDatabase<Record<string, unknown>>
declare const tx: Tx
const window = { startIso: '2026-06-01T00:00:00.000Z', endIso: '2026-07-01T00:00:00.000Z' }
const kpiOpts = { copilotChargeback: false, momMonthRange: null }

// @ts-expect-error a §B finance clamp must not be accepted by the §A usage engine
void fetchUsageWeeklyLanes(tx, clampedFinance(sql`1 = 1`), window)

// @ts-expect-error a §A usage clamp must not be accepted by the §B bill engine
void fetchChargebackTrend(tx, clampedUsage(sql`1 = 1`), window, CLOCK)

// @ts-expect-error whole-company is lane-typed too — the finance one is not a usage scope
void fetchUsageWeeklyLanes(tx, wholeCompanyFinance, window)

// @ts-expect-error and the usage one is not a finance scope
void fetchChargebackTrend(tx, wholeCompanyUsage, window, CLOCK)

void fetchKpiCore(
  tx,
  // @ts-expect-error the §A slot must not accept a §B clamp
  { usage: clampedFinance(sql`1 = 1`), finance: clampedFinance(sql`1 = 1`), monthFloorKey: 'k' },
  window,
  kpiOpts,
)
void fetchKpiCore(
  tx,
  // @ts-expect-error the §B slot must not accept a §A clamp
  { usage: clampedUsage(sql`1 = 1`), finance: clampedUsage(sql`1 = 1`), monthFloorKey: 'k' },
  window,
  kpiOpts,
)
void fetchKpiCore(
  tx,
  // @ts-expect-error whole-company is lane-typed in both slots too
  { usage: wholeCompanyFinance, finance: wholeCompanyUsage, monthFloorKey: 'k' },
  window,
  kpiOpts,
)

// @ts-expect-error drivers rank §A consumption; a §B clamp addresses other columns
void fetchDrivers(tx, clampedFinance(sql`1 = 1`), window, 'teammate')

// @ts-expect-error and whole-company finance is not a usage scope either
void fetchDrivers(tx, wholeCompanyFinance, window, 'project')

void fetchUsageWeeklyLanes(tx, clampedUsage(sql`1 = 1`), window)
void fetchUsageWeeklyLanes(tx, wholeCompanyUsage, window)
void fetchChargebackTrend(tx, clampedFinance(sql`1 = 1`), window, CLOCK)
void fetchChargebackTrend(tx, wholeCompanyFinance, window, CLOCK)
void fetchKpiCore(
  tx,
  { usage: clampedUsage(sql`1 = 1`), finance: clampedFinance(sql`1 = 1`), monthFloorKey: 'k' },
  window,
  kpiOpts,
)
void fetchKpiCore(
  tx,
  { usage: wholeCompanyUsage, finance: wholeCompanyFinance, monthFloorKey: 'k' },
  window,
  kpiOpts,
)
void fetchDrivers(tx, clampedUsage(sql`1 = 1`), window, 'teammate')
void fetchDrivers(tx, wholeCompanyUsage, window, 'region')
