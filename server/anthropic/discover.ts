import { AnthropicAnalyticsClient } from './client'
import { AnthropicEnterpriseClient } from './enterprise-client'
import { resolveOrgApiKey } from '../workers/analytics-poller'
import {
  classifyKeyShape,
  classifyProbe,
  probeDay,
  probeStartRfc3339,
  type KeyShape,
  type RedReason,
} from './health'
import type { AnthropicApiKind } from '../reconciliation/adapters/registry'

export interface DiscoverOk {
  ok: true
  organizationId: string
  apiKindDetected: AnthropicApiKind
  keyFormatLooksLike: KeyShape
}

export interface DiscoverFail {
  ok: false
  reason: RedReason
  keyFormatLooksLike?: KeyShape
  apiKindDetected?: AnthropicApiKind
}

export type DiscoverResult = DiscoverOk | DiscoverFail

export interface DiscoverClients {
  enterprise: (
    endpoint: string,
    apiKey: string,
  ) => Pick<AnthropicEnterpriseClient, 'getUserUsageReport'>
  admin: (endpoint: string, apiKey: string) => Pick<AnthropicAnalyticsClient, 'getClaudeCodeUsage'>
}

const realClients: DiscoverClients = {
  enterprise: (endpoint, apiKey) => new AnthropicEnterpriseClient(endpoint, apiKey),
  admin: (endpoint, apiKey) => new AnthropicAnalyticsClient(endpoint, apiKey),
}

export interface DiscoverOpts {
  endpoint?: string
  now?: Date
  resolveKey?: (name: string | null | undefined) => string | null
  clients?: DiscoverClients
}

function reasonFromThrow(err: unknown): RedReason {
  const msg = err instanceof Error ? err.message : ''
  const m = /HTTP (\d{3})/.exec(msg)
  if (m) {
    const status = Number(m[1])
    return classifyProbe({ ok: false, status, parsed: false }) ?? 'connect-failed'
  }
  return 'connect-failed'
}

export async function discoverAnthropicOrg(
  credentialSecretName: string,
  opts: DiscoverOpts = {},
): Promise<DiscoverResult> {
  const resolveKey = opts.resolveKey ?? resolveOrgApiKey
  const clients = opts.clients ?? realClients
  const now = opts.now ?? new Date()

  const key = resolveKey(credentialSecretName)
  if (!key) return { ok: false, reason: 'no-key' }

  const keyFormatLooksLike = classifyKeyShape(key)
  const apiKindDetected: AnthropicApiKind =
    keyFormatLooksLike === 'admin' ? 'claude-code-admin' : 'enterprise-analytics'

  if (!opts.endpoint) {
    return { ok: false, reason: 'endpoint-unset', keyFormatLooksLike, apiKindDetected }
  }

  const day = probeDay(now)
  try {
    let organizationId: string | null | undefined
    if (apiKindDetected === 'claude-code-admin') {
      const report = await clients.admin(opts.endpoint, key).getClaudeCodeUsage({ startingAt: day })
      for (const rec of report.data) {
        if (rec.organization_id) {
          organizationId = rec.organization_id
          break
        }
      }
    } else {
      const report = await clients
        .enterprise(opts.endpoint, key)
        .getUserUsageReport({ startingAt: probeStartRfc3339(day) })
      organizationId = report.organization_id
    }

    if (!organizationId) {
      return { ok: false, reason: 'parse-mismatch', keyFormatLooksLike, apiKindDetected }
    }
    return { ok: true, organizationId, apiKindDetected, keyFormatLooksLike }
  } catch (err: unknown) {
    return { ok: false, reason: reasonFromThrow(err), keyFormatLooksLike, apiKindDetected }
  }
}
