import type { AnthropicApiKind } from '../reconciliation/adapters/registry'

export const ADMIN_KEY_PREFIX = 'sk-ant-admin01-'

export type KeyShape = 'admin' | 'analytics'

export function classifyKeyShape(key: string): KeyShape {
  return key.startsWith(ADMIN_KEY_PREFIX) ? 'admin' : 'analytics'
}

export type RedReason =
  | 'no-key'
  | 'key-format-mismatch'
  | '400-bad-request'
  | '401-unauthorized'
  | '403-forbidden-scope'
  | '404-wrong-endpoint'
  | 'parse-mismatch'
  | '429-rate-limited'
  | 'endpoint-unset'
  | 'connect-failed'

export type HealthColor = 'green' | 'amber' | 'red'

export interface KeyFormatResult {
  ok: boolean
  looksLike: KeyShape
}

export function validateKeyFormat(apiKind: AnthropicApiKind, key: string): KeyFormatResult {
  const looksLike = classifyKeyShape(key)
  if (apiKind === 'claude-code-admin') {
    return { ok: looksLike === 'admin', looksLike }
  }
  return { ok: looksLike !== 'admin', looksLike }
}

export function classifyProbe(probe: {
  ok: boolean
  status: number
  parsed: boolean
}): RedReason | null {
  if (probe.ok) return null
  switch (probe.status) {
    case 400:
      return '400-bad-request'
    case 401:
      return '401-unauthorized'
    case 403:
      return '403-forbidden-scope'
    case 404:
      return '404-wrong-endpoint'
    case 429:
      return '429-rate-limited'
    case 200:
      return 'parse-mismatch'
    case 0:
      return 'connect-failed'
    default:
      return 'connect-failed'
  }
}

const DATA_FLOOR = '2026-01-01'

export function probeDay(now: Date): string {
  const d = new Date(now.getTime())
  d.setUTCDate(d.getUTCDate() - 1)
  const day = d.toISOString().slice(0, 10)
  return day < DATA_FLOOR ? DATA_FLOOR : day
}

export function probeStartRfc3339(day: string): string {
  return `${day}T00:00:00Z`
}
