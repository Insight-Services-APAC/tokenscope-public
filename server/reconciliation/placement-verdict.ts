import type { PlacementVerdict, WalkEnd } from '../../shared/placement/placement-check'
import type { RegionAttributeKey, MatchMode } from '../../shared/placement/region-attributes'
import {
  decidePlacement,
  mapAttributesToRegion,
  type PlacementConfig,
  type PlacementDecision,
  type PlacementEvidence,
  type RegionRuleSet,
  type RuleTarget,
} from './region-derivation'

export interface CurrentHome {
  regionId: string
  orgUnitId: string
  onHolding: boolean
}

export function isUsableEvidence(walkEnd: WalkEnd): boolean {
  return walkEnd !== 'graph-error' && walkEnd !== 'not-in-directory'
}

function stepIsChainFinal(step: PlacementDecision['step']): boolean {
  return step === 'unit-rule' || step === 'chain-unit'
}

const MOVE_VERDICTS: ReadonlySet<PlacementVerdict> = new Set(['move-region', 'move-unit', 'place'])

export function classifyPlacement(input: {
  walkEnd: WalkEnd
  decision: PlacementDecision
  current: CurrentHome
  manual: boolean
}): PlacementVerdict {
  const verdict = classifyDerivation(input)
  return input.manual && MOVE_VERDICTS.has(verdict) ? 'manual' : verdict
}

function classifyDerivation({
  walkEnd,
  decision: d,
  current,
}: {
  walkEnd: WalkEnd
  decision: PlacementDecision
  current: CurrentHome
}): PlacementVerdict {
  if (!isUsableEvidence(walkEnd)) return 'lookup-failed'
  const walkComplete = walkEnd === 'top-of-chart'
  if (!walkComplete && !stepIsChainFinal(d.step)) return 'walk-incomplete'
  if (d.ambiguousOwners.length > 0 && !stepIsChainFinal(d.step)) return 'ambiguous-owner'
  if (!d.regionId) return 'no-signal'
  if (d.regionId !== current.regionId) return 'move-region'
  if (d.orgUnitId) {
    if (d.orgUnitId === current.orgUnitId) return 'ok'
    return current.onHolding ? 'place' : 'move-unit'
  }
  return current.onHolding ? 'needs-owner' : 'unit-unverified'
}

export function overruledRegionRule(
  evidence: PlacementEvidence,
  config: PlacementConfig,
  decision: PlacementDecision,
): { attribute: string; value: string } | null {
  if (decision.step !== 'chain-unit' && decision.step !== 'chain-region') return null
  const match = mapAttributesToRegion(evidence.attributes, config.rules)
  return match && !match.orgUnitId ? { attribute: match.attribute, value: match.value } : null
}

export function withProposedRule(
  rules: RegionRuleSet,
  rule: { attribute: RegionAttributeKey; matchMode: MatchMode; value: string; target: RuleTarget },
): RegionRuleSet {
  const exact: RegionRuleSet['exact'] = new Map([...rules.exact].map(([attr, m]) => [attr, new Map(m)]))
  exact.get(rule.attribute)?.delete(rule.value)
  const prefix = rules.prefix.filter((p) => !(p.attribute === rule.attribute && p.value === rule.value))
  if (rule.matchMode === 'prefix') {
    prefix.push({ attribute: rule.attribute, value: rule.value, target: rule.target })
    prefix.sort((a, b) => b.value.length - a.value.length)
  } else {
    let m = exact.get(rule.attribute)
    if (!m) {
      m = new Map()
      exact.set(rule.attribute, m)
    }
    m.set(rule.value, rule.target)
  }
  return { exact, prefix }
}

export interface PreviewChange<T> {
  row: T
  from: PlacementDecision
  to: PlacementDecision
}

export function previewPlacementChanges<T extends { evidence: PlacementEvidence }>(
  rows: readonly T[],
  live: PlacementConfig,
  proposed: PlacementConfig,
): Array<PreviewChange<T>> {
  const out: Array<PreviewChange<T>> = []
  for (const row of rows) {
    if (!isUsableEvidence(row.evidence.walkEnd)) continue
    const from = decidePlacement(row.evidence, live)
    const to = decidePlacement(row.evidence, proposed)
    if ((from.regionId ?? null) !== (to.regionId ?? null) || (from.orgUnitId ?? null) !== (to.orgUnitId ?? null)) {
      out.push({ row, from, to })
    }
  }
  return out
}
