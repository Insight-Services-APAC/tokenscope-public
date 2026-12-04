import { consola } from 'consola'
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import type * as schema from '../../drizzle/schema'
import { makePlacementStore } from '../reconciliation/placement-store'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'
import { derivePlacement, makeChainCaches, type GetManager } from '../reconciliation/region-derivation'
import type { CasPlacementTarget, PlacementDerivation } from '../reconciliation/placement-service'
import {
  PLACED_VIA_ATTRIBUTE_RULE,
  PLACED_VIA_MANAGER_CHAIN,
  reenrichmentCandidatePredicate,
  type PlacementProvenance,
} from '../reconciliation/placement-provenance'
import {
  getUserManager,
  getDirectoryUserByMailOrUpnStrict,
  isTransientGraphFailure,
  WORKER_GRAPH_RETRIES,
  type DirectoryUser,
  type GraphCallOptions,
} from '../azure/directory'
import { rosterForRun, rosterReadProgress, rosterRefreshError, type DirectorySource, type RosterRefreshOutcome } from '../reconciliation/directory-roster'
import { DIRECTORY_SNAPSHOT_KEY } from '../reconciliation/directory-snapshot'

type Db = PostgresJsDatabase<typeof schema>

export const REENRICH_BUDGET_MS = 150_000

const ACTOR_SYSTEM = 'region-reenrichment-worker'

const PER_PERSON_LIMIT = 500
const ROSTER_LIMIT = 200_000
const LOOKED_STAMP_BATCH = 5_000

export interface RegionReenrichmentResult {
  considered: number
  rehomed: number
  alreadyCorrect: number
  unresolved: number
  errors: number
  casRefused: number
  deadlineHit: boolean
  snapshotErrors: number
  directory: DirectorySource | 'injected'
  rosterRefresh: RosterRefreshOutcome['status'] | null
  rosterRefreshError: string | null
  rosterReadProgress: string | null
  unchanged: number
}

export async function runRegionReenrichment(
  db: Db,
  opts?: {
    lookupDirectory?: (email: string) => Promise<DirectoryUser | null>
    getManager?: GetManager
    limit?: number
    budgetMs?: number
    now?: () => number
  },
): Promise<RegionReenrichmentResult> {
  const now = opts?.now ?? Date.now
  const deadline = now() + (opts?.budgetMs ?? REENRICH_BUDGET_MS)
  const graph: GraphCallOptions = { retries: WORKER_GRAPH_RETRIES, deadline }
  const store = makePlacementStore(db)
  const rules = await store.loadDirectoryRegionRules()
  const leaderMap = await store.loadActiveRegionLeaders()
  const unitOwnerMap = await store.loadActiveUnitOwners()
  const caches = makeChainCaches()
  const injected = opts?.lookupDirectory != null || opts?.getManager != null
  const run = injected ? null : await rosterForRun(db, { refresh: true, call: graph })
  const roster = run?.roster ?? null
  const getManager: GetManager =
    opts?.getManager ?? (roster ? roster.getManager : (oid) => getUserManager(oid, graph))
  const lookup =
    opts?.lookupDirectory ??
    (roster
      ? (email: string) => Promise.resolve(roster.byEmail(email))
      : (email: string) => getDirectoryUserByMailOrUpnStrict(email, graph))
  const limit = opts?.limit ?? (roster ? ROSTER_LIMIT : PER_PERSON_LIMIT)
  const holdingNodes = new Map<string, Promise<string>>()
  const holdingNodeFor = (regionId: string | null): Promise<string> => {
    const key = regionId ?? ''
    let node = holdingNodes.get(key)
    if (!node) {
      node = regionId ? store.unplacedOrgUnitIdForRegion(regionId) : store.unplacedOrgUnitId()
      holdingNodes.set(key, node)
      node.catch(() => holdingNodes.delete(key))
    }
    return node
  }

  const rows = await db.execute<{
    id: string
    email: string
    org_unit_id: string
    on_holding: boolean
    placed_via: string | null
    placed_owner_oid: string | null
    placed_attribute: string | null
    snapshot: Record<string, unknown> | null
  }>(sql`
    SELECT t.id::text AS id, t.email, t.org_unit_id::text AS org_unit_id, (ou.unit_type = ${HOLDING_UNIT_TYPE}) AS on_holding,
           t.metadata->>'placedVia' AS placed_via, t.metadata->>'placedOwnerOid' AS placed_owner_oid,
           t.metadata->>'placedAttribute' AS placed_attribute,
           CASE WHEN jsonb_typeof(t.metadata -> ${DIRECTORY_SNAPSHOT_KEY}::text) = 'object'
                THEN t.metadata -> ${DIRECTORY_SNAPSHOT_KEY}::text END AS snapshot
    FROM teammate t
    JOIN org_unit ou ON ou.id = t.org_unit_id
    WHERE ${reenrichmentCandidatePredicate(sql`t`, sql`ou`)}
    ORDER BY t.last_sync_at NULLS FIRST
    LIMIT ${limit}`)

  const result: RegionReenrichmentResult = {
    considered: rows.length,
    rehomed: 0,
    alreadyCorrect: 0,
    unresolved: 0,
    errors: 0,
    casRefused: 0,
    deadlineHit: false,
    snapshotErrors: 0,
    directory: injected ? 'injected' : (run?.source ?? 'per-person'),
    rosterRefresh: run?.refresh?.status ?? null,
    rosterRefreshError: rosterRefreshError(run?.refresh),
    rosterReadProgress: rosterReadProgress(run?.refresh),
    unchanged: 0,
  }
  if (run?.refresh?.status === 'failed') {
    consola.warn('[region-reenrichment] the directory roster could not be read again; using the one on record', {
      error: run.refresh.error,
      roster: roster ? roster.readAt.toISOString() : 'none',
    })
  }
  const snapshotIsCurrent = (
    row: (typeof rows)[number],
    dir: DirectoryUser,
    manager: PlacementDerivation['manager'],
  ): boolean => {
    const snap = row.snapshot
    if (!snap) return false
    const stored = (key: string): string | null => (typeof snap[key] === 'string' ? (snap[key] as string) : null)
    if (stored('department') !== (dir.department ?? null) || stored('companyName') !== (dir.companyName ?? null)) {
      return false
    }
    if (!manager) return true
    if (!('managerOid' in snap) || !('managerEmail' in snap)) return false
    return stored('managerOid') === (manager.oid ?? null) && stored('managerEmail') === (manager.email ?? null)
  }
  const looked: string[] = []
  const provenanceIsCurrent = (row: (typeof rows)[number], provenance: PlacementProvenance | null): boolean => {
    if (!provenance) return row.placed_via === null
    if (row.placed_via !== provenance.via) return false
    return provenance.via === PLACED_VIA_MANAGER_CHAIN
      ? row.placed_owner_oid === provenance.ownerOid
      : row.placed_attribute === provenance.attribute
  }

  for (const row of rows) {
    if (now() >= deadline) {
      result.deadlineHit = true
      break
    }
    try {
      const dir = await lookup(row.email)
      if (!dir) {
        result.unresolved += 1
        if (roster) {
          result.unchanged += 1
          looked.push(row.id)
        } else await store.stampPlacementAttempt([row.id])
        continue
      }
      let der: PlacementDerivation | null = null
      let derivationError: unknown = null
      try {
        der = await derivePlacement(dir, { rules, unitOwnerMap, leaderMap, getManager, caches })
      } catch (err) {
        derivationError = err
      }

      const snapshotCurrent = roster != null && snapshotIsCurrent(row, dir, der?.manager)
      try {
        if (!snapshotCurrent) {
          await store.captureDirectorySnapshot(row.id, {
            department: dir.department,
            companyName: dir.companyName,
            ...(der?.manager ? { manager: der.manager } : {}),
          })
        }
      } catch (err) {
        result.snapshotErrors += 1
        consola.warn('[region-reenrichment] directory snapshot failed', {
          email: row.email,
          error: err instanceof Error ? err.message : String(err),
        })
      }

      if (derivationError !== null) throw derivationError
      const derived = der!

      let target: CasPlacementTarget
      let provenance: PlacementProvenance | null
      if (derived.via === 'unit') {
        target = { kind: 'unit', orgUnitId: derived.orgUnitId!, regionId: derived.regionId! }
        provenance = derived.ownerOid ? { via: PLACED_VIA_MANAGER_CHAIN, ownerOid: derived.ownerOid } : null
      } else if (derived.via === 'unit-rule') {
        target = { kind: 'unit', orgUnitId: derived.orgUnitId!, regionId: derived.regionId! }
        provenance = derived.attribute ? { via: PLACED_VIA_ATTRIBUTE_RULE, attribute: derived.attribute } : null
      } else if (derived.regionId) {
        target = {
          kind: 'holding-node',
          orgUnitId: await holdingNodeFor(derived.regionId),
          regionId: derived.regionId,
        }
        provenance = null
      } else if (!row.on_holding) {
        target = { kind: 'holding-node', orgUnitId: await holdingNodeFor(null), regionId: null }
        provenance = null
      } else {
        result.unresolved += 1
        if (roster) {
          if (snapshotCurrent) result.unchanged += 1
          looked.push(row.id)
        } else await store.stampPlacementAttempt([row.id])
        continue
      }

      if (roster && target.orgUnitId === row.org_unit_id && provenanceIsCurrent(row, provenance)) {
        result.alreadyCorrect += 1
        if (snapshotCurrent) result.unchanged += 1
        looked.push(row.id)
        continue
      }

      const outcome = await store.placeTeammateIfStillSelected({
        teammateId: row.id,
        selectedOrgUnitId: row.org_unit_id,
        target,
        provenance,
        actorSystem: ACTOR_SYSTEM,
      })
      if (outcome === 'refused') {
        result.casRefused += 1
        await store.stampPlacementAttempt([row.id])
      } else if (outcome === 'moved') result.rehomed += 1
      else result.alreadyCorrect += 1
    } catch (err) {
      result.errors += 1
      const transient = isTransientGraphFailure(err)
      consola.warn('[region-reenrichment] identity failed', {
        email: row.email,
        transient,
        error: err instanceof Error ? err.message : String(err),
      })
      if (!transient) {
        try {
          await store.stampPlacementAttempt([row.id])
        } catch (stampErr) {
          consola.warn('[region-reenrichment] stamp after failure failed', {
            email: row.email,
            error: stampErr instanceof Error ? stampErr.message : String(stampErr),
          })
        }
      }
    }
  }

  for (let i = 0; i < looked.length; i += LOOKED_STAMP_BATCH) {
    try {
      await store.stampPlacementAttempt(looked.slice(i, i + LOOKED_STAMP_BATCH))
    } catch (err) {
      consola.warn('[region-reenrichment] the sync stamp failed for a batch of people', {
        people: Math.min(LOOKED_STAMP_BATCH, looked.length - i),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return result
}
