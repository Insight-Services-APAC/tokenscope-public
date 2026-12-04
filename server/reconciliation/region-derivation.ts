import type { ChainLink, WalkEnd, PlacementStep } from '../../shared/placement/placement-check'
import type { DirectoryUser } from '../azure/directory'
import type { DerivedManager, PlacementDerivation } from './placement-service'
import {
  REGION_ATTRIBUTE_KEYS,
  normalizeMatchValue,
  type RegionAttributeKey,
} from '../../shared/placement/region-attributes'

export const MAX_CHAIN_HOPS = 12

export interface ManagerEdge {
  oid: string
  email: string | null
  name?: string | null
}

export type GetManager = (oid: string) => Promise<ManagerEdge | null>

export interface OwnedUnit {
  orgUnitId: string
  regionId: string
}

export type ChainPlacement =
  | { kind: 'unit'; orgUnitId: string; regionId: string; ownerOid: string }
  | { kind: 'region'; regionId: string; leaderOid: string }
  | null

export interface ChainCaches {
  managerCache: Map<string, ManagerEdge | null>
  placementCache: Map<string, ChainPlacement>
}

export interface RuleTarget {
  regionId: string
  orgUnitId: string | null
}

export interface RegionRuleSet {
  exact: Map<RegionAttributeKey, Map<string, RuleTarget>>
  prefix: Array<{ attribute: RegionAttributeKey; value: string; target: RuleTarget }>
}

const EMPTY_RULE_SET: RegionRuleSet = { exact: new Map(), prefix: [] }

type _AssertAttrsAreDirectoryFields = RegionAttributeKey extends keyof DirectoryUser ? true : never
const _assertAttrsAreDirectoryFields: _AssertAttrsAreDirectoryFields = true
void _assertAttrsAreDirectoryFields

export type DirectoryAttributes = Record<RegionAttributeKey, string | null>

export function directoryAttributesOf(dir: Pick<DirectoryUser, RegionAttributeKey> | null): DirectoryAttributes {
  const out = {} as DirectoryAttributes
  for (const key of REGION_ATTRIBUTE_KEYS) out[key] = dir?.[key] ?? null
  return out
}

export interface AttributeMatch {
  regionId: string
  orgUnitId: string | null
  attribute: RegionAttributeKey
  value: string
  conflict: boolean
}

export function mapAttributesToRegion(
  dir: Pick<DirectoryUser, RegionAttributeKey>,
  rules: RegionRuleSet = EMPTY_RULE_SET,
): AttributeMatch | null {
  const hits: Array<{ attribute: RegionAttributeKey; value: string; target: RuleTarget }> = []
  for (const attr of REGION_ATTRIBUTE_KEYS) {
    const norm = normalizeMatchValue(dir[attr] ?? null)
    if (!norm) continue
    const exact = rules.exact.get(attr)?.get(norm)
    if (exact) {
      hits.push({ attribute: attr, value: norm, target: exact })
      continue
    }
    const pfx = rules.prefix.find((p) => p.attribute === attr && norm.startsWith(p.value))
    if (pfx) hits.push({ attribute: attr, value: pfx.value, target: pfx.target })
  }
  if (hits.length === 0) return null
  const winner = hits[0]!
  const conflict = hits.some(
    (h) =>
      h.target.regionId !== winner.target.regionId || h.target.orgUnitId !== winner.target.orgUnitId,
  )
  return {
    regionId: winner.target.regionId,
    orgUnitId: winner.target.orgUnitId,
    attribute: winner.attribute,
    value: winner.value,
    conflict,
  }
}

export function resolvesToSingleUnit(owned: OwnedUnit[] | undefined): owned is [OwnedUnit] {
  return resolvesToSingleUnitCount(owned?.length ?? 0)
}

export function resolvesToSingleUnitCount(unitCount: number): boolean {
  return unitCount === UNAMBIGUOUS_OWNER_UNIT_COUNT
}

export const UNAMBIGUOUS_OWNER_UNIT_COUNT = 1

export type { ChainLink, WalkEnd, PlacementStep } from '../../shared/placement/placement-check'

export interface PlacementEvidence {
  attributes: DirectoryAttributes
  chain: ChainLink[]
  walkEnd: WalkEnd
}

export interface PlacementConfig {
  rules: RegionRuleSet
  unitOwnerMap: Map<string, OwnedUnit[]>
  leaderMap: Map<string, string>
  maxHops: number
}


export interface PlacementDecision {
  orgUnitId?: string
  regionId?: string
  step: PlacementStep | null
  ownerOid?: string
  leaderOid?: string
  rule?: { attribute: RegionAttributeKey; value: string }
  ambiguousOwners: Array<{ oid: string; units: OwnedUnit[] }>
  conflict?: boolean
}

type ChainMaps = Pick<PlacementConfig, 'unitOwnerMap' | 'leaderMap'>

interface ChainScan {
  unit?: { orgUnitId: string; regionId: string; ownerOid: string }
  leader?: { oid: string; regionId: string }
  ambiguousOwners: PlacementDecision['ambiguousOwners']
}

function scanChain(oids: readonly string[], maps: ChainMaps): ChainScan {
  const scan: ChainScan = { ambiguousOwners: [] }
  for (const oid of oids) {
    const owned = maps.unitOwnerMap.get(oid)
    if (resolvesToSingleUnit(owned)) {
      scan.unit = { orgUnitId: owned[0].orgUnitId, regionId: owned[0].regionId, ownerOid: oid }
      break
    }
    if (owned?.length) scan.ambiguousOwners.push({ oid, units: owned })
    if (!scan.leader) {
      const regionId = maps.leaderMap.get(oid)
      if (regionId !== undefined) scan.leader = { oid, regionId }
    }
  }
  return scan
}

function chainOutcome(scan: ChainScan, tail: ChainPlacement | undefined): ChainPlacement {
  if (scan.unit) return { kind: 'unit', ...scan.unit }
  if (tail?.kind === 'unit') return tail
  if (scan.leader) return { kind: 'region', regionId: scan.leader.regionId, leaderOid: scan.leader.oid }
  return tail ?? null
}

function decide(
  byAttr: AttributeMatch | null,
  chain: ChainPlacement,
  ambiguousOwners: PlacementDecision['ambiguousOwners'],
): PlacementDecision {
  const rule = byAttr ? { attribute: byAttr.attribute, value: byAttr.value } : undefined
  if (byAttr?.orgUnitId) {
    return { orgUnitId: byAttr.orgUnitId, regionId: byAttr.regionId, step: 'unit-rule', rule, conflict: byAttr.conflict, ambiguousOwners }
  }
  if (chain?.kind === 'unit') {
    return { orgUnitId: chain.orgUnitId, regionId: chain.regionId, step: 'chain-unit', ownerOid: chain.ownerOid, ambiguousOwners }
  }
  if (chain?.kind === 'region') {
    return { regionId: chain.regionId, step: 'chain-region', leaderOid: chain.leaderOid, ambiguousOwners }
  }
  if (byAttr) {
    return { regionId: byAttr.regionId, step: 'region-rule', rule, conflict: byAttr.conflict, ambiguousOwners }
  }
  return { step: null, ambiguousOwners }
}

export function decidePlacement(evidence: PlacementEvidence, config: PlacementConfig): PlacementDecision {
  const oids = evidence.chain.slice(0, config.maxHops + 1).map((l) => l.oid)
  const scan = scanChain(oids, config)
  return decide(mapAttributesToRegion(evidence.attributes, config.rules), chainOutcome(scan, undefined), scan.ambiguousOwners)
}

export async function gatherPlacementEvidence(
  dir: DirectoryUser | null,
  deps: { getManager: GetManager; managerCache: Map<string, ManagerEdge | null>; maxHops?: number },
): Promise<PlacementEvidence> {
  const attributes = directoryAttributesOf(dir)
  if (!dir?.oid) return { attributes, chain: [], walkEnd: 'not-in-directory' }
  const maxHops = deps.maxHops ?? MAX_CHAIN_HOPS
  const chain: ChainLink[] = [{ oid: dir.oid, name: dir.displayName || null, email: dir.email || null }]
  for (;;) {
    const at = chain[chain.length - 1]!.oid
    let manager: ManagerEdge | null
    try {
      manager = await fetchManager(at, deps.getManager, deps.managerCache)
    } catch {
      return { attributes, chain, walkEnd: 'graph-error' }
    }
    if (!manager?.oid) return { attributes, chain, walkEnd: 'top-of-chart' }
    if (chain.some((l) => l.oid === manager.oid)) return { attributes, chain, walkEnd: 'cycle' }
    if (chain.length > maxHops) return { attributes, chain, walkEnd: 'hop-cap' }
    chain.push({ oid: manager.oid, name: manager.name ?? null, email: manager.email })
  }
}

async function fetchManager(
  oid: string,
  getManager: GetManager,
  managerCache: Map<string, ManagerEdge | null>,
): Promise<ManagerEdge | null> {
  if (!managerCache.has(oid)) managerCache.set(oid, await getManager(oid))
  return managerCache.get(oid)!
}

export interface ChainWalkDeps extends ChainMaps {
  getManager: GetManager
  caches: ChainCaches
  maxHops?: number
}

async function walkChain(startOid: string, deps: ChainWalkDeps): Promise<{ path: string[]; tail?: ChainPlacement }> {
  const maxHops = deps.maxHops ?? MAX_CHAIN_HOPS
  const { managerCache, placementCache } = deps.caches
  const path: string[] = []
  let tail: ChainPlacement | undefined
  let complete = true
  let current = startOid
  for (;;) {
    const cached = placementCache.get(current)
    if (cached !== undefined) {
      tail = cached
      break
    }
    if (path.includes(current)) {
      complete = false
      break
    }
    path.push(current)
    if (resolvesToSingleUnit(deps.unitOwnerMap.get(current))) break
    const manager = await fetchManager(current, deps.getManager, managerCache)
    if (!manager?.oid) break
    if (path.length > maxHops) {
      complete = false
      break
    }
    current = manager.oid
  }
  const cacheable = complete ? path.length : Math.min(1, path.length)
  for (let i = 0; i < cacheable; i++) {
    placementCache.set(path[i]!, chainOutcome(scanChain(path.slice(i), deps), tail))
  }
  return { path, tail }
}

export async function resolvePlacementViaManagerChain(startOid: string, deps: ChainWalkDeps): Promise<ChainPlacement> {
  const { path, tail } = await walkChain(startOid, deps)
  return chainOutcome(scanChain(path, deps), tail)
}

export async function derivePlacement(
  dir: DirectoryUser,
  deps: ChainWalkDeps & { rules: RegionRuleSet },
): Promise<PlacementDerivation> {
  const byAttr = mapAttributesToRegion(dir, deps.rules)
  let chain: ChainPlacement = null
  let manager: DerivedManager | undefined
  const chainCanAnswer = deps.unitOwnerMap.size > 0 || deps.leaderMap.size > 0
  if (!byAttr?.orgUnitId && dir.oid && chainCanAnswer) {
    const { path, tail } = await walkChain(dir.oid, deps)
    chain = chainOutcome(scanChain(path, deps), tail)
    manager = directManagerFrom(deps.caches, dir.oid)
  }
  const d = decide(byAttr, chain, [])
  switch (d.step) {
    case 'unit-rule':
      return { orgUnitId: d.orgUnitId, regionId: d.regionId, via: 'unit-rule', attribute: d.rule!.attribute, conflict: d.conflict }
    case 'chain-unit':
      return { orgUnitId: d.orgUnitId, regionId: d.regionId, ownerOid: d.ownerOid, via: 'unit', manager }
    case 'chain-region':
      return { regionId: d.regionId, via: 'manager', manager }
    case 'region-rule':
      return { regionId: d.regionId, via: 'attribute', attribute: d.rule!.attribute, conflict: d.conflict, manager }
    default:
      return { via: null, manager }
  }
}

function directManagerFrom(caches: ChainCaches, oid: string): DerivedManager | undefined {
  if (!caches.managerCache.has(oid)) return undefined
  const edge = caches.managerCache.get(oid) ?? null
  return { oid: edge?.oid ?? null, email: edge?.email ?? null }
}

export function makeChainCaches(): ChainCaches {
  return { managerCache: new Map(), placementCache: new Map() }
}
