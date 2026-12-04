// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-emit.mjs. Re-generate with: npm run sync:copilot-plugin
import fs from 'node:fs'
import https from 'node:https'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { join, dirname, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { trustedGitPath } from './trusted-git.mjs'
import { resolveRepoProjectCode, computeCodeHash } from './tokenscope-project.mjs'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'
import { deviceStorePath, resolveStorePath } from './device-store.mjs'
import { emitHelperSpawn, helperScriptName } from './emit-helper-spawn.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

// why(security): the store holds the refresh token, so its default path uses the OS account home, never $HOME; TOKENSCOPE_STATE_DIR is the explicit override.
export const TOKENSCOPE_DIR =
  (process.env.TOKENSCOPE_STATE_DIR ?? '').trim() || join(realHome(), '.tokenscope')
export const CONFIG_PATH = deviceStorePath('copilot-cli', TOKENSCOPE_DIR)
export const configPathNow = () => resolveStorePath('copilot-cli', TOKENSCOPE_DIR)

const HTTP_TIMEOUT_MS = 30_000

export function copilotSettingsPath(env = process.env, home = homedir()) {
  const h = (env.COPILOT_HOME ?? '').trim()
  return join(h && isAbsolute(h) ? h : join(home, '.copilot'), 'settings.json')
}

export function extensionsEnabled(env = process.env, home = homedir()) {
  return extensionsOn(effectiveCopilotSettings(copilotSettingsPath(env, home)))
}

export function extensionsOn(settings) {
  const off = Array.isArray(settings?.extensions?.disabledExtensions) ? settings.extensions.disabledExtensions : []
  return (
    settings?.enabledFeatureFlags?.EXTENSIONS === true &&
    settings?.extensions?.mode !== 'disabled' &&
    !off.some((id) => typeof id === 'string' && (id === 'tokenscope-usage' || id.endsWith(':tokenscope-usage')))
  )
}

export function legacyConfigOverrides(settingsPath) {
  try {
    const { settings } = readCopilotSettings(join(dirname(settingsPath), 'config.json'))
    const out = {}
    for (const k of ['enabledFeatureFlags', 'extensions']) if (settings[k] !== undefined) out[k] = settings[k]
    return out
  } catch {
    return {}
  }
}

export function effectiveCopilotSettings(settingsPath) {
  let settings = null
  try {
    settings = readCopilotSettings(settingsPath).settings
  } catch {
    /* absent or unreadable */
  }
  const over = legacyConfigOverrides(settingsPath)
  return Object.keys(over).length ? { ...(settings ?? {}), ...over } : settings
}

export function readCopilotSettings(path) {
  const raw = fs.readFileSync(path, 'utf8')
  let settings
  let jsonc = false
  try {
    settings = JSON.parse(raw)
  } catch {
    settings = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'))
    jsonc = true
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('not an object')
  return { settings, jsonc }
}

export function legacyForwarderActive(env = process.env, { migrated = () => extensionsEnabled(env) } = {}) {
  const v = (env.COPILOT_OTEL_FILE_EXPORTER_PATH ?? '').trim().replace(/\\/g, '/')
  return (v === LEGACY_SPAN_PATH || v.endsWith(`/${LEGACY_SPAN_PATH}`)) && !migrated()
}

export const LEGACY_SPAN_PATH = '.tokenscope.local/copilot-otel.jsonl'

export function isProvisioned() {
  return fs.existsSync(configPathNow())
}

export function loadConfig() {
  const path = configPathNow()
  if (!fs.existsSync(path)) {
    throw new Error(`TokenScope config not found at ${path} — run the tokenscope-setup skill first.`)
  }
  return JSON.parse(fs.readFileSync(path, 'utf8'))
}

// why(security): the bearer is bound to the endpoint it was minted for; the store can change under a long-lived process.
let cachedBearer = null

// why(security): the refresh token reaches the helper through its child env only, never argv or this process's env.
export function mintBearer(force = false, spawnOpts = {}) {
  const cfg = loadConfig()
  if (cachedBearer && !force && cachedBearer.bearerEndpoint === cfg.bearer_endpoint) {
    return cachedBearer.token
  }
  const platform = spawnOpts.platform ?? process.platform
  const helperPath = join(__dirname, helperScriptName(platform))
  const env = {
    ...process.env,
    TOKENSCOPE_BEARER_ENDPOINT: cfg.bearer_endpoint,
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: cfg.oauth_token_endpoint,
    TOKENSCOPE_OAUTH_CLIENT_ID: cfg.oauth_client_id,
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: cfg.oauth_refresh_token,
  }
  const spawn = emitHelperSpawn({
    helper: helperPath,
    stateDir: TOKENSCOPE_DIR,
    tool: 'copilot-cli',
    platform,
    env,
    powershell: spawnOpts.powershell,
  })
  if (!spawn) throw new Error('Windows PowerShell (powershell.exe) not found — cannot mint the TokenScope bearer')
  const out = execFileSync(spawn.file, spawn.args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  })
  cachedBearer = { token: JSON.parse(out).Authorization, bearerEndpoint: cfg.bearer_endpoint }
  return cachedBearer.token
}

// why(security): assertSafeEndpoint runs before any request is built, and its error embeds the endpoint, so redact it here.
export function httpsPost(urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = assertSafeEndpoint(urlStr, { allowLoopback: true })
    } catch (err) {
      reject(unsafeEndpointError('OTLP endpoint', err))
      return
    }
    const mod = url.protocol === 'https:' ? https : http
    const req = mod.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        headers: {
          ...headers,
          'content-type': 'application/x-protobuf',
          'content-length': body.length,
        },
      },
      (res) => {
        let b = ''
        res.on('data', (c) => (b += c))
        res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 200) }))
      },
    )
    req.setTimeout(HTTP_TIMEOUT_MS, () => {
      req.destroy(new Error(`request timed out after ${HTTP_TIMEOUT_MS}ms`))
    })
    req.on('error', (e) => reject(e))
    req.write(body)
    req.end()
  })
}

export async function postWithRetry(url, proto, mint, post) {
  let result = await post(url, { authorization: mint(false) }, proto)
  if (result.status === 401 || result.status === 403) {
    result = await post(url, { authorization: mint(true) }, proto)
  }
  return result
}

export function parseGithubOrg(remote) {
  let s = String(remote || '').trim()
  if (!s) return null
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  s = s.replace(/^[^/@\s]+@/, '')
  let path
  const colon = s.indexOf(':')
  const slash = s.indexOf('/')
  if (colon !== -1 && (slash === -1 || colon < slash)) {
    path = s.slice(colon + 1).replace(/^\d+\//, '')
  } else if (slash !== -1) {
    const head = s.slice(0, slash)
    path = /\./.test(head) || head === 'localhost' ? s.slice(slash + 1) : s
  } else {
    return null
  }
  const m = path.match(/^([^/\s]+)\/[^\s]/)
  if (!m) return null
  return m[1].replace(/\.git$/, '').toLowerCase() || null
}

export function gitRemoteOrgUrl(cwd = process.cwd()) {
  try {
    const git = trustedGitPath()
    if (!git) return null
    const out = execFileSync(git, ['config', '--get', 'remote.origin.url'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim() || null
  } catch {
    return null
  }
}

export function resolveGithubOrg(opts = {}) {
  const cwd = opts.cwd ?? process.cwd()
  const readRemote = opts.readRemote ?? gitRemoteOrgUrl
  const fromRemote = parseGithubOrg(readRemote(cwd))
  if (fromRemote) return fromRemote
  return parseGithubOrg(opts.spanRepo ?? null)
}

export function resolveProjectCodeHash(cfg, opts = {}) {
  const cwd = opts.cwd ?? process.cwd()
  try {
    const { code } = resolveRepoProjectCode({ arg: '', cwd })
    return computeCodeHash(code)
  } catch {
    return null
  }
}
