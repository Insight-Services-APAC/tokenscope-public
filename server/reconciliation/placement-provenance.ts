import { sql, type SQL } from 'drizzle-orm'
import { HOLDING_UNIT_TYPE } from '../../shared/placement/holding-nodes'
import { rehomeSafePredicate } from './rehome-safety'

export const PLACED_VIA_MANAGER_CHAIN = 'manager-chain'

export const PLACED_VIA_ATTRIBUTE_RULE = 'attribute-rule'

export const PLACED_VIA_PLACEMENT_CHECK = 'placement-check'

export const PLACED_VIA_JIT_DIRECTORY = 'jit-directory'
export const PLACED_VIA_JIT_DEFAULT = 'jit-default'

export const DERIVED_PLACEMENT_VIAS = [PLACED_VIA_MANAGER_CHAIN, PLACED_VIA_ATTRIBUTE_RULE] as const

export type DerivedPlacementVia = (typeof DERIVED_PLACEMENT_VIAS)[number]

export function reenrichmentCandidatePredicate(t: SQL, ou: SQL): SQL {
  return sql`((${ou}.unit_type = ${HOLDING_UNIT_TYPE} OR ${t}.metadata->>'placedVia' IN ${[...DERIVED_PLACEMENT_VIAS]})
    AND ${rehomeSafePredicate(t)})`
}

export const PLACEMENT_PROVENANCE_KEYS = [
  'placedVia',
  'placedOwnerOid',
  'placedAttribute',
  'placedStep',
  'placedAt',
] as const

export function provenanceOf(metadata: unknown): Record<string, string> | null {
  if (!metadata || typeof metadata !== 'object') return null
  const out: Record<string, string> = {}
  for (const k of PLACEMENT_PROVENANCE_KEYS) {
    const v = (metadata as Record<string, unknown>)[k]
    if (v !== undefined && v !== null) out[k] = String(v)
  }
  return Object.keys(out).length > 0 ? out : null
}

export const PLACEMENT_AUDIT_EVENT = 'teammate-org-unit-changed'

export const PLACEMENT_PROVENANCE_AUDIT_EVENT = 'teammate-placement-provenance-changed'

export type PlacementProvenance =
  | { via: typeof PLACED_VIA_MANAGER_CHAIN; ownerOid: string }
  | { via: typeof PLACED_VIA_ATTRIBUTE_RULE; attribute: string }

export function stripProvenanceKeys(): SQL {
  return sql.join(
    PLACEMENT_PROVENANCE_KEYS.map((k) => sql`- ${k}::text`),
    sql` `,
  )
}
