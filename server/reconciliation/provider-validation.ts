import { z } from 'zod'
import type { AnthropicApiKind } from './adapters/registry'
import { OPENAI_BILLING_PLANS } from '../../shared/admin/openai-billing-plan'

export const PROVIDERS = ['anthropic', 'github'] as const
export const RECONCILIATION_MODES = ['reconciled', 'indicative'] as const
export const BILLING = ['billed', 'tracked'] as const
export const OVERAGE_ALLOCATION_POLICIES = [
  'consumption-share',
  'excess-share',
  'excess-equal',
  'seat-share',
] as const
export const ANTHROPIC_API_KINDS: readonly AnthropicApiKind[] = [
  'enterprise-analytics',
  'claude-code-admin',
] as const

export const CREDENTIAL_SECRET_NAME_RE = /^[a-z0-9-]{3,64}$/

export const LOWERCASE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

export const credentialSecretNameSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z
    .string()
    .regex(
      CREDENTIAL_SECRET_NAME_RE,
      'credential_secret_name must be lowercase letters, digits and hyphens (3-64 chars)',
    ),
)

export const apiKindSchema = z.enum(ANTHROPIC_API_KINDS as [AnthropicApiKind, ...AnthropicApiKind[]])
export const providerSchema = z.enum(PROVIDERS)
export const enterpriseProviderSchema = z.enum([...PROVIDERS, 'openai'])
export const openaiBillingPlanSchema = z.enum(OPENAI_BILLING_PLANS)
export const reconciliationModeSchema = z.enum(RECONCILIATION_MODES)
export const billingSchema = z.enum(BILLING)
export const overageAllocationPolicySchema = z.enum(OVERAGE_ALLOCATION_POLICIES)

export const GITHUB_APP_ID_RE = /^\d+$/
export const githubAppIdSchema = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim() : v),
  z
    .string()
    .regex(GITHUB_APP_ID_RE, 'github_app_id must be a positive integer (the GitHub App id, e.g. 1234567)'),
)

export type Provider = (typeof PROVIDERS)[number]
export type EnterpriseProvider = z.infer<typeof enterpriseProviderSchema>
export type ReconciliationMode = (typeof RECONCILIATION_MODES)[number]
export type Billing = (typeof BILLING)[number]
export type OverageAllocationPolicy = (typeof OVERAGE_ALLOCATION_POLICIES)[number]

export function validateApiKindForProvider(
  provider: Provider,
  apiKind: AnthropicApiKind | null | undefined,
): string | null {
  if (provider === 'anthropic') {
    if (apiKind == null) {
      return "anthropic provider_org requires api_kind (one of: enterprise-analytics, claude-code-admin)"
    }
    if (!ANTHROPIC_API_KINDS.includes(apiKind)) {
      return `api_kind '${apiKind}' is not valid for anthropic`
    }
    return null
  }
  if (apiKind != null) {
    return `api_kind must be null for ${provider} (it has a single billing API)`
  }
  return null
}

export function validateReconciledCredential(
  provider: Provider,
  mode: ReconciliationMode,
  credentialSecretName: string | null | undefined,
): string | null {
  if (provider === 'anthropic' && mode === 'reconciled' && !credentialSecretName) {
    return 'a reconciled anthropic org requires a credentialSecretName'
  }
  return null
}

export function canonicaliseExternalId(
  provider: EnterpriseProvider,
  externalId: string,
): { value: string } | { error: string } {
  const lowered = externalId.trim().toLowerCase()
  if (lowered.length === 0) return { error: 'external_id must not be empty' }
  if (provider === 'github' && !LOWERCASE_SLUG_RE.test(lowered)) {
    return { error: 'github external_id must look like a slug — letters, numbers and hyphens (e.g. insight-services)' }
  }
  if (provider === 'openai' && !z.uuid().safeParse(lowered).success) {
    return { error: 'OpenAI workspace ID must be a UUID' }
  }
  return { value: lowered }
}

export function validateEnterpriseSettings(
  provider: EnterpriseProvider,
  input: {
    openaiBillingPlan?: z.infer<typeof openaiBillingPlanSchema>
    billing?: Billing
    githubAppId?: string | null
    flatSeatPriceUsd?: number | null
    includedAllowanceUsd?: number | null
    overageAllocationPolicy?: OverageAllocationPolicy
  },
  // why(invariant): the stored settings of an edit; without them this is a create, and an OpenAI workspace starts as tracked.
  current?: { billing: Billing; openaiBillingPlan: z.infer<typeof openaiBillingPlanSchema> | null },
): string | null {
  if (provider !== 'openai') {
    return input.openaiBillingPlan === undefined
      ? null
      : 'openaiBillingPlan is only valid for an OpenAI workspace'
  }
  if (!current && input.billing === 'billed') return 'A new OpenAI workspace is tracked; turn charging on after it is added'
  const billing = input.billing ?? current?.billing
  if (billing === 'billed' && (input.openaiBillingPlan ?? current?.openaiBillingPlan) !== 'enterprise-usd') {
    return 'Only a workspace on the Enterprise dollar plan can be charged. Turn charging off in the same save that changes its plan'
  }
  if (
    input.githubAppId != null ||
    input.flatSeatPriceUsd != null ||
    input.includedAllowanceUsd != null ||
    (input.overageAllocationPolicy !== undefined &&
      input.overageAllocationPolicy !== 'consumption-share')
  ) {
    return 'GitHub billing and credential fields are only valid for a GitHub enterprise'
  }
  return null
}
