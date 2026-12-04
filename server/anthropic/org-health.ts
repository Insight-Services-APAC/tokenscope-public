import { AnthropicAnalyticsClient } from './client'
import { AnthropicEnterpriseClient } from './enterprise-client'
import { resolveOrgApiKey } from '../workers/analytics-poller'
import type { AnthropicApiKind } from '../reconciliation/adapters/registry'
import {
  validateKeyFormat,
  classifyKeyShape,
  classifyProbe,
  probeDay,
  probeStartRfc3339,
  type HealthColor,
  type RedReason,
  type KeyShape,
} from './health'

export interface AnthropicOrgRow {
  externalOrgId: string
  displayName: string
  apiKind: AnthropicApiKind
  credentialSecretName: string | null
  reconciliationMode: string
}

export interface OrgHealth {
  externalOrgId: string
  displayName: string
  apiKind: AnthropicApiKind
  apiKindLabel: string
  credentialSecretName: string | null
  reconciliationMode: string
  keyPresent: boolean
  keyFormatOk: boolean | null
  keyLooksLike: KeyShape | null
  connects: 'green' | 'red' | null
  reason: RedReason | null
  color: HealthColor
}

export function apiKindLabel(apiKind: AnthropicApiKind): string {
  return apiKind === 'enterprise-analytics' ? 'Enterprise Analytics' : 'Claude Code (Admin)'
}

export interface HealthClients {
  enterprise: (endpoint: string, apiKey: string) => Pick<AnthropicEnterpriseClient, 'probe'>
  admin: (endpoint: string, apiKey: string) => Pick<AnthropicAnalyticsClient, 'probe'>
}

const realClients: HealthClients = {
  enterprise: (endpoint, apiKey) => new AnthropicEnterpriseClient(endpoint, apiKey),
  admin: (endpoint, apiKey) => new AnthropicAnalyticsClient(endpoint, apiKey),
}

export interface ComputeHealthOpts {
  endpoint?: string
  now?: Date
  resolveKey?: (name: string | null | undefined) => string | null
  clients?: HealthClients
}

export async function computeOrgHealth(
  org: AnthropicOrgRow,
  opts: ComputeHealthOpts = {},
): Promise<OrgHealth> {
  const resolveKey = opts.resolveKey ?? resolveOrgApiKey
  const clients = opts.clients ?? realClients
  const now = opts.now ?? new Date()

  const base = {
    externalOrgId: org.externalOrgId,
    displayName: org.displayName,
    apiKind: org.apiKind,
    apiKindLabel: apiKindLabel(org.apiKind),
    credentialSecretName: org.credentialSecretName,
    reconciliationMode: org.reconciliationMode,
  }

  const key = resolveKey(org.credentialSecretName)
  if (!key) {
    const reconciled = org.reconciliationMode === 'reconciled'
    return {
      ...base,
      keyPresent: false,
      keyFormatOk: null,
      keyLooksLike: null,
      connects: null,
      reason: 'no-key',
      color: reconciled ? 'red' : 'amber',
    }
  }

  const fmt = validateKeyFormat(org.apiKind, key)
  const looksLike = classifyKeyShape(key)
  if (!fmt.ok) {
    return {
      ...base,
      keyPresent: true,
      keyFormatOk: false,
      keyLooksLike: looksLike,
      connects: null,
      reason: 'key-format-mismatch',
      color: 'red',
    }
  }

  if (!opts.endpoint) {
    return {
      ...base,
      keyPresent: true,
      keyFormatOk: true,
      keyLooksLike: looksLike,
      connects: null,
      reason: 'endpoint-unset',
      color: 'amber',
    }
  }

  const day = probeDay(now)
  const probe =
    org.apiKind === 'enterprise-analytics'
      ? await clients.enterprise(opts.endpoint, key).probe(probeStartRfc3339(day))
      : await clients.admin(opts.endpoint, key).probe(day)

  const reason = classifyProbe(probe)
  if (reason === null) {
    return {
      ...base,
      keyPresent: true,
      keyFormatOk: true,
      keyLooksLike: looksLike,
      connects: 'green',
      reason: null,
      color: 'green',
    }
  }
  return {
    ...base,
    keyPresent: true,
    keyFormatOk: true,
    keyLooksLike: looksLike,
    connects: 'red',
    reason,
    color: 'red',
  }
}
