import { consola } from 'consola'
import { sql } from 'drizzle-orm'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import type * as schema from '../../drizzle/schema'
import { makePlacementStore } from './placement-store'
import {
  derivePlacement,
  makeChainCaches,
  resolvesToSingleUnit,
  type GetManager,
  type OwnedUnit,
  type RegionRuleSet,
} from './region-derivation'
import { rehomeSafePredicate } from './rehome-safety'
import {
  DERIVED_PLACEMENT_VIAS,
  PLACED_VIA_ATTRIBUTE_RULE,
  PLACED_VIA_MANAGER_CHAIN,
  type PlacementProvenance,
} from './placement-provenance'
import type { PlacementDerivation } from './placement-service'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'
import { getUserManager, getDirectoryUserByMailOrUpn, type DirectoryUser } from '../azure/directory'

type Db = PostgresJsDatabase<typeof schema>

export interface UnitRouteViability {
  unambiguousOwners: number
  unitRules: number
  viable: boolean
}

export interface ReresolveMove {
  teammateId: string
  email: string
  displayName: string | null
  fromOrgUnitId: string
  fromDisplayName: string
  toOrgUnitId: string
  toDisplayName: string
  via: 'unit' | 'unit-rule'
}

export interface ReresolveResult {
  regionId: string
  dryRun: boolean
  routes: UnitRouteViability
  candidates: number
  considered: number
  moved: number
  alreadyCorrect: number
  unresolved: number
  outOfRegion: number
  errors: number
  skipped: number
  snapshotErrors: number
  remaining: number
  moves: ReresolveMove[]
}

export interface ReresolveOpts {
  regionId: string
  dryRun?: boolean
  limit?: number
  lookupDirectory?: (email: string) => Promise<DirectoryUser | null>
  getManager?: GetManager
}

interface CandidateRow extends Record<string, unknown> {
  id: string
  email: string
  display_name: string | null
  org_unit_id: string
  org_unit_display_name: string
}

export async function runRegionReresolve(db: Db, opts: ReresolveOpts): Promise<ReresolveResult> {
  const limit = opts.limit ?? 50
  const dryRun = opts.dryRun ?? false
  const store = makePlacementStore(db)
  const rules = await store.loadDirectoryRegionRules()
  const leaderMap = await store.loadActiveRegionLeaders()
  const unitOwnerMap = await store.loadActiveUnitOwners()
  const routes = assessUnitRoutes(opts.regionId, unitOwnerMap, rules)

  const result: ReresolveResult = {
    regionId: opts.regionId,
    dryRun,
    routes,
    candidates: 0,
    considered: 0,
    moved: 0,
    alreadyCorrect: 0,
    unresolved: 0,
    outOfRegion: 0,
    errors: 0,
    skipped: 0,
    snapshotErrors: 0,
    remaining: 0,
    moves: [],
  }

  const countRows = await db.execute<{ n: string }>(sql`
    SELECT COUNT(*)::text AS n
    FROM teammate t
    JOIN org_unit ou ON ou.id = t.org_unit_id
    WHERE t.region_id = ${opts.regionId}::uuid
      AND t.is_active = TRUE
      AND (ou.unit_type = ${HOLDING_UNIT_TYPE} OR t.metadata->>'placedVia' IN ${[...DERIVED_PLACEMENT_VIAS]})
      AND ${rehomeSafePredicate(sql`t`)}
  `)
  result.candidates = Number([...countRows][0]?.n ?? 0)

  if (!routes.viable) {
    result.remaining = result.candidates
    return result
  }

  const rows = await db.execute<CandidateRow>(sql`
    SELECT t.id::text AS id, t.email, t.display_name,
           t.org_unit_id::text AS org_unit_id,
           ou.display_name AS org_unit_display_name
    FROM teammate t
    JOIN org_unit ou ON ou.id = t.org_unit_id
    WHERE t.region_id = ${opts.regionId}::uuid
      AND t.is_active = TRUE
      AND (ou.unit_type = ${HOLDING_UNIT_TYPE} OR t.metadata->>'placedVia' IN ${[...DERIVED_PLACEMENT_VIAS]})
      AND ${rehomeSafePredicate(sql`t`)}
    ORDER BY t.last_sync_at NULLS FIRST, t.id
    LIMIT ${limit}
  `)
  const candidateRows = [...rows]
  result.considered = candidateRows.length
  result.remaining = Math.max(0, result.candidates - candidateRows.length)

  const targetNames = new Map<string, string>()
  const caches = makeChainCaches()
  const getManager = opts.getManager ?? getUserManager
  const lookup = opts.lookupDirectory ?? getDirectoryUserByMailOrUpn
  const pending: Array<{ row: CandidateRow; orgUnitId: string; via: 'unit' | 'unit-rule'; provenance: PlacementProvenance | null }> = []

  for (const row of candidateRows) {
    try {
      const dir = await lookup(row.email)
      if (!dir) {
        result.unresolved += 1
        continue
      }

      let der: PlacementDerivation | null = null
      let derivationError: unknown = null
      try {
        der = await derivePlacement(dir, { rules, unitOwnerMap, leaderMap, getManager, caches })
      } catch (err) {
        derivationError = err
      }

      if (!dryRun) {
        try {
          await store.captureDirectorySnapshot(row.id, {
            department: dir.department,
            companyName: dir.companyName,
            ...(der?.manager ? { manager: der.manager } : {}),
          })
        } catch (err) {
          result.snapshotErrors += 1
          consola.warn('[region-reresolve] directory snapshot failed', {
            regionId: opts.regionId,
            email: row.email,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      if (derivationError !== null) throw derivationError
      const derived = der!

      // why(rbac): A cross-region change is not this caller's to make; the person is reported and left alone.
      if (derived.regionId && derived.regionId !== opts.regionId) {
        result.outOfRegion += 1
        continue
      }
      // why(rls): Under FORCE RLS a region admin cannot see other regions' owners, so no route means no change, never a de-placement.
      if (derived.via !== 'unit' && derived.via !== 'unit-rule') {
        result.unresolved += 1
        continue
      }
      if (derived.orgUnitId === row.org_unit_id) {
        result.alreadyCorrect += 1
        continue
      }

      pending.push({
        row,
        orgUnitId: derived.orgUnitId!,
        via: derived.via,
        provenance:
          derived.via === 'unit'
            ? derived.ownerOid
              ? { via: PLACED_VIA_MANAGER_CHAIN, ownerOid: derived.ownerOid }
              : null
            : derived.attribute
              ? { via: PLACED_VIA_ATTRIBUTE_RULE, attribute: derived.attribute }
              : null,
      })
    } catch (err) {
      result.errors += 1
      consola.warn('[region-reresolve] identity failed', {
        regionId: opts.regionId,
        email: row.email,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (pending.length > 0) {
    const ids = [...new Set(pending.map((p) => p.orgUnitId))]
    const nameRows = await db.execute<{ id: string; display_name: string }>(sql`
      SELECT id::text AS id, display_name FROM org_unit
      WHERE id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})
    `)
    for (const n of nameRows) targetNames.set(n.id, n.display_name)
  }

  for (const p of pending) {
    if (!dryRun) {
      const written = await store.homeTeammateIfStillDerivable(p.row.id, p.orgUnitId, opts.regionId)
      if (!written) {
        result.skipped += 1
        consola.warn('[region-reresolve] move skipped — a precondition changed under it', {
          regionId: opts.regionId,
          email: p.row.email,
          toOrgUnitId: p.orgUnitId,
        })
        continue
      }
      await store.setPlacementProvenance(p.row.id, p.provenance)
    }
    result.moved += 1
    result.moves.push({
      teammateId: p.row.id,
      email: p.row.email,
      displayName: p.row.display_name,
      fromOrgUnitId: p.row.org_unit_id,
      fromDisplayName: p.row.org_unit_display_name,
      toOrgUnitId: p.orgUnitId,
      toDisplayName: targetNames.get(p.orgUnitId) ?? 'that Business Unit',
      via: p.via,
    })
  }

  // why(perf): Stamp every row looked at, moved or not, so the oldest-first order reaches the tail; a dry run stamps nothing.
  if (!dryRun) await store.stampPlacementAttempt(candidateRows.map((r) => r.id))

  return result
}

export function assessUnitRoutes(
  regionId: string,
  unitOwnerMap: Map<string, OwnedUnit[]>,
  rules: RegionRuleSet,
): UnitRouteViability {
  let unambiguousOwners = 0
  for (const owned of unitOwnerMap.values()) {
    if (resolvesToSingleUnit(owned) && owned[0].regionId === regionId) unambiguousOwners += 1
  }
  let unitRules = 0
  for (const byValue of rules.exact.values()) {
    for (const target of byValue.values()) {
      if (target.orgUnitId && target.regionId === regionId) unitRules += 1
    }
  }
  for (const p of rules.prefix) {
    if (p.target.orgUnitId && p.target.regionId === regionId) unitRules += 1
  }
  return { unambiguousOwners, unitRules, viable: unambiguousOwners > 0 || unitRules > 0 }
}
