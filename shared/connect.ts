import { z } from 'zod'

export const CONNECT_CLIENTS = ['claude-code', 'copilot-cli', 'codex'] as const
export type ConnectClient = (typeof CONNECT_CLIENTS)[number]

// why(invariant): the first release that holds a client's plugin; a fixed branch or tag older than it cannot install that client.
export const CLIENT_FIRST_RELEASE: Partial<Record<ConnectClient, string>> = { codex: '1.0.12' }

export const CLAUDE_PLUGIN_DEFAULT_ORIGIN = ''
export const COPILOT_PLUGIN_BUNDLED_ORIGIN = 'https://tokenscope.example.com'

export interface ClientConnectionPolicy {
  marketplaceSource: string
  marketplaceRef: string | null
  marketplaceName: string
  claudePlugin: string
  copilotPlugin: string
  codexPlugin: string
  enabledClients: ConnectClient[]
  supportUrl: string | null
}

export const DEFAULT_CLIENT_CONNECTION: ClientConnectionPolicy = {
  marketplaceSource: 'Insight-Services-APAC/tokenscope-public',
  marketplaceRef: null,
  marketplaceName: 'tokenscope',
  claudePlugin: 'tokenscope',
  copilotPlugin: 'tokenscope-copilot',
  codexPlugin: 'tokenscope',
  enabledClients: ['claude-code', 'copilot-cli', 'codex'],
  supportUrl: null,
}

export const ORIGIN_NOT_PINNED_REASON =
  "This TokenScope site doesn't know its own web address yet, so it can't show where to connect. Ask your administrator to set appPublicOrigin on the deployment."

export interface ConnectConfig extends ClientConnectionPolicy {
  origin: string | null
  originMissingReason: string | null
  mcpUrl: string | null
  claudeBundledOrigin: string
  copilotBundledOrigin: string
  claudeMarketplaceUrl: string | null
}

export const SERVED_PLUGIN_REF = 'tokenscope@tokenscope'

export const SERVED_MARKETPLACE_PATH = '/api/v1/plugin/marketplace.json'

export function servedMarketplaceRefusal(origin: string | null): string | null {
  if (!origin) return ORIGIN_NOT_PINNED_REASON
  let u: URL
  try {
    u = new URL(origin)
  } catch {
    return ORIGIN_NOT_PINNED_REASON
  }
  if (u.protocol !== 'https:') return 'Claude Code installs plugins only from https:// addresses.'
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    /^127\./.test(h) ||
    /^169\.254\./.test(h) ||
    h === '0.0.0.0' ||
    h === '::1' ||
    /^fe[89ab][0-9a-f]:/.test(h) ||
    h === 'metadata.google.internal'
  ) {
    return 'Claude Code does not install plugins from a local or link-local address.'
  }
  return null
}

export function servedMarketplaceUrl(origin: string | null): string | null {
  return origin && !servedMarketplaceRefusal(origin) ? `${origin}${SERVED_MARKETPLACE_PATH}` : null
}

export function servedPluginSettings(marketplaceUrl: string) {
  return {
    extraKnownMarketplaces: { tokenscope: { source: { source: 'url', url: marketplaceUrl }, autoUpdate: true } },
    enabledPlugins: { [SERVED_PLUGIN_REF]: true },
  }
}

export function managedSettingsJson(
  claudeMarketplaceUrl: string | null,
  enabledClients: readonly ConnectClient[],
): string | null {
  if (!claudeMarketplaceUrl || !enabledClients.includes('claude-code')) return null
  return JSON.stringify(servedPluginSettings(claudeMarketplaceUrl), null, 2)
}

export const CONNECT_GUIDES = ['claude-desktop', 'claude-cli', 'copilot-cli', 'codex'] as const
export type ConnectGuideKind = (typeof CONNECT_GUIDES)[number]

export function guideClient(kind: ConnectGuideKind): ConnectClient {
  return kind === 'copilot-cli' || kind === 'codex' ? kind : 'claude-code'
}

// why(security): every value but the support link lands in a command the user pastes, so formats exclude whitespace and shell metacharacters, % included.

const OWNER_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/
const HTTPS_GIT_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)+\/?$/
const GIT_REF = /^(?!-)(?!\/)(?!.*\.\.)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,128}$/
export const PLUGIN_NAME = /^[a-z0-9-]{1,64}$/

export function isValidMarketplaceSource(s: string): boolean {
  return s.length <= 512 && (OWNER_REPO.test(s) || HTTPS_GIT_URL.test(s))
}

const SupportUrl = z
  .string()
  .max(2048)
  .regex(/^https:\/\/[^\s"'`$\\<>]+$/, 'support link must be an https:// URL')
  .refine((v) => {
    try {
      return new URL(v).protocol === 'https:'
    } catch {
      return false
    }
  }, 'support link must be an https:// URL')

export const ClientConnectionBody = z
  .object({
    marketplace_source: z
      .string()
      .trim()
      .refine(isValidMarketplaceSource, 'marketplace source must be owner/repo or an https:// git URL'),
    marketplace_ref: z
      .union([z.string().regex(GIT_REF, 'ref must be a branch or tag name'), z.literal(''), z.null()])
      .optional()
      .transform((v) => v || null),
    marketplace_name: z.string().regex(PLUGIN_NAME, 'marketplace name must match [a-z0-9-]{1,64}'),
    claude_plugin: z.string().regex(PLUGIN_NAME, 'plugin name must match [a-z0-9-]{1,64}'),
    copilot_plugin: z.string().regex(PLUGIN_NAME, 'plugin name must match [a-z0-9-]{1,64}'),
    codex_plugin: z.string().regex(PLUGIN_NAME, 'plugin name must match [a-z0-9-]{1,64}'),
    enabled_clients: z
      .array(z.enum(CONNECT_CLIENTS))
      .min(1, 'enable at least one client')
      .transform((v) => CONNECT_CLIENTS.filter((c) => v.includes(c))),
    support_url: z
      .union([SupportUrl, z.literal(''), z.null()])
      .optional()
      .transform((v) => v || null),
  })
  .strict()

export type ClientConnectionBodyInput = z.input<typeof ClientConnectionBody>

export function claudeMarketplaceArg(p: Pick<ClientConnectionPolicy, 'marketplaceSource' | 'marketplaceRef'>): string {
  return p.marketplaceRef ? `${p.marketplaceSource}#${p.marketplaceRef}` : p.marketplaceSource
}

export function bundledOriginFor(
  c: Pick<ConnectConfig, 'claudeBundledOrigin' | 'copilotBundledOrigin'>,
  client: ConnectClient,
): string {
  return client === 'claude-code' ? c.claudeBundledOrigin : c.copilotBundledOrigin
}

export function needsMcpRegistration(
  c: Pick<ConnectConfig, 'origin' | 'claudeBundledOrigin' | 'copilotBundledOrigin'>,
  client: ConnectClient,
): boolean {
  const bundled = bundledOriginFor(c, client)
  return bundled === '' || (c.origin !== null && c.origin !== bundled)
}
