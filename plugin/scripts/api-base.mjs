// why(security): TOKENSCOPE_API_BASE is honoured only for loopback and only when no project settings name it; a repository can supply it and redirect the enrolment secret off-box
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'
import { claudeSettingsPath, projectSetsEnvKey } from './claude-config-dir.mjs'

export const DEFAULT_API_BASE = ''

export const UNSET_SERVER_MESSAGE =
  'No TokenScope server is configured. Set your TokenScope URL: in Claude Code run /plugin, ' +
  'choose tokenscope, then Configure, and paste the server URL from the Connect dialog of your ' +
  'TokenScope deployment.'

const PLUGIN_NAME = 'tokenscope'

export function managedSettingsPath(platform = process.platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json'
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json'
  return '/etc/claude-code/managed-settings.json'
}

function ownMarketplace(scriptsDir) {
  const parts = scriptsDir.split(sep)
  const i = parts.lastIndexOf('cache')
  if (i < 1 || parts[i - 1] !== 'plugins' || parts[i + 2] !== PLUGIN_NAME) return null
  return parts[i + 1] || null
}

function serverUrlFromSettings(path, marketplace) {
  let doc
  try {
    if (!existsSync(path)) return null
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  const configs = doc?.pluginConfigs
  if (!configs || typeof configs !== 'object') return null
  const valueOf = (key) => {
    const v = configs[key]?.options?.server_url
    return typeof v === 'string' && v.trim() ? v.trim() : null
  }
  if (marketplace) {
    const own = valueOf(`${PLUGIN_NAME}@${marketplace}`)
    if (own) return own
  }
  const values = new Set(
    Object.keys(configs)
      .filter((k) => k.startsWith(`${PLUGIN_NAME}@`))
      .map(valueOf)
      .filter(Boolean),
  )
  return values.size === 1 ? [...values][0] : null
}

// why(security): server_url is read only from managed and user settings, never project or local files or the env a repository can set
export function configuredServerUrl({
  home = realHome(),
  managedPath = managedSettingsPath(),
  scriptsDir = defaultScriptsDir(),
} = {}) {
  const marketplace = scriptsDir ? ownMarketplace(scriptsDir) : null
  return (
    (managedPath ? serverUrlFromSettings(managedPath, marketplace) : null) ||
    serverUrlFromSettings(claudeSettingsPath({ home }), marketplace)
  )
}

export function knownApiOrigins({ discovered = null, configured = null } = {}) {
  return [DEFAULT_API_BASE, configured, discovered]
}

function defaultScriptsDir() {
  try {
    return dirname(fileURLToPath(import.meta.url))
  } catch {
    return null
  }
}

function isLoopbackBase(value) {
  try {
    const u = new URL(value)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === 'localhost' || h === '127.0.0.1' || h === '::1'
  } catch {
    return false
  }
}

function projectNamesApiBase(env = process.env) {
  const userFiles = [join(realHome(), '.claude', 'settings.json'), claudeSettingsPath({ home: realHome() })]
  return ['.', env.CLAUDE_PROJECT_DIR].some((d) => d && projectSetsEnvKey('TOKENSCOPE_API_BASE', d, { userFiles }))
}

export function resolveApiBase(
  argBase,
  { discovered, configured = configuredServerUrl(), packagedDefault = DEFAULT_API_BASE } = {},
) {
  const envBase = (process.env.TOKENSCOPE_API_BASE || '').trim()
  const raw =
    (argBase ?? '').trim() ||
    (isLoopbackBase(envBase) && !projectNamesApiBase() ? envBase : '') ||
    (configured ?? '').trim() ||
    (discovered ?? '').trim() ||
    (packagedDefault ?? '').trim()
  if (!raw) {
    const err = new Error(UNSET_SERVER_MESSAGE)
    err.reason = 'server-unset'
    throw err
  }
  const stripped = raw.replace(/\/+$/, '')
  try {
    assertSafeEndpoint(stripped, { allowLoopback: true })
  } catch (err) {
    // why(security): the rejected base is redacted from the thrown error; callers print err.message
    throw unsafeEndpointError('API base', err)
  }
  return stripped
}
