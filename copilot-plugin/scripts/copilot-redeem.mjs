#!/usr/bin/env node
// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-redeem.mjs. Re-generate with: npm run sync:copilot-plugin
import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  renameSync,
  rmSync,
  rmdirSync,
  lstatSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, isAbsolute } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import https from 'node:https'
import http from 'node:http'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { copilotSettingsPath, readCopilotSettings, extensionsOn, legacyConfigOverrides } from './copilot-emit.mjs'
import { discoverMcpOrigin } from './mcp-origin.mjs'
import { realHome } from './real-home.mjs'
import { deviceStorePath, assertStoreConsistent } from './device-store.mjs'
import {
  acceptApiBaseArg,
  assertConfinedPath,
  assertKnownFlag,
  flagValue,
} from './argv-guard.mjs'

const BLOCK_START = '# >>> TokenScope >>>'
const BLOCK_END = '# <<< TokenScope <<<'
// why(security): the store holds the refresh token, so anchor on the passwd home (realHome), never $HOME, with no read-time fallback to a $HOME path.
const TOKENSCOPE_DIR = join(realHome(), '.tokenscope')
const PROJECT_LOCAL_DIR = '.tokenscope.local'
const HTTP_TIMEOUT_MS = 30_000

function writeFileAtomic(path, content, mode) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', ...(mode != null ? { mode } : {}) })
    if (mode != null) chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort cleanup */
    }
    throw err
  }
}

function discoverApiBaseFromMcpJson() {
  return discoverMcpOrigin(fileURLToPath(new URL('.', import.meta.url)), { client: 'copilot' })
}

// why(security): --shell-rc may only name known rc filenames; an export block in an arbitrary file would be model-chosen persistence.
const SHELL_RC_BASENAMES = [
  '.bashrc',
  '.profile',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zprofile',
  '.zshenv',
]

// why(security): the argv is whatever the model wrote and this process spends a live single-use handoff code, so unknown flags are refused.
function parseArgs(argv) {
  const out = { handoffCode: null, apiBase: null, shellRc: null, remove: false }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    switch (flag) {
      case '--handoff-code':
        out.handoffCode = flagValue(argv, ++i, flag, { allowLeadingDash: true })
        break
      case '--api-base':
        out.apiBase = flagValue(argv, ++i, flag)
        break
      case '--shell-rc':
        // why(security): --shell-rc accepts paths inside realHome or homedir() because the shell reads rc files through $HOME; a path outside both is refused.
        out.shellRc = assertConfinedPath(flagValue(argv, ++i, flag), {
          flag,
          roots: [realHome(), homedir()],
          allowedBasenames: SHELL_RC_BASENAMES,
        })
        break
      case '--remove':
        out.remove = true
        break
      default:
        if (!flag.trim()) break
        assertKnownFlag(flag)
        if (out.handoffCode) throw new Error('unexpected extra argument')
        out.handoffCode = flag
    }
  }
  return out
}

// why(security): assertSafeEndpoint runs before any request is built; an http fallback would leak the handoff code and the refresh token in the response.
function httpsPost(urlStr, body) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = assertSafeEndpoint(urlStr, { allowLoopback: true })
    } catch (err) {
      // why(security): redact the endpoint at the throw site, because the top-level handler prints err.message.
      reject(unsafeEndpointError('Redeem URL', err))
      return
    }
    const bodyBuf = Buffer.from(JSON.stringify(body), 'utf8')
    const mod = url.protocol === 'https:' ? https : http
    const req = mod.request(
      {
        method: 'POST',
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length,
          Accept: 'application/json',
          'X-TokenScope-Setup-Mode': 'full',
        },
      },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve(JSON.parse(data))
            } catch {
              reject(new Error(`Non-JSON response: ${data.slice(0, 200)}`))
            }
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 500)}`))
          }
        })
      },
    )
    req.setTimeout(HTTP_TIMEOUT_MS, () => {
      req.destroy(new Error(`request timed out after ${HTTP_TIMEOUT_MS}ms`))
    })
    req.on('error', reject)
    req.write(bodyBuf)
    req.end()
  })
}

export function detectShellRcTargets(explicit, home = homedir()) {
  if (explicit) return [explicit]
  return SHELL_RC_BASENAMES.map((b) => join(home, b)).filter((p) => existsSync(p))
}

function removeBlock(content) {
  const lines = content.split('\n')
  let open = false
  for (const line of lines) {
    const t = line.trim()
    if (t !== BLOCK_START && t !== BLOCK_END) continue
    if ((t === BLOCK_START) === open) return content
    open = !open
  }
  if (open) return content
  const out = []
  let inBlock = false
  for (const line of lines) {
    if (line.trim() === BLOCK_START) {
      inBlock = true
      continue
    }
    if (line.trim() === BLOCK_END) {
      inBlock = false
      continue
    }
    if (!inBlock) out.push(line)
  }
  const joined = out.join('\n')
  return content.endsWith('\n') ? joined.replace(/\n+$/, '') + '\n' : joined
}

export { copilotSettingsPath }

export function enableExtensionsFeature(path = copilotSettingsPath(), { log } = {}) {
  const HAND_EDIT = 'add "enabledFeatureFlags": { "EXTENSIONS": true } and "extensions": { "mode": "load_only" } to it'
  const manual = (why) => {
    log?.(`[tokenscope] Could not update ${path} (${why}). Enable Copilot extensions yourself: ${HAND_EDIT}, then re-run setup.`)
    return 'manual'
  }
  let settings = {}
  let link = false
  let jsonc = false
  if (existsSync(path)) {
    try {
      link = lstatSync(path).isSymbolicLink()
      ;({ settings, jsonc } = readCopilotSettings(path))
    } catch (err) {
      // why(security): a fixed reason, never err.message: a parse error quotes the file, which through a symlink could be any file.
      return manual(err instanceof SyntaxError ? 'it has syntax TokenScope cannot read' : String(err.code ?? 'unreadable'))
    }
  }
  const over = legacyConfigOverrides(path)
  if (Object.keys(over).length) {
    if (extensionsOn({ ...settings, ...over })) return 'already'
    return manual("Copilot's config.json defines enabledFeatureFlags or extensions, which override settings.json; move them into settings.json")
  }
  const mode = settings.extensions?.mode
  if (mode === 'disabled') return manual('extensions are disabled in it')
  const on = extensionsOn(settings)
  const modeNote = (m) =>
    m === undefined
      ? ` Extension mode is the default (the agent can create and load extensions); for load_only, ${HAND_EDIT.replace(/^add .* and /, 'add ')}.`
      : ` Extension mode is ${m}, as you set it.`
  if (link || jsonc) {
    if (!on) return manual(link ? 'symlink' : 'it has comments; edit it by hand')
    log?.(`[tokenscope] Copilot extensions are already enabled in ${path}.${modeNote(mode)}`)
    return 'already'
  }
  const wantMode = mode === undefined
  if (on && !wantMode) return 'already'
  const flags = settings.enabledFeatureFlags
  settings.enabledFeatureFlags = { ...(flags && typeof flags === 'object' && !Array.isArray(flags) ? flags : {}), EXTENSIONS: true }
  if (wantMode) {
    const ext = settings.extensions
    settings.extensions = { ...(ext && typeof ext === 'object' && !Array.isArray(ext) ? ext : {}), mode: 'load_only' }
  }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileAtomic(path, JSON.stringify(settings, null, 2) + '\n', 0o600)
  } catch (err) {
    if (on) {
      log?.(`[tokenscope] Copilot extensions are already enabled; could not set load_only in ${path} (${err.code ?? 'unwritable'}).`)
      return 'already'
    }
    return manual(err.code ?? err.message)
  }
  log?.(`[tokenscope] Enabled Copilot extensions in ${path} (extension mode: ${settings.extensions?.mode ?? 'default'}).`)
  return 'enabled'
}

export function armUsageExtension(rcTargets, { log, settingsPath = copilotSettingsPath(), projectDirs = [] } = {}) {
  const rcCleaned = []
  const extensions = enableExtensionsFeature(settingsPath, { log })
  if (extensions === 'manual') return { rcCleaned, extensions, projectsCleaned: [] }
  const projectsCleaned = removeLegacyForwarderFiles(projectDirs)
  if (projectsCleaned.length) log?.(`[tokenscope] Removed the old Copilot forwarder files from ${projectsCleaned.length} project(s).`)
  rcCleaned.push(...removeRcBlocks(rcTargets, { log }).cleaned)
  return { rcCleaned, extensions, projectsCleaned }
}

export function removeRcBlocks(rcTargets, { log } = {}) {
  const rcCleaned = []
  const skipped = []
  for (const rcPath of rcTargets) {
    try {
      if (!existsSync(rcPath)) continue
      const st = lstatSync(rcPath)
      const content = readFileSync(rcPath, 'utf8')
      const cleaned = removeBlock(content)
      if (cleaned === content) continue
      if (st.isSymbolicLink()) {
        log?.(`[tokenscope] ${rcPath} is a symlink: remove the "${BLOCK_START}" block from it yourself.`)
        skipped.push(rcPath)
        continue
      }
      writeFileAtomic(rcPath, cleaned, st.mode & 0o7777)
      rcCleaned.push(rcPath)
      log?.(`[tokenscope] Removed the old TokenScope block from ${rcPath}`)
    } catch (err) {
      log?.(`[tokenscope] Could not clean ${rcPath} (${err.code ?? err.message}): remove the "${BLOCK_START}" block from it yourself.`)
      skipped.push(rcPath)
    }
  }
  return { cleaned: rcCleaned, skipped }
}

const LEGACY_FORWARDER_FILES = ['copilot-otel.jsonl', 'forwarder-offset', 'copilot-forwarder.pid']

export function removeLegacyForwarderFiles(projectDirs) {
  const cleaned = []
  for (const project of new Set(projectDirs)) {
    if (typeof project !== 'string' || !isAbsolute(project)) continue
    const dir = join(project, PROJECT_LOCAL_DIR)
    try {
      if (lstatSync(dir).isSymbolicLink()) continue
    } catch {
      continue
    }
    let removed = false
    for (const f of LEGACY_FORWARDER_FILES) {
      try {
        rmSync(join(dir, f))
        removed = true
      } catch {
        /* absent */
      }
    }
    try {
      rmdirSync(dir)
    } catch {
      /* not empty, or gone */
    }
    if (removed) cleaned.push(project)
  }
  return cleaned
}

export function legacyProjectDirs(cwd = process.cwd(), settingsPath = copilotSettingsPath()) {
  const dirs = [cwd]
  try {
    const cfg = readCopilotSettings(join(dirname(settingsPath), 'config.json')).settings
    if (Array.isArray(cfg?.trustedFolders)) dirs.push(...cfg.trustedFolders.filter((d) => typeof d === 'string'))
  } catch {
    /* current project only */
  }
  return dirs
}

const MANAGED_CONFIG_KEYS = [
  'version',
  'tool',
  'instance_id',
  'bearer_endpoint',
  'logs_endpoint',
  'oauth_token_endpoint',
  'oauth_client_id',
  'oauth_refresh_token',
  'copilot_otel_file_path',
  'otel_resource_attributes',
]

function bearerHost(endpoint) {
  try {
    return new URL((endpoint || '').trim()).host.toLowerCase()
  } catch {
    return ''
  }
}

export function emitEnvLabel(bearerEndpoint, logsEndpoint) {
  const bearer = bearerHost(bearerEndpoint)
  const logs = bearerHost(logsEndpoint)
  if (!bearer && !logs) return null
  const m = `${bearer} ${logs}`.match(/\btokenscope-(dev|sandbox|staging|production|prod)\b/)
  if (m) {
    const name = m[1] === 'production' ? 'prod' : m[1]
    return name.charAt(0).toUpperCase() + name.slice(1)
  }
  const isLocal = (h) => /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(h)
  if (isLocal(bearer) || isLocal(logs)) return 'Local'
  return bearer || logs
}

export function detectEnvChange(existingConfig, newBundle) {
  const oldHost = bearerHost(existingConfig?.bearer_endpoint)
  const newHost = bearerHost(newBundle?.TOKENSCOPE_BEARER_ENDPOINT)
  const changed = Boolean(oldHost) && Boolean(newHost) && oldHost !== newHost
  return {
    changed,
    oldLabel:
      emitEnvLabel(existingConfig?.bearer_endpoint, existingConfig?.logs_endpoint) ??
      oldHost ??
      null,
    newLabel:
      emitEnvLabel(newBundle?.TOKENSCOPE_BEARER_ENDPOINT, newBundle?.TOKENSCOPE_LOGS_ENDPOINT) ??
      newHost ??
      null,
  }
}

function writeTokenscopeConfig(bundle, oauthRefreshToken, oauthClientId, overrideDir) {
  const targetDir = overrideDir ?? TOKENSCOPE_DIR
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })

  const configPath = deviceStorePath('copilot-cli', targetDir)

  let existingConfig = null
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existingConfig = parsed
    } catch {
      existingConfig = null
    }
  }
  const envChange = detectEnvChange(existingConfig, bundle)

  const managed = {
    version: 2,
    tool: 'copilot-cli',
    instance_id: bundle.instance_id,
    bearer_endpoint: bundle.TOKENSCOPE_BEARER_ENDPOINT,
    logs_endpoint: bundle.TOKENSCOPE_LOGS_ENDPOINT,
    oauth_token_endpoint: bundle.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT,
    oauth_client_id: oauthClientId,
    oauth_refresh_token: oauthRefreshToken,
    otel_resource_attributes: bundle.OTEL_RESOURCE_ATTRIBUTES,
  }

  assertStoreConsistent('copilot-cli', managed)
  const configData = { ...managed }
  if (!envChange.changed && existingConfig) {
    for (const [k, v] of Object.entries(existingConfig)) {
      if (!MANAGED_CONFIG_KEYS.includes(k)) configData[k] = v
    }
  }

  writeFileAtomic(configPath, JSON.stringify(configData, null, 2) + '\n', 0o600)

  return envChange
}

// why(security): the server-supplied endpoint bundle is validated before it is persisted; a MITM'd response could plant an endpoint every later mint and forward sends credentials to.
export function assertSafeRedeemBundle(bundle) {
  for (const [label, value] of [
    ['TOKENSCOPE_BEARER_ENDPOINT', bundle?.TOKENSCOPE_BEARER_ENDPOINT],
    ['TOKENSCOPE_LOGS_ENDPOINT', bundle?.TOKENSCOPE_LOGS_ENDPOINT],
    ['TOKENSCOPE_OAUTH_TOKEN_ENDPOINT', bundle?.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT],
  ]) {
    try {
      assertSafeEndpoint(value, { allowLoopback: true })
    } catch (err) {
      // why(security): report the reason only, never the value or a cause: the bundle is untrusted and Node prints the cause chain to a clear-text sink.
      throw unsafeEndpointError(`Redeem bundle's ${label}`, err)
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rcTargets = detectShellRcTargets(args.shellRc)

  if (args.remove) {
    const { cleaned, skipped } = removeRcBlocks(rcTargets, { log: (m) => console.log(m) })
    if (!cleaned.length && !skipped.length) console.log('[tokenscope] No TokenScope env block found — nothing to remove')
    return
  }

  if (!args.handoffCode) {
    console.error('[tokenscope] --handoff-code is required')
    process.exit(1)
  }

  // why(security): the host comes from discovered MCP registration or the bundled .mcp.json; --api-base may only select one of those or loopback, and TOKENSCOPE_API_BASE is repo-settable so it is not read.
  const discovered = discoverApiBaseFromMcpJson()
  const apiBase =
    acceptApiBaseArg(args.apiBase, { allowed: [discovered], warn: (m) => console.error(m) }) ??
    discovered ??
    ''
  const redeemUrl = `${apiBase}/api/v1/setup/redeem`
  try {
    assertSafeEndpoint(redeemUrl, { allowLoopback: true })
  } catch (err) {
    // why(security): go through unsafeEndpointError, because assertSafeEndpoint's message embeds the rejected endpoint.
    const safe = unsafeEndpointError('Resolved redeem URL', err)
    console.error(
      `[tokenscope] Cannot resolve a safe redeem URL (${safe.reason}) — register the tokenscope MCP ` +
        'server in your own client config (~/.copilot/mcp-config.json) so this helper can discover ' +
        'its origin. --api-base only selects an origin already known here (loopback, or that ' +
        'registration).',
    )
    process.exit(1)
  }

  console.log('[tokenscope] Redeeming handoff...')
  let resp
  try {
    resp = await httpsPost(redeemUrl, { handoff_code: args.handoffCode })
  } catch (err) {
    console.error(`[tokenscope] Redeem failed: ${err.message}`)
    process.exit(1)
  }

  // why(security): never log the raw response, it contains oauth_refresh_token.
  const bundle = resp.telemetry?.copilot
  if (!bundle || !bundle.instance_id || !bundle.TOKENSCOPE_BEARER_ENDPOINT) {
    console.error(
      '[tokenscope] Redeem did not return a Copilot bundle — was provision_emit called with tool=copilot-cli?',
    )
    console.error(
      '[tokenscope] Validation: bundle=' +
        !!bundle +
        ' instance_id=' +
        !!bundle?.instance_id +
        ' bearer_endpoint=' +
        !!bundle?.TOKENSCOPE_BEARER_ENDPOINT,
    )
    process.exit(1)
  }
  if (!resp.oauth_refresh_token || typeof resp.oauth_refresh_token !== 'string') {
    console.error(
      '[tokenscope] Redeem response missing oauth_refresh_token — server may be out of date',
    )
    process.exit(1)
  }
  if (!resp.oauth_client_id || typeof resp.oauth_client_id !== 'string') {
    console.error(
      '[tokenscope] Redeem response missing oauth_client_id — server may be out of date',
    )
    process.exit(1)
  }
  try {
    assertSafeRedeemBundle(bundle)
  } catch (err) {
    console.error(`[tokenscope] ${err.message}`)
    process.exit(1)
  }

  if (realHome() !== homedir()) {
    console.error(
      `[tokenscope] WARN: $HOME (${homedir()}) differs from your account's real home (${realHome()}). ` +
        `Writing the credential to the real home (${TOKENSCOPE_DIR}); anything still reading $HOME ` +
        'will not see it until HOME is corrected.',
    )
  }
  const envChange = writeTokenscopeConfig(bundle, resp.oauth_refresh_token, resp.oauth_client_id)
  if (envChange?.changed) {
    const from = envChange.oldLabel ?? 'previous'
    const to = envChange.newLabel ?? 'new'
    console.log(`[tokenscope] Environment changed: ${from} → ${to}. Old credentials and endpoints removed.`)
  }
  console.log(`[tokenscope] Wrote credentials to ${TOKENSCOPE_DIR}`)

  const armed = armUsageExtension(rcTargets, { log: (m) => console.log(m), projectDirs: legacyProjectDirs() })

  console.log('')
  console.log('[tokenscope] ✓ Setup finished for Copilot on this computer.')
  if (armed.extensions === 'manual') {
    console.log('[tokenscope]   Copilot extensions are off, so the usage extension cannot track your sessions yet. Turn them on (see above), then run setup again.')
  }
  console.log('[tokenscope]   Next: restart copilot. Tracking starts in the new session.')
  console.log(`[tokenscope]   Device ${bundle.instance_id}.`)
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error('[tokenscope] Fatal:', err.message)
    process.exit(1)
  })
}

export { writeTokenscopeConfig, removeBlock, PROJECT_LOCAL_DIR, parseArgs, TOKENSCOPE_DIR }
