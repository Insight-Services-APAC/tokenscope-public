import type { PlacementStep, PlacementVerdict } from '../placement/placement-check'

export const READ_CADENCES = ['month', 'week'] as const
export type ReadCadence = (typeof READ_CADENCES)[number]

export interface OrgSetupSettings {
  top: { oid: string; name: string | null; email: string | null } | null
  readCadence: ReadCadence
  updatedAt: string | null
}

export interface OrgSetupSettingsUpdate {
  top?: { oid: string; name: string | null; email: string | null }
  readCadence?: ReadCadence
}

export interface OrgSetupRead {
  cycleId: string | null
  startedAt: string | null
  remaining: number
  failed: number
  complete: boolean
  now?: string
}

export interface OrgTreeNode {
  oid: string
  name: string | null
  email: string | null
  department: string | null
  parentOid: string | null
  users: number
  regionCounts: Record<string, number>
  spend30d: number
  leaderOf: { regionId: string; regionName: string } | null
  owns: { orgUnitId: string; name: string; regionId: string }[]
  decidedBy: Partial<Record<PlacementStep | 'none', number>>
}

export interface OrgTreeRegion {
  id: string
  name: string
  users: number
  inUnit: number
  leaders: { leaderId: string; oid: string; name: string | null; email: string | null }[]
}

export type OrgSetupTopHome =
  | { kind: 'not-a-user' }
  | { kind: 'unassigned'; teammateId: string; email: string; regionId: string }
  | { kind: 'placed'; teammateId: string; email: string; regionId: string; regionName: string; unitName: string }

export interface OrgTreeResponse {
  settings: OrgSetupSettings
  topHome: OrgSetupTopHome | null
  read: OrgSetupRead
  regions: OrgTreeRegion[]
  nodes: OrgTreeNode[]
  outsideTop: number
}

export interface ProposedChanges {
  leaders: { oid: string; regionId: string | null }[]
  newUnits: { key: string; ownerOid: string; regionId: string; name: string }[]
}

export interface PlacementMoveGroup {
  from: { regionId: string | null; regionName: string | null; orgUnitId: string | null; orgUnitName: string | null }
  to: { regionId: string | null; regionName: string | null; orgUnitId: string | null; orgUnitName: string | null }
  verdict: PlacementVerdict
  count: number
  spend30d: number
}

export interface OrgSetupPreviewResponse {
  byNode: Record<string, { regionChanges: number; unitChanges: number; groups: PlacementMoveGroup[] }>
  groups: PlacementMoveGroup[]
  notMoved: Partial<Record<PlacementVerdict, number>>
  manual: { teammateId: string; name: string | null; email: string; from: string; to: string }[]
}

export const ORG_SETUP_UNITS_MAX = 50

export interface OrgSetupUnitItem {
  ownerOid: string
  name: string
  regionId: string
  parentUnitId: string | null
}

export type OrgSetupUnitResult =
  | { ownerOid: string; status: 'created'; orgUnitId: string; code: string }
  | { ownerOid: string; status: 'refused'; reason: string; detail: string }

export interface OrgSetupUnitsResponse {
  results: OrgSetupUnitResult[]
}

export const DECISION_KINDS = [
  'moves-waiting',
  'new-team',
  'new-head',
  'owner-left',
  'leader-left',
  'no-placement',
  'not-read',
  'outside-top',
  'unit-under-other-region',
] as const
export type DecisionKind = (typeof DECISION_KINDS)[number]

export const DISMISSIBLE_KINDS = ['new-team', 'new-head', 'unit-under-other-region'] as const

export interface OrgSetupDecisionData {
  count?: number
  groups?: PlacementMoveGroup[]
  oid?: string
  name?: string | null
  email?: string | null
  department?: string | null
  users?: number
  regionId?: string | null
  regionName?: string | null
  parentUnitId?: string | null
  parentUnitName?: string | null
  orgUnitId?: string
  unitName?: string | null
  units?: { orgUnitId: string; name: string | null; regionId: string }[]
  ownerOid?: string
  ownerTeammateId?: string
  leaderId?: string
  leaderOid?: string
  leaderRegionId?: string
  lookupFailed?: number
  walkIncomplete?: number
}

export interface OrgSetupDecision {
  kind: DecisionKind
  subjectKey: string
  title: string
  detail: string
  data: OrgSetupDecisionData
}

export interface OrgSetupDecisionsResponse {
  read: OrgSetupRead
  decisions: OrgSetupDecision[]
}
