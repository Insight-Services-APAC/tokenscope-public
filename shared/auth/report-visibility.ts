import { consola } from 'consola'
import type { Role } from './roles'

export const REPORT_ACCESS_PERMISSIONS = ['operational', 'finance', 'finops'] as const
export type ReportAccessPermission = (typeof REPORT_ACCESS_PERMISSIONS)[number]

export function isReportAccessPermission(v: string): v is ReportAccessPermission {
  return (REPORT_ACCESS_PERMISSIONS as readonly string[]).includes(v)
}

export const REPORT_ACCESS_PERMISSION_LABELS: Record<ReportAccessPermission, string> = {
  operational: 'Operational reporting (whole company)',
  finance: 'Finance reporting (whole company)',
  finops: 'FinOps reporting (whole company)',
}

export const REPORT_ACCESS_PERMISSION_DESCRIPTIONS: Record<ReportAccessPermission, string> = {
  operational:
    'Company-wide reporting: every region and Business Unit view, including their billed-spend figures.',
  finance:
    'The whole-company finance pack (month close, Business Unit invoices). With the Microsoft 365 Copilot preview on, also the Microsoft 365 page, with its lists of people by name: idle seats and people at a Microsoft limit.',
  finops:
    'Everything operational and finance reporting open, plus the FinOps tab: what could be saved, by Business Unit, project and named person, and its campaigns. With the Microsoft 365 Copilot preview on, also the Microsoft 365 page, with its lists of people by name: idle seats and people at a Microsoft limit.',
}

export interface ReportScopeGrants {
  across: boolean
  regional: 'own-region' | 'all-regions' | false
  costCentre: 'owned-or-subtree' | 'all' | false
  finance: boolean
  finops: boolean
  teammate: 'people-scope' | false
  project: 'membership' | 'member-in-scope' | 'region-wide' | false
}

function peopleScopeGrant(
  g: Pick<ReportScopeGrants, 'across' | 'regional' | 'costCentre'>,
): 'people-scope' | false {
  if (g.costCentre !== false) return 'people-scope'
  if (g.regional === 'all-regions' || g.across) return 'people-scope'
  return false
}

function projectDepthGrant(
  g: Pick<ReportScopeGrants, 'across' | 'regional' | 'costCentre'>,
): 'membership' | 'member-in-scope' | 'region-wide' {
  if (g.regional === 'all-regions' || g.across) return 'region-wide'
  if (g.costCentre !== false) return 'member-in-scope'
  return 'membership'
}

type GrantWidths = Pick<ReportScopeGrants, 'across' | 'regional' | 'costCentre' | 'finance' | 'finops'>

function withDrillGrants(
  g: GrantWidths,
): ReportScopeGrants {
  return { ...g, teammate: peopleScopeGrant(g), project: projectDepthGrant(g) }
}

export function baselineGrants(role: Role, ownsCostCentre: boolean): ReportScopeGrants {
  const devTier: ReportScopeGrants = withDrillGrants({
    across: false,
    regional: 'own-region',
    costCentre: ownsCostCentre ? 'owned-or-subtree' : false,
    finance: false,
    finops: false,
  })
  switch (role) {
    case 'developer':
    case 'finance':
    case 'global-finops':
      return devTier
    case 'manager':
      return withDrillGrants({
        across: false,
        regional: 'own-region',
        costCentre: 'owned-or-subtree',
        finance: false,
        finops: false,
      })
    case 'admin':
      // why(rbac): a region admin reads every region's reports; these grants gate reads only, and every admin write keeps its own region check.
      return withDrillGrants({
        across: true,
        regional: 'all-regions',
        costCentre: 'all',
        finance: false,
        finops: false,
      })
    case 'platform-admin':
      // why(rbac): org-wide roles take costCentre all (the unbounded arm), never the org-subtree predicate, whose GUC arm is unconditionally true for them.
      return withDrillGrants({
        across: true,
        regional: 'all-regions',
        costCentre: 'all',
        finance: true,
        finops: true,
      })
    default: {
      consola.error(
        `baselineGrants: unrecognised role '${role as string}' — defaulting to developer-tier grants`,
      )
      return devTier
    }
  }
}

export const OPERATIONAL_OVERLAY: Pick<ReportScopeGrants, 'across' | 'regional' | 'costCentre'> = {
  across: true,
  regional: 'all-regions',
  costCentre: 'all',
}

function regionalRank(v: ReportScopeGrants['regional']): 0 | 1 | 2 {
  return v === 'all-regions' ? 2 : v === 'own-region' ? 1 : 0
}
function widerRegional(
  a: ReportScopeGrants['regional'],
  b: ReportScopeGrants['regional'],
): ReportScopeGrants['regional'] {
  return regionalRank(a) >= regionalRank(b) ? a : b
}
function costCentreRank(v: ReportScopeGrants['costCentre']): 0 | 1 | 2 {
  return v === 'all' ? 2 : v === 'owned-or-subtree' ? 1 : 0
}
function widerCostCentre(
  a: ReportScopeGrants['costCentre'],
  b: ReportScopeGrants['costCentre'],
): ReportScopeGrants['costCentre'] {
  return costCentreRank(a) >= costCentreRank(b) ? a : b
}

function unionGrants(
  a: GrantWidths,
  b: GrantWidths,
): GrantWidths {
  return {
    across: a.across || b.across,
    regional: widerRegional(a.regional, b.regional),
    costCentre: widerCostCentre(a.costCentre, b.costCentre),
    finance: a.finance || b.finance,
    finops: a.finops || b.finops,
  }
}

const NO_OVERLAY: GrantWidths = {
  across: false,
  regional: false,
  costCentre: false,
  finance: false,
  finops: false,
}

function permissionOverlay(
  permissions: readonly ReportAccessPermission[],
): GrantWidths {
  let out = NO_OVERLAY
  if (permissions.includes('operational')) out = unionGrants(out, { ...NO_OVERLAY, ...OPERATIONAL_OVERLAY })
  if (permissions.includes('finance')) out = unionGrants(out, { ...NO_OVERLAY, finance: true })
  if (permissions.includes('finops')) out = unionGrants(out, { ...OPERATIONAL_OVERLAY, finance: true, finops: true })
  return out
}

export function effectiveReportGrants(caller: {
  role: Role
  ownsCostCentre: boolean
  permissions: readonly ReportAccessPermission[]
}): ReportScopeGrants {
  const base = baselineGrants(caller.role, caller.ownsCostCentre)
  const overlay = permissionOverlay(caller.permissions)
  return withDrillGrants(unionGrants(base, overlay))
}

export interface RegionScopeGrant {
  tab: boolean
  allRegions: boolean
  crossRegion: boolean
  ownRegion: boolean
  landing: 'all-regions' | 'own-region' | null
}

// why(rbac): a region admin reads every region but starts on their own, with or without a grant; this picks the first view and never what may be read.
export function startsOnOwnRegion(role: string | null | undefined): boolean {
  return role === 'admin'
}

export function regionScopeGrant(
  g: Pick<ReportScopeGrants, 'across' | 'regional'>,
  role?: string | null,
): RegionScopeGrant {
  const allRegions = g.across === true
  const crossRegion = g.regional === 'all-regions'
  const ownRegion = g.regional !== false
  const tab = allRegions || ownRegion
  return {
    tab,
    allRegions,
    crossRegion,
    ownRegion,
    landing: !tab ? null : allRegions && !startsOnOwnRegion(role) ? 'all-regions' : 'own-region',
  }
}

export type AiBudgetAudienceKind = 'all' | 'owner'

export interface AiBudgetScopeGrant {
  tab: boolean
  audience: AiBudgetAudienceKind | null
  canSetBudgets: boolean
}

// why(rbac): the tab follows the switch and the finance grant; a Business Unit owner gets it clamped to their unit and a region admin gets nothing new; only admins and owners may set budgets.
export function aiBudgetScopeGrant(
  g: Pick<ReportScopeGrants, 'finance'>,
  o: { switchOn: boolean; ownsUnit: boolean; platformAdmin: boolean },
): AiBudgetScopeGrant {
  if (!o.switchOn) return { tab: false, audience: null, canSetBudgets: false }
  const audience: AiBudgetAudienceKind | null = g.finance ? 'all' : o.ownsUnit ? 'owner' : null
  return { tab: audience !== null, audience, canSetBudgets: audience !== null && (o.platformAdmin || o.ownsUnit) }
}

export function grantsToScopes(g: ReportScopeGrants): string[] {
  const out: string[] = []
  const rg = regionScopeGrant(g)
  if (rg.allRegions && rg.crossRegion) out.push('Region (all regions + every region)')
  else if (rg.allRegions) out.push('Region (all regions)')
  else if (rg.crossRegion) out.push('Region (every region)')
  else if (rg.ownRegion) out.push('Region (own region)')
  if (g.costCentre === 'all') out.push('Business Units (all)')
  else if (g.costCentre === 'owned-or-subtree') out.push('Business Units (owned)')
  if (g.finance) out.push('Finance (whole company)')
  if (g.finops) out.push('FinOps (whole company)')
  if (g.teammate === 'people-scope') out.push('Teammate drill (people in your scope)')
  if (g.project === 'region-wide') out.push('Projects (region-wide)')
  else if (g.project === 'member-in-scope') out.push('Projects (members in your scope)')
  else if (g.project === 'membership') out.push('Projects (own memberships only)')
  return out
}

export const REPORT_VISIBILITY_PERSONAS = [
  { key: 'developer', label: 'Developer', role: 'developer', ownsCostCentre: false },
  { key: 'manager', label: 'Manager', role: 'manager', ownsCostCentre: false },
  { key: 'admin', label: 'Region admin (retired)', role: 'admin', ownsCostCentre: false },
  { key: 'cost-centre-owner', label: 'Business Unit owner', role: 'developer', ownsCostCentre: true },
  { key: 'platform-admin', label: 'Admin', role: 'platform-admin', ownsCostCentre: false },
] as const satisfies readonly { key: string; label: string; role: Role; ownsCostCentre: boolean }[]

export type ReportVisibilityPersonaKey = (typeof REPORT_VISIBILITY_PERSONAS)[number]['key']

export const WHO_SEES_WHAT_BASELINE: Record<ReportVisibilityPersonaKey, ReportScopeGrants> = {
  developer: { across: false, regional: 'own-region', costCentre: false, finance: false, finops: false, teammate: false, project: 'membership' },
  manager: { across: false, regional: 'own-region', costCentre: 'owned-or-subtree', finance: false, finops: false, teammate: 'people-scope', project: 'member-in-scope' },
  admin: { across: true, regional: 'all-regions', costCentre: 'all', finance: false, finops: false, teammate: 'people-scope', project: 'region-wide' },
  'cost-centre-owner': { across: false, regional: 'own-region', costCentre: 'owned-or-subtree', finance: false, finops: false, teammate: 'people-scope', project: 'member-in-scope' },
  'platform-admin': { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
}

export const WHO_SEES_WHAT_ELEVATED: Record<ReportVisibilityPersonaKey, ReportScopeGrants> = {
  developer: { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
  manager: { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
  admin: { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
  'cost-centre-owner': { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
  'platform-admin': { across: true, regional: 'all-regions', costCentre: 'all', finance: true, finops: true, teammate: 'people-scope', project: 'region-wide' },
}

export const WHO_SEES_WHAT_REGION_BASELINE: Record<ReportVisibilityPersonaKey, RegionScopeGrant> = {
  developer: { tab: true, allRegions: false, crossRegion: false, ownRegion: true, landing: 'own-region' },
  manager: { tab: true, allRegions: false, crossRegion: false, ownRegion: true, landing: 'own-region' },
  admin: { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'own-region' },
  'cost-centre-owner': { tab: true, allRegions: false, crossRegion: false, ownRegion: true, landing: 'own-region' },
  'platform-admin': { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
}

export const WHO_SEES_WHAT_REGION_ELEVATED: Record<ReportVisibilityPersonaKey, RegionScopeGrant> = {
  developer: { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
  manager: { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
  admin: { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'own-region' },
  'cost-centre-owner': { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
  'platform-admin': { tab: true, allRegions: true, crossRegion: true, ownRegion: true, landing: 'all-regions' },
}

export interface DrillViewer {
  grants: Pick<ReportScopeGrants, 'teammate'>
}

export interface NamedRowSubject {
  id: string | null
  inPeopleScope: boolean
  isSelf: boolean
}

export interface NamedRowProjectContext {
  viewerIsMember: boolean
}

export function namedContributionRow(
  viewer: DrillViewer,
  subject: NamedRowSubject,
  projectCtx: NamedRowProjectContext,
): boolean {
  if (subject.id == null) return false
  if (subject.isSelf) return true
  if (projectCtx.viewerIsMember) return true
  return viewer.grants.teammate === 'people-scope' && subject.inPeopleScope
}

export interface DrillSubject {
  id: string | null
  hasInScopeWindowRow: boolean
  isActive: boolean | undefined
  // why(security): a provisional shadow teammate carries an unauthenticated email claim, so its named drill page is refused, not redacted.
  isProvisional: boolean | undefined
}

export interface DrillScopeFrame {
  src: string | null
  held: boolean
}

export interface DrillWindow {
  from: string
  to: string
}

export type TeammateDrillRefusal =
  | 'no-teammate-grant'
  | 'no-scope-frame'
  | 'unidentified-subject'
  | 'provisional-subject'
  | 'no-in-scope-row'
  | 'inactive-subject'
  | 'no-window'

export type TeammateDrillDecision =
  | { admit: true }
  | { admit: false; reason: TeammateDrillRefusal }

// why(rbac): project membership never opens a drill; no src frame can express it, and the drill needs a scope to compute over.
export function teammateDrillAdmission(
  viewer: DrillViewer,
  subject: DrillSubject,
  scopePredicate: DrillScopeFrame,
  window: DrillWindow | null,
): TeammateDrillDecision {
  if (viewer.grants.teammate !== 'people-scope') return { admit: false, reason: 'no-teammate-grant' }
  if (!scopePredicate.src || !scopePredicate.held) return { admit: false, reason: 'no-scope-frame' }
  if (window == null) return { admit: false, reason: 'no-window' }
  if (subject.id == null) return { admit: false, reason: 'unidentified-subject' }
  // why(security): unknown reads as disqualifying: isProvisional admits only on false and isActive only on true.
  if (subject.isProvisional !== false) return { admit: false, reason: 'provisional-subject' }
  if (!subject.hasInScopeWindowRow) return { admit: false, reason: 'no-in-scope-row' }
  if (subject.isActive !== true) return { admit: false, reason: 'inactive-subject' }
  return { admit: true }
}
