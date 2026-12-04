export const PLUGIN_VERSION_HEADER = 'x-tokenscope-plugin-version'
export const CLIENT_VERSION_HEADER = 'x-tokenscope-client-version'
export const CLIENT_PLATFORM_HEADER = 'x-tokenscope-client-platform'
export const CLIENT_SURFACE_HEADER = 'x-tokenscope-client-surface'
export const SETUP_MODE_HEADER = 'x-tokenscope-setup-mode'

export const MAX_CLIENT_VERSION_LENGTH = 40

// why(security): the charset excludes whitespace, quotes, angle brackets and control characters so a claimed version cannot render as something else
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

export function sanitizeClientVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v) return null
  if (v.length > MAX_CLIENT_VERSION_LENGTH) return null
  if (!SAFE_VERSION_RE.test(v)) return null
  return v
}

export interface ClientVersionClaim {
  pluginVersion: string | null
  cliVersion: string | null
  platform: string | null
  surface: string | null
  reported: boolean
}

export function readClientVersionHeaders(
  headers: Record<string, string | string[] | undefined> | undefined | null,
): ClientVersionClaim {
  const pick = (name: string): string | null => {
    const raw = headers?.[name]
    return sanitizeClientVersion(Array.isArray(raw) ? raw[0] : raw)
  }
  const pluginVersion = pick(PLUGIN_VERSION_HEADER)
  const cliVersion = pick(CLIENT_VERSION_HEADER)
  const platform = pick(CLIENT_PLATFORM_HEADER)
  const surface = pick(CLIENT_SURFACE_HEADER)
  return {
    pluginVersion,
    cliVersion,
    platform,
    surface,
    reported: pluginVersion !== null || cliVersion !== null || platform !== null || surface !== null,
  }
}

export type SetupMode = 'full' | 'emit-only'

export function readSetupModeHeader(
  headers: Record<string, string | string[] | undefined> | undefined | null,
): SetupMode | null {
  const raw = headers?.[SETUP_MODE_HEADER]
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim()
  return v === 'full' || v === 'emit-only' ? v : null
}
