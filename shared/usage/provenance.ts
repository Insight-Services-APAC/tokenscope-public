
export const USAGE_PROVENANCE_VALUES = ['otel-emitted', 'api-reconciled', 'provider-usage'] as const

export type UsageProvenance = (typeof USAGE_PROVENANCE_VALUES)[number]

export function isProviderUsageProvenance(
  usageProvenance: string | null | undefined,
): usageProvenance is 'provider-usage' {
  return usageProvenance === 'provider-usage'
}
