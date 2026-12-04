import type { PeoplePageMeta } from '../reports/types'
import type { HomeFilterKey, ManagerGroup, PlacementGroupKey, PlacementOption } from './placement-check-filter'

export interface ChainLink {
  oid: string
  name: string | null
  email: string | null
}

export type WalkEnd = 'top-of-chart' | 'hop-cap' | 'cycle' | 'graph-error' | 'not-in-directory'

export type PlacementStep = 'unit-rule' | 'chain-unit' | 'chain-region' | 'region-rule'

export const PLACEMENT_VERDICTS = [
  'ok',
  'unit-unverified',
  'move-region',
  'move-unit',
  'place',
  'needs-owner',
  'ambiguous-owner',
  'walk-incomplete',
  'no-signal',
  'lookup-failed',
  'manual',
] as const
export type PlacementVerdict = (typeof PLACEMENT_VERDICTS)[number]

export const APPLICABLE_VERDICTS = ['move-region', 'move-unit', 'place', 'manual'] as const

export interface PlacementHome {
  regionId: string | null
  regionName: string | null
  orgUnitId: string | null
  orgUnitName: string | null
  onHolding: boolean
}

export interface PlacementSeen {
  regionId: string | null
  orgUnitId: string | null
  provenance: Record<string, string> | null
}

export interface PlacementCheckRow {
  teammateId: string
  name: string | null
  email: string
  current: PlacementHome
  derived: PlacementHome & { step: PlacementStep | null }
  verdict: PlacementVerdict
  manual: boolean
  provenance: Record<string, string> | null
  spend30d: number
  gatheredAt: string
  why: {
    rule: { attribute: string; value: string } | null
    overruledRule?: { attribute: string; value: string } | null
    owner: { oid: string; name: string | null } | null
    leader: { oid: string; name: string | null } | null
    ambiguousOwners: Array<{ oid: string; name: string | null; unitNames: string[] }>
    chain: ChainLink[]
    walkEnd: WalkEnd
  }
  seen: PlacementSeen
}

export interface PlacementCheckResponse {
  cycle: { id: string; startedAt: string } | null
  remaining: number
  failedThisCycle: number
  evidenceAge: { oldest: string | null; newest: string | null }
  summary: Array<{ verdict: PlacementVerdict; count: number; spend30d: number }>
  rows: PlacementCheckRow[]
  people: PeoplePageMeta
  options: {
    currentRegions: PlacementOption[]
    derivedRegions: PlacementOption[]
    currentUnits: PlacementOption[]
    derivedUnits: PlacementOption[]
  }
  unknownFilters: HomeFilterKey[]
  managerGroups: ManagerGroup[]
  moreManagers: { groups: number; people: number }
  needsOwnerCount: number
}

export const MANAGER_GROUPS_SHOWN = 25

export interface PlacementApplySetRequest {
  groups: PlacementGroupKey[]
  manualIds?: string[]
}

export interface PlacementApplyRow {
  teammateId: string
  verdict: PlacementVerdict
  current: { regionId: string | null; orgUnitId: string | null }
  derived: { regionId: string | null; orgUnitId: string | null }
  seen: PlacementSeen
}

export interface PlacementApplySetResponse {
  rows: PlacementApplyRow[]
}

export interface PlacementPassResponse {
  checked: number
  errors: number
  remaining: number
}

export const PLACEMENT_APPLY_MAX = 200

export interface PlacementApplyRequest {
  items: PlacementApplyItem[]
}

export interface PlacementApplyItem {
  teammateId: string
  seen: PlacementSeen
  target: { regionId: string; orgUnitId: string | null }
  confirmManual?: boolean
}

export type PlacementApplyRefusal =
  | 'changed-since-check'
  | 'manual-not-confirmed'
  | 'derivation-changed'
  | 'target-invalid'
  | 'not-found'
  | 'error'

export interface PlacementApplyResponse {
  batchId: string
  results: Array<{ teammateId: string; outcome: 'moved' | 'refused'; reason?: PlacementApplyRefusal }>
}

export interface PlacementRulePreviewRequest {
  attribute: string
  match_mode: string
  match_value: string
  region_id?: string
  org_unit_id?: string
}

export interface PlacementRulePreviewResponse {
  evidenceAge: { oldest: string | null; newest: string | null }
  unchecked: number
  changes: Array<{ teammateId: string; name: string | null; email: string; from: PlacementHome; to: PlacementHome }>
}
