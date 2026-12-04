// why(provider): division and costCenter come from Entra employeeOrgData, whose population is unverified; never auto-place on them
export type RegionAttributeKey =
  | 'companyName'
  | 'country'
  | 'officeLocation'
  | 'state'
  | 'department'

export type MatchMode = 'exact' | 'prefix'
export const MATCH_MODES: readonly MatchMode[] = ['exact', 'prefix'] as const
export function isMatchMode(v: string): v is MatchMode {
  return (MATCH_MODES as readonly string[]).includes(v)
}

export interface RegionAttribute {
  key: RegionAttributeKey
  label: string
  graph: string
  hint: string
  example: string
  suggestsPrefix: boolean
}

export const REGION_ATTRIBUTES: readonly RegionAttribute[] = [
  {
    key: 'companyName',
    label: 'Company name',
    graph: 'companyName',
    hint: 'The legal entity — often one per country. The cleanest region signal on most tenants.',
    example: 'Insight Australia',
    suggestsPrefix: false,
  },
  {
    key: 'country',
    label: 'Country or region',
    graph: 'country',
    hint: 'The profile country. Clean, but groups every country into one region and can vary in casing.',
    example: 'Australia',
    suggestsPrefix: false,
  },
  {
    key: 'officeLocation',
    label: 'Office location',
    graph: 'officeLocation',
    hint: 'Site/office code, often prefixed by country or state (AU-…, GA-…). Use PREFIX matching to map a whole country at once.',
    example: 'AU-Brisbane',
    suggestsPrefix: true,
  },
  {
    key: 'state',
    label: 'State or province',
    graph: 'state',
    hint: 'State/province. Sparse on many tenants; useful for within-country sub-regions.',
    example: 'Queensland',
    suggestsPrefix: false,
  },
  {
    key: 'department',
    label: 'Department',
    graph: 'department',
    hint: 'Org function (Sales, Services…). Only region-correlated on AEUF-shaped tenants where department encodes geography.',
    example: 'APAC Digital',
    suggestsPrefix: false,
  },
]

export const REGION_ATTRIBUTE_KEYS: readonly RegionAttributeKey[] = REGION_ATTRIBUTES.map((a) => a.key)

export function isRegionAttributeKey(v: string): v is RegionAttributeKey {
  return (REGION_ATTRIBUTE_KEYS as readonly string[]).includes(v)
}

export function regionAttribute(key: string): RegionAttribute | undefined {
  return REGION_ATTRIBUTES.find((a) => a.key === key)
}

export function regionAttributeLabel(key: string): string {
  return regionAttribute(key)?.label ?? key
}

export function attributePrecedence(key: string): number {
  const i = REGION_ATTRIBUTE_KEYS.indexOf(key as RegionAttributeKey)
  return i === -1 ? REGION_ATTRIBUTES.length : i
}

export function normalizeMatchValue(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase()
}
