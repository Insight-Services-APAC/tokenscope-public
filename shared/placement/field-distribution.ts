// why(security): only attribute values and counts leave this module, and a value seen fewer than minCell times is suppressed so a rare one cannot identify a person.
import { REGION_ATTRIBUTES, normalizeMatchValue, type RegionAttributeKey } from './region-attributes'

export const MIN_CELL = 5

export interface AttributeDistribution {
  attribute: RegionAttributeKey
  label: string
  populated: number
  coveragePct: number
  distinct: number
  top: Array<{ value: string; count: number }>
  other: { values: number; users: number }
}

export interface FieldDistribution {
  total: number
  attributes: AttributeDistribution[]
}

export type DistributionUser = Partial<Record<RegionAttributeKey, string | null>>

export function computeFieldDistribution(
  users: DistributionUser[],
  opts?: { topN?: number; minCell?: number },
): FieldDistribution {
  const topN = opts?.topN ?? 12
  const minCell = opts?.minCell ?? MIN_CELL
  const total = users.length

  const attributes = REGION_ATTRIBUTES.map<AttributeDistribution>((a) => {
    const counts = new Map<string, { raw: string; count: number }>()
    let populated = 0
    for (const u of users) {
      const raw = (u[a.key] ?? '').trim()
      if (!raw) continue
      populated++
      const norm = normalizeMatchValue(raw)
      const e = counts.get(norm)
      if (e) e.count++
      else counts.set(norm, { raw, count: 1 })
    }
    const sorted = [...counts.values()].sort((x, y) => y.count - x.count)
    const top: Array<{ value: string; count: number }> = []
    let otherValues = 0
    let otherUsers = 0
    for (const c of sorted) {
      if (c.count >= minCell && top.length < topN) top.push({ value: c.raw, count: c.count })
      else {
        otherValues++
        otherUsers += c.count
      }
    }
    return {
      attribute: a.key,
      label: a.label,
      populated,
      coveragePct: total ? Math.round((populated / total) * 100) : 0,
      distinct: counts.size,
      top,
      other: { values: otherValues, users: otherUsers },
    }
  })

  return { total, attributes }
}
