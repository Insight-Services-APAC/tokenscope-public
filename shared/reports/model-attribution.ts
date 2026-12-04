import { isProviderUsageProvenance } from '../usage/provenance'

export const MODEL_GAP_REASONS = [
  'provider-day-grain',
  'awaiting-provider-detail',
  'provider-revision-drift',
  'unmodelled-provider-cost',
  'surface-remainder',
] as const
export type ModelGapReason = (typeof MODEL_GAP_REASONS)[number]

export const UNATTRIBUTED_MODEL_LABEL = 'Not split by model'

export const PROVIDER_USAGE_MODEL_LABEL = 'Model not captured for this surface'

export const MODEL_GAP_REASON_LABELS: Record<ModelGapReason, string> = {
  'provider-day-grain': 'Copilot day-grain money',
  'awaiting-provider-detail': 'Awaiting provider detail',
  'provider-revision-drift': 'Awaiting provider detail (revised day)',
  'unmodelled-provider-cost': UNATTRIBUTED_MODEL_LABEL,
  'surface-remainder': PROVIDER_USAGE_MODEL_LABEL,
}

export const UNATTRIBUTED_MODEL_KEY = '__null_model'

export const PROVIDER_USAGE_MODEL_KEY = '__provider_usage_model'

export const BILLED_NO_MODEL_KEY = '__billed_no_model'
export const BILLED_NO_MODEL_LABEL = 'No model on the provider record'

const isKnownReason = (r: string | null | undefined): r is ModelGapReason =>
  (MODEL_GAP_REASONS as readonly string[]).includes(r ?? '')

export function modelDriverLabel(
  model: string | null | undefined,
  usageProvenance: string | null | undefined,
  gapReason?: string | null,
): string {
  if (model) return model
  if (isKnownReason(gapReason)) return MODEL_GAP_REASON_LABELS[gapReason]
  return isProviderUsageProvenance(usageProvenance) ? PROVIDER_USAGE_MODEL_LABEL : UNATTRIBUTED_MODEL_LABEL
}

export function modelDriverKey(
  model: string | null | undefined,
  usageProvenance: string | null | undefined,
  gapReason?: string | null,
): string {
  if (model) return model
  const base = isProviderUsageProvenance(usageProvenance)
    ? PROVIDER_USAGE_MODEL_KEY
    : UNATTRIBUTED_MODEL_KEY
  return gapReason ? `${base}:${gapReason}` : base
}

export type ModelBucketKind = 'model' | 'remainder'

export function modelBucketKind(key: string): ModelBucketKind {
  return key.startsWith('__') ? 'remainder' : 'model'
}

function reasonOfKey(key: string): string | null {
  if (!key.startsWith('__')) return null
  const idx = key.indexOf(':')
  return idx === -1 ? null : key.slice(idx + 1)
}

export function modelBucketNote(key: string): string | null {
  if (modelBucketKind(key) === 'model') return null
  if (key === BILLED_NO_MODEL_KEY) {
    return 'The provider reported this money at a day grain that carries no model. Splitting it across models would be a ratio, not a measurement.'
  }
  switch (reasonOfKey(key)) {
    case 'provider-day-grain':
      return 'Copilot reports this money per day, with no per-model dollars. Splitting it across models would be a ratio, not a measurement.'
    case 'awaiting-provider-detail':
      return 'No per-model provider facts have landed for this day yet. The fact lane refreshes on its own cadence; this heals itself.'
    case 'provider-revision-drift':
      return 'The provider revised this day down before its per-model facts refreshed. The day is reported whole until they land; this heals itself.'
    case 'unmodelled-provider-cost':
    case 'surface-remainder':
    default:
      return 'Provider cost reported without a model. The named models beside this carry everything that was measured with one.'
  }
}
