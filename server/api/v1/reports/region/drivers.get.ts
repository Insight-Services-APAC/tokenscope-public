import { defineEventHandler, getValidatedQuery } from 'h3'
import { z } from 'zod'
import { parseSpendLens } from '../../../../../shared/usage/lens'
import type { MeasureLanes } from '../../../../../shared/reports/types'
import type { DriversResult } from '../../../../reporting/engine/drivers'
import { requireAuth } from '../../../../utils/auth'
import { withRequestRls } from '../../../../db/request-rls'
import {
  withReportCache,
  memoizedScan,
  identityKey,
  normalizedQuery,
  regionRequestKey,
} from '../../../../reporting/report-cache'
import { resolveReportWindow, DATE_REGEX } from '../../../../reporting/params'
import { resolveRegionRequest, isValidRegionParam } from '../../../../reporting/region-scope'
import {
  fetchAcrossDrivers,
  fetchConcentration,
  ACROSS_DRIVER_AXES,
  type AcrossDriverAxis,
} from '../../../../reporting/across-regions'
import { parsePeoplePage, peoplePageQueryShape } from '../../../../reporting/engine/people-page'
import {
  fetchRegionalDrivers,
  REGIONAL_DRIVER_AXES,
  type RegionalDriverAxis,
} from '../../../../reporting/regional'
import { MONTH_REGEX, monthKeyUtc } from '../../../../utils/period'
import { copilotChargebackEnabled } from '../../../../reports/copilot-mode'

const Query = z.object({
  month: z.string().regex(MONTH_REGEX).optional(),
  from: z.string().regex(DATE_REGEX).optional(),
  to: z.string().regex(DATE_REGEX).optional(),
  region: z.string().refine(isValidRegionParam, 'region must be a uuid or "all"').optional(),
  ou: z.string().uuid().optional(),
  axis: z.string().optional(),
  lane: z.string().optional(),
  ...peoplePageQueryShape,
})

export default defineEventHandler(async (event) => {
  const query = await getValidatedQuery(event, (d) => Query.parse(d))
  const win = resolveReportWindow(query)
  const month = win.monthStr ?? monthKeyUtc(new Date(win.startIso))
  const lane = parseSpendLens(query.lane)
  const billing = { copilotChargeback: copilotChargebackEnabled() }
  const people = parsePeoplePage(query)

  const req = await withRequestRls(event, (tx) =>
    resolveRegionRequest(event, tx, { region: query.region, ou: query.ou }),
  )
  const session = await requireAuth(event)
  const idKey = identityKey(session)

  return await withReportCache(
    event,
    ['region/drivers', normalizedQuery(query), idKey, regionRequestKey(req)],
    () => withRequestRls(event, async (tx) => {
    if (req.width === 'all-regions') {
      const axis = parseAxis<AcrossDriverAxis>(query.axis, ACROSS_DRIVER_AXES)
      const [drivers, concentration] = await Promise.all([
        fetchAcrossDrivers(tx, win, axis, lane, { ...billing, people }),
        memoizedScan(['concentration', idKey, win.startIso, win.endIso], () =>
          fetchConcentration(tx, win),
        ),
      ])
      return {
        month,
        width: 'all-regions' as const,
        axis,
        lane,
        region: null,
        headlineUsd: drivers.headlineUsd,
        rows: drivers.rows,
        ...(drivers.people ? { people: drivers.people } : {}),
        concentration,
        measureLanes: measureLanesFor(drivers, { concentration: 'attributed' }),
        ...(drivers.billedLane ? { billedLane: drivers.billedLane } : {}),
        ...(drivers.chargebackCoverage
          ? { chargebackCoverage: drivers.chargebackCoverage }
          : {}),
        ...(drivers.unallocatedUsd !== undefined
          ? { unallocatedUsd: drivers.unallocatedUsd }
          : {}),
        ...(drivers.axisNote ? { axisNote: drivers.axisNote } : {}),
        ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
      }
    }

    const { scope } = req
    const axis = parseAxis<RegionalDriverAxis>(query.axis, REGIONAL_DRIVER_AXES)
    const firstPage = axis === 'teammate' && lane === 'usage' && !people.after && !people.q
    const drivers = await fetchRegionalDrivers(tx, scope, win, axis, lane, {
      ...billing,
      people,
      concentration: firstPage,
    })
    const concentration = drivers.concentration ?? null
    return {
      month,
      width: 'region' as const,
      axis,
      lane,
      region: scope.region,
      drill: scope.ou ? { ouId: scope.ou.id, displayName: scope.ou.displayName } : null,
      headlineUsd: drivers.headlineUsd,
      rows: drivers.rows,
      ...(drivers.people ? { people: drivers.people } : {}),
      ...(concentration ? { concentration } : {}),
      measureLanes: measureLanesFor(drivers, concentration ? { concentration: 'attributed' } : {}),
      ...(drivers.billedLane ? { billedLane: drivers.billedLane } : {}),
      ...(drivers.chargebackCoverage ? { chargebackCoverage: drivers.chargebackCoverage } : {}),
      ...(drivers.unallocatedUsd !== undefined ? { unallocatedUsd: drivers.unallocatedUsd } : {}),
      ...(drivers.axisNote ? { axisNote: drivers.axisNote } : {}),
      ...(win.isMonth ? {} : { range: { from: win.from, to: win.to } }),
    }
    }),
  )
})

function measureLanesFor(drivers: DriversResult, extra: MeasureLanes = {}): MeasureLanes {
  return {
    rows: drivers.lane,
    headlineUsd: drivers.lane,
    ...(drivers.billedLane
      ? { 'billedLane.billedUsd': 'billed' as const, 'billedLane.consumptionUsd': 'billed' as const }
      : {}),
    ...(drivers.unallocatedUsd !== undefined ? { unallocatedUsd: 'attributed' as const } : {}),
    ...extra,
  }
}

function parseAxis<T extends string>(raw: string | undefined, valid: readonly T[]): T {
  return (valid as readonly string[]).includes(raw ?? '') ? (raw as T) : ('project' as T)
}
