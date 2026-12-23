import { createError } from 'h3'
import type { H3Event } from 'h3'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { requireReportScope } from '../auth/report-scope'
import { requireRole } from '../auth/rbac'
import { regionScopeGrant, type RegionScopeGrant } from '../../shared/auth/report-visibility'
import { ALL_REGIONS } from '../../shared/reports/types'
import {
  resolveRegionalScope,
  fetchRegionOptions,
  type RegionalScope,
  type RegionRef,
} from './regional'

type Tx = PostgresJsDatabase<Record<string, unknown>>

export type RegionParam = string | undefined

export interface RegionSelector {
  regionOptions: RegionRef[]
  allRegionsAvailable: boolean
}

export type ResolvedRegionRequest =
  | ({ width: 'all-regions'; grant: RegionScopeGrant } & RegionSelector)
  | ({ width: 'region'; grant: RegionScopeGrant; scope: RegionalScope } & RegionSelector)

export function isAllRegions(region: RegionParam): boolean {
  return region === ALL_REGIONS
}

export function isValidRegionParam(v: string): boolean {
  return (
    v === ALL_REGIONS ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
  )
}

export async function resolveRegionRequest(
  event: H3Event,
  tx: Tx,
  params: { region?: RegionParam; ou?: string | null },
): Promise<ResolvedRegionRequest> {
  const wantsAll = isAllRegions(params.region)

  if (wantsAll) {
    if (params.ou) {
      throw createError({
        statusCode: 400,
        statusMessage: 'Bad Request',
        data: {
          type: 'https://tokenscope.example.com/errors/bad-request',
          title: 'Bad Request',
          status: 400,
          detail: "`ou` is a drill within one region and cannot be combined with `region=all`.",
        },
      })
    }
    const { session, grants } = await requireReportScope(event, tx, 'region', {
      width: 'all-regions',
    })
    const grant = regionScopeGrant(grants, session.role)
    return {
      width: 'all-regions',
      grant,
      ...(await selectorFor(tx, grant, session.regionId)),
    }
  }

  const caller = await requireRole(
    event,
    'developer',
    'manager',
    'admin',
    'platform-admin',
  )
  // why(rbac): gate the tab first; a caller with regional false holds no region, and resolveRegionalScope would give them the home region.
  const { grants } = await requireReportScope(event, tx, 'region', { width: 'region' })
  const grant = regionScopeGrant(grants, caller.role)
  const scope = await resolveRegionalScope(
    tx,
    caller,
    { region: params.region, ou: params.ou },
    { crossRegion: grant.crossRegion },
  )
  return {
    width: 'region',
    grant,
    scope,
    ...(await selectorFor(tx, grant, caller.regionId, scope)),
  }
}

async function selectorFor(
  tx: Tx,
  grant: RegionScopeGrant,
  ownRegionId: string,
  scope?: RegionalScope,
): Promise<RegionSelector> {
  if (grant.crossRegion) {
    return {
      regionOptions: scope ? scope.regionOptions : await fetchRegionOptions(tx),
      allRegionsAvailable: grant.allRegions,
    }
  }
  if (!grant.allRegions || !grant.ownRegion) {
    return { regionOptions: [], allRegionsAvailable: grant.allRegions }
  }
  const own =
    scope?.region ?? (await fetchRegionOptions(tx)).find((r) => r.id === ownRegionId) ?? null
  return { regionOptions: own ? [own] : [], allRegionsAvailable: true }
}
