import type {
  ChainLink,
  PlacementApplyItem,
  PlacementApplyRow,
  PlacementApplyRefusal,
  PlacementCheckRow,
  PlacementVerdict,
  WalkEnd,
} from '#shared/placement/placement-check'
import { isPlacementApplicable, placementHomeText } from '#shared/placement/placement-check-filter'
import { regionAttributeLabel } from '#shared/placement/region-attributes'
import { BU_LABEL, BU_LABEL_PLURAL } from '#shared/reports/vocabulary'

type BadgeKind = 'neutral' | 'harmony' | 'vision' | 'zeal' | 'hunger' | 'rag-green' | 'rag-amber' | 'rag-red' | 'outline'

export const PLACEMENT_VERDICT_TEXT: Record<PlacementVerdict, { label: string; hint: string; badge: BadgeKind }> = {
  ok: { label: 'Matches', hint: 'Region and unit match what the directory derives.', badge: 'rag-green' },
  'unit-unverified': {
    label: 'Region confirmed',
    hint: `The directory confirms the region but names no ${BU_LABEL}, so the current one is not checked.`,
    badge: 'neutral',
  },
  'move-region': { label: 'Move region', hint: 'The directory derives a different region.', badge: 'rag-red' },
  'move-unit': { label: `Move ${BU_LABEL}`, hint: `Same region, different ${BU_LABEL}.`, badge: 'rag-amber' },
  place: { label: 'Place', hint: `Unplaced, and the directory derives a ${BU_LABEL} in the same region.`, badge: 'rag-amber' },
  'needs-owner': {
    label: 'Needs an owner',
    hint: `Unplaced, and no manager above them owns a ${BU_LABEL}.`,
    badge: 'vision',
  },
  'ambiguous-owner': {
    label: 'Ambiguous owner',
    hint: `A manager above them owns more than one ${BU_LABEL}, so none is chosen.`,
    badge: 'vision',
  },
  'walk-incomplete': { label: 'Chain incomplete', hint: 'The manager chain was cut short.', badge: 'neutral' },
  'no-signal': { label: 'No signal', hint: 'No rule, Region leader or owner applies.', badge: 'neutral' },
  'lookup-failed': { label: 'Lookup failed', hint: 'The directory lookup failed or found nobody.', badge: 'hunger' },
  manual: {
    label: 'Placed by an admin',
    hint: 'An admin placed them, and the directory now derives something else.',
    badge: 'zeal',
  },
}

export const PLACEMENT_WALK_END_TEXT: Record<WalkEnd, string> = {
  'top-of-chart': 'The chain reached the top of the reporting line.',
  'hop-cap': 'The chain stopped at the limit of managers checked, before the top.',
  cycle: 'The reporting line loops back on itself, so the chain stopped there.',
  'graph-error': 'The directory lookup failed partway. "Retry failed" checks this person again.',
  'not-in-directory': 'This person was not found in the directory.',
}

export const PLACEMENT_REFUSAL_TEXT: Record<PlacementApplyRefusal, string> = {
  'changed-since-check': 'Their placement changed after this page loaded. Reload and review.',
  'manual-not-confirmed': 'An admin placed them since this page loaded. Reload and confirm the move.',
  'derivation-changed': 'The directory no longer proposes this move. Reload and review.',
  'target-invalid': `The target unit is retired or no longer a ${BU_LABEL}.`,
  'not-found': 'This teammate no longer exists or is inactive.',
  error: 'The move failed. Nothing was changed for this person.',
}

const PROVENANCE_VIA_TEXT: Record<string, string> = {
  'manager-chain': 'Manager chain',
  'attribute-rule': 'Directory rule',
  'placement-check': 'Placement check',
  'jit-directory': 'Sign-in, from the directory',
  'jit-default': 'Sign-in, default region',
}

export function placementProvenanceText(row: Pick<PlacementCheckRow, 'manual' | 'provenance'>): string {
  if (row.manual) return 'Placed by an admin'
  const via = row.provenance?.placedVia
  if (!via) return 'Unknown'
  return PROVENANCE_VIA_TEXT[via] ?? via
}

export {
  DEFAULT_PLACEMENT_FILTERS,
  MANAGER_GROUP_NAMES,
  NO_UNIT,
  comparePlacementRows,
  filterPlacementRows,
  groupNeedsOwnerByManager,
  isPlacementApplicable,
  placementFiltersFromQuery,
  placementFiltersToQuery,
  placementHomeText,
  placementRegionOptions,
  placementRowMatchesSearch,
  placementUnitOptions,
  unknownHomeFilters,
  type HomeFilterKey,
  type ManagerGroup,
  type PlacementFilters,
  type PlacementOption,
  type VerdictFilter,
} from '#shared/placement/placement-check-filter'

export function bulkSelectablePlacementIds(rows: readonly PlacementCheckRow[]): string[] {
  return rows.filter((r) => isPlacementApplicable(r) && r.verdict !== 'manual').map((r) => r.teammateId)
}

export function movesRegion(row: Pick<PlacementApplyRow, 'current' | 'derived'>): boolean {
  return row.derived.regionId !== row.current.regionId
}

export function buildPlacementApplyItems(rows: readonly PlacementApplyRow[], confirmManual: boolean): PlacementApplyItem[] {
  return rows.filter(isPlacementApplicable).map((r) => ({
    teammateId: r.teammateId,
    seen: r.seen,
    target: { regionId: r.derived.regionId!, orgUnitId: r.derived.orgUnitId },
    ...(r.verdict === 'manual' && confirmManual ? { confirmManual: true } : {}),
  }))
}

export function placementDecisiveText(row: PlacementCheckRow): string {
  const { why, derived } = row
  const target = placementHomeText(derived)
  switch (derived.step) {
    case 'unit-rule':
    case 'region-rule':
      return why.rule
        ? `Directory rule: ${regionAttributeLabel(why.rule.attribute)} is “${why.rule.value}” → ${target}.`
        : `A directory rule → ${target}.`
    case 'chain-unit':
      return `${why.owner?.name ?? 'A manager'} owns ${derived.orgUnitName ?? `a ${BU_LABEL}`}, so → ${target}.`
    case 'chain-region':
      return `${why.leader?.name ?? 'A manager'} is a Region leader for ${derived.regionName ?? 'a region'}, so → ${target}.`
    default:
      return 'Nothing in the directory decides a placement for this person.'
  }
}

export function placementAmbiguousWarning(row: Pick<PlacementCheckRow, 'derived' | 'why'>): string | null {
  const decided = row.derived.step === 'chain-unit' || row.derived.step === 'unit-rule'
  if (!decided || row.why.ambiguousOwners.length === 0) return null
  return `A nearer manager owns several ${BU_LABEL_PLURAL}; check this is the right ${BU_LABEL}.`
}

export interface ChainLinkView extends ChainLink {
  depth: number
  marks: string[]
}

export function placementChainView(row: PlacementCheckRow): ChainLinkView[] {
  const ambiguous = new Map(row.why.ambiguousOwners.map((a) => [a.oid, a.unitNames]))
  return row.why.chain.map((link, depth) => {
    const marks: string[] = []
    if (depth === 0) marks.push('this person')
    if (row.why.owner?.oid === link.oid) marks.push(`owns ${row.derived.orgUnitName ?? `the ${BU_LABEL}`}`)
    if (row.why.leader?.oid === link.oid) marks.push('Region leader')
    const units = ambiguous.get(link.oid)
    if (units) marks.push(`owns ${units.length} units (${units.join(', ')}), so none is chosen`)
    return { ...link, depth, marks }
  })
}
