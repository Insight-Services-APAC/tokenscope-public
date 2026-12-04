import { consola } from 'consola'
import { getDirectoryUserByMailOrUpn, type DirectoryUser } from '../azure/directory'
import { decidePlacement, type PlacementCandidate, type PlacementReason } from './placement'
import type { DirectorySnapshot } from './directory-snapshot'
import type { OwnedUnit, RegionRuleSet } from './region-derivation'
import {
  PLACED_VIA_ATTRIBUTE_RULE,
  PLACED_VIA_MANAGER_CHAIN,
  type PlacementProvenance,
} from './placement-provenance'
import type { RegionAttributeKey } from '../../shared/placement/region-attributes'

export interface PlacementStore {
  findTeammateByEmail(
    email: string,
    displayName?: string | null,
    oid?: string | null,
  ): Promise<{ id: string; onUnplaced: boolean; rehomeSafe: boolean } | null>
  loadCostOwningCandidates(): Promise<PlacementCandidate[]>
  unplacedOrgUnitId(): Promise<string>
  unplacedOrgUnitIdForRegion(regionId: string): Promise<string>
  loadDirectoryRegionRules(): Promise<RegionRuleSet>
  loadActiveRegionLeaders(): Promise<Map<string, string>>
  loadActiveUnitOwners(): Promise<Map<string, OwnedUnit[]>>
  createBillTeammate(args: { email: string; displayName: string | null; orgUnitId: string }): Promise<string>
  homeTeammate(teammateId: string, orgUnitId: string): Promise<boolean>
  homeTeammateIfStillDerivable(
    teammateId: string,
    orgUnitId: string,
    regionId: string,
  ): Promise<boolean>
  placeTeammateIfStillSelected(input: CasPlacementInput): Promise<CasPlacementOutcome>
  stampPlacementAttempt(teammateIds: string[]): Promise<void>
  setPlacementProvenance(teammateId: string, prov: PlacementProvenance | null): Promise<void>
  captureDirectorySnapshot(teammateId: string, snap: DirectorySnapshot): Promise<void>
  replayOwedBills(teammateId: string, email: string): Promise<number>
}

export type CasPlacementTarget =
  | { kind: 'unit'; orgUnitId: string; regionId: string }
  | { kind: 'holding-node'; orgUnitId: string; regionId: string | null }

export interface CasPlacementInput {
  teammateId: string
  selectedOrgUnitId: string
  target: CasPlacementTarget
  provenance: PlacementProvenance | null
  actorSystem: string
}

export type CasPlacementOutcome = 'moved' | 'provenance-only' | 'refused'

export interface DerivedManager {
  oid: string | null
  email: string | null
}

export interface PlacementDerivation {
  orgUnitId?: string
  regionId?: string
  ownerOid?: string
  via: 'unit' | 'unit-rule' | 'attribute' | 'manager' | null
  attribute?: RegionAttributeKey
  conflict?: boolean
  manager?: DerivedManager
}

export interface PlacementDeps {
  store: PlacementStore
  lookupDirectory?: (email: string) => Promise<DirectoryUser | null>
  derivePlacement?: (dir: DirectoryUser) => Promise<PlacementDerivation>
  fallbackRegionId?: string
}

export type PlacementVia =
  | 'cost-centre'
  | 'unit'
  | 'unit-rule'
  | 'manager'
  | 'attribute'
  | 'billing-region'
  | 'global'

export interface PlaceOutcome {
  teammateId: string
  created: boolean
  placed: boolean
  reason: PlacementReason | 'directory-miss'
  replayedBills: number
  placedVia: PlacementVia
  placedAttribute?: RegionAttributeKey
  placedConflict?: boolean
  homed: boolean
}

export interface BillHome {
  orgUnitId: string
  placedVia: PlacementVia
  placed: boolean
  provenance: PlacementProvenance | null
  placedAttribute?: RegionAttributeKey
  placedConflict?: boolean
  derivedManager: PlacementDerivation['manager']
  reason: PlaceOutcome['reason']
}

export async function decideBillHome(
  dir: DirectoryUser | null,
  deps: Pick<PlacementDeps, 'store' | 'derivePlacement' | 'fallbackRegionId'>,
): Promise<BillHome> {
  const { store } = deps
  const candidates = await store.loadCostOwningCandidates()
  const decision = dir ? decidePlacement(dir.costCenter, candidates) : null
  const reason: PlaceOutcome['reason'] = dir ? decision!.reason : 'directory-miss'

  let orgUnitId: string
  let placedVia: PlacementVia
  let placed: boolean
  let provenance: PlacementProvenance | null = null
  let placedAttribute: RegionAttributeKey | undefined
  let placedConflict: boolean | undefined
  let derivedManager: PlacementDerivation['manager']
  if (decision?.placed) {
    orgUnitId = decision.orgUnitId!
    placedVia = 'cost-centre'
    placed = true
  } else {
    const der = dir && deps.derivePlacement ? await deps.derivePlacement(dir) : null
    derivedManager = der?.manager
    if (der?.via === 'unit') {
      orgUnitId = der.orgUnitId!
      placedVia = 'unit'
      placed = true
      provenance = der.ownerOid ? { via: PLACED_VIA_MANAGER_CHAIN, ownerOid: der.ownerOid } : null
    } else if (der?.via === 'unit-rule') {
      orgUnitId = der.orgUnitId!
      placedVia = 'unit-rule'
      placed = true
      placedAttribute = der.attribute
      placedConflict = der.conflict
      provenance = der.attribute ? { via: PLACED_VIA_ATTRIBUTE_RULE, attribute: der.attribute } : null
    } else if (der?.regionId) {
      orgUnitId = await store.unplacedOrgUnitIdForRegion(der.regionId)
      placedVia = der.via === 'manager' ? 'manager' : 'attribute'
      if (der.via === 'attribute') {
        placedAttribute = der.attribute
        placedConflict = der.conflict
      }
      placed = false
    } else if (deps.fallbackRegionId) {
      orgUnitId = await store.unplacedOrgUnitIdForRegion(deps.fallbackRegionId)
      placedVia = 'billing-region'
      placed = false
    } else {
      orgUnitId = await store.unplacedOrgUnitId()
      placedVia = 'global'
      placed = false
    }
  }
  return { orgUnitId, placedVia, placed, provenance, placedAttribute, placedConflict, derivedManager, reason }
}

export async function provisionAndPlace(emailRaw: string, deps: PlacementDeps): Promise<PlaceOutcome> {
  const email = emailRaw.trim().toLowerCase()
  const lookup = deps.lookupDirectory ?? getDirectoryUserByMailOrUpn
  const { store } = deps

  const dir = await lookup(email)

  const { orgUnitId, placedVia, placed, provenance, placedAttribute, placedConflict, derivedManager, reason } =
    await decideBillHome(dir, deps)

  const existing = await store.findTeammateByEmail(email, dir?.displayName ?? null, dir?.oid ?? null)
  let teammateId: string
  let created = false
  let homed = false
  if (existing === null) {
    teammateId = await store.createBillTeammate({ email, displayName: dir?.displayName ?? null, orgUnitId })
    created = true
    homed = true
  } else {
    teammateId = existing.id
    if (existing.onUnplaced && existing.rehomeSafe) {
      homed = await store.homeTeammate(teammateId, orgUnitId)
    }
  }

  if (homed) {
    await store.setPlacementProvenance(teammateId, provenance)
  }

  if (dir) {
    try {
      await store.captureDirectorySnapshot(teammateId, {
        department: dir.department,
        companyName: dir.companyName,
        ...(derivedManager ? { manager: derivedManager } : {}),
      })
    } catch (err) {
      consola.warn('[placement] directory snapshot failed', {
        email,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const replayedBills = await store.replayOwedBills(teammateId, email)

  return { teammateId, created, placed, reason, replayedBills, placedVia, placedAttribute, placedConflict, homed }
}
