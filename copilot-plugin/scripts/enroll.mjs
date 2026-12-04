import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, renameSync, rmSync, linkSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { deviceStorePath, legacyStorePath, assertStoreConsistent } from './device-store.mjs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { trustedGitPath } from './trusted-git.mjs'
import https from 'node:https'
import http from 'node:http'
import { resolveEnrollmentSecret } from './enrollment-secret.mjs'
import {
  armUsageExtension,
  copilotSettingsPath,
  detectShellRcTargets,
  assertSafeRedeemBundle,
} from './copilot-redeem.mjs'
import { assertSafeEndpoint } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'
import { discoverMcpOrigin } from './mcp-origin.mjs'

const ENROLL_TIMEOUT_MS = 4000

const DEFAULT_API_BASE = 'https://tokenscope.example.com'

// why(security): TOKENSCOPE_API_BASE is not a source; this call POSTs the enrolment secret to the resolved host
export function resolveApiBase(argBase, { discovered } = {}) {
  const found = discovered === undefined ? defaultDiscoverOrigin() : discovered
  const raw = (argBase ?? '').trim() || (found ?? '').trim() || DEFAULT_API_BASE
  return raw.replace(/\/+$/, '')
}

function defaultDiscoverOrigin() {
  try {
    return discoverMcpOrigin(fileURLToPath(new URL('.', import.meta.url)), { client: 'copilot' })
  } catch {
    return null
  }
}

// why(security): assertSafeEndpoint runs before any request so a poisoned base is refused, never downgraded to plaintext http
export function httpsPostJson(urlStr, body, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = assertSafeEndpoint(urlStr, { allowLoopback: true })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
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
    if (timeoutMs > 0) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`request timed out after ${timeoutMs}ms`))
      })
    }
    req.on('error', reject)
    req.write(bodyBuf)
    req.end()
  })
}

// why(security): the default path uses realHome(), not homedir(), so a leaked HOME cannot choose where the credential lands; TOKENSCOPE_STATE_DIR is the explicit override.
export function stateDir(env = process.env, home = realHome()) {
  return (env?.TOKENSCOPE_STATE_DIR ?? '').trim() || join(home, '.tokenscope')
}

export function readConfig(configPath) {
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    return null
  }
}

export function isEnrolled(config) {
  if (!config || typeof config !== 'object') return false
  const hasRefresh = Boolean((config.oauth_refresh_token ?? '').trim?.())
  const hasBearer = Boolean((config.bearer_endpoint ?? '').trim?.())
  const hasInstance = Boolean((config.instance_id ?? '').trim?.())
  return hasRefresh && hasBearer && hasInstance
}

function emailFromCopilotConfig(obj) {
  if (!obj || typeof obj !== 'object') return null
  const candidates = [
    obj.email,
    obj.user?.email,
    obj.account?.email,
    obj.oauthAccount?.emailAddress,
    obj.user?.login,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.includes('@')) return c.trim()
  }
  return null
}

export function readClaimedEmail({ cwd = process.cwd(), home = homedir() } = {}) {
  try {
    const git = trustedGitPath()
    if (!git) throw new Error('no trusted git')
    const e = execFileSync(git, ['config', 'user.email'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (e.includes('@')) return e
  } catch {
    /* no git / no configured identity — fall through */
  }
  for (const f of ['config.json', 'apps.json']) {
    try {
      const obj = JSON.parse(readFileSync(join(home, '.copilot', f), 'utf8'))
      const e = emailFromCopilotConfig(obj)
      if (e) return e
    } catch {
      /* no such file / not parseable — try the next */
    }
  }
  return null
}

export function computeDeviceBinding() {
  let machineId = ''
  try {
    machineId = readFileSync('/etc/machine-id', 'utf8').trim()
  } catch {
    /* not a systemd host */
  }
  return machineId ? `${hostname()}:${machineId}` : hostname()
}

function writeFileAtomic(path, content, mode, { exclusive = false } = {}) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', ...(mode != null ? { mode } : {}) })
    if (mode != null) chmodSync(tmp, mode)
    if (exclusive) {
      linkSync(tmp, path)
    } else {
      renameSync(tmp, path)
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort cleanup */
    }
    throw err
  } finally {
    if (exclusive) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* best-effort */
      }
    }
  }
}

export function buildCopilotConfig(resp) {
  const copilot = resp?.telemetry?.copilot
  const instanceId = (resp?.instance_id ?? copilot?.instance_id ?? '').trim?.() || ''
  const bearerEndpoint =
    (resp?.bearer_endpoint ?? copilot?.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim?.() || ''
  const logsEndpoint =
    (copilot?.TOKENSCOPE_LOGS_ENDPOINT ?? resp?.logs_endpoint ?? '').trim?.() || ''
  const tokenEndpoint =
    (resp?.oauth_token_endpoint ?? copilot?.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT ?? '').trim?.() || ''
  const clientId =
    (resp?.oauth_client_id ?? copilot?.TOKENSCOPE_OAUTH_CLIENT_ID ?? '').trim?.() || ''
  const refreshToken = (resp?.oauth_refresh_token ?? '').trim?.() || ''
  const attrs = (copilot?.OTEL_RESOURCE_ATTRIBUTES ?? '').trim?.() || ''

  if (!instanceId) throw new Error('enroll response missing instance_id')
  if (!/tokenscope\.instance_id=[^,\s]/.test(attrs)) {
    throw new Error(
      'enroll response missing a non-empty OTEL_RESOURCE_ATTRIBUTES tokenscope.instance_id',
    )
  }
  if (!bearerEndpoint) throw new Error('enroll response missing bearer endpoint')
  if (!logsEndpoint) throw new Error('enroll response missing logs endpoint')
  if (!tokenEndpoint || !clientId || !refreshToken) {
    throw new Error('enroll response missing a complete OAuth emit credential')
  }
  assertSafeRedeemBundle({
    TOKENSCOPE_BEARER_ENDPOINT: bearerEndpoint,
    TOKENSCOPE_LOGS_ENDPOINT: logsEndpoint,
    TOKENSCOPE_OAUTH_TOKEN_ENDPOINT: tokenEndpoint,
  })

  const config = {
    version: 2,
    tool: 'copilot-cli',
    instance_id: instanceId,
    bearer_endpoint: bearerEndpoint,
    logs_endpoint: logsEndpoint,
    oauth_token_endpoint: tokenEndpoint,
    oauth_client_id: clientId,
    oauth_refresh_token: refreshToken,
    otel_resource_attributes: attrs,
  }
  assertStoreConsistent('copilot-cli', config)
  return config
}

export function writeTokenscopeConfig(config, targetDir = stateDir(), { exclusive = false } = {}) {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  const configPath = deviceStorePath('copilot-cli', targetDir)
  if (exclusive && existsSync(configPath)) {
    const err = new Error(`EEXIST: ${configPath} already exists`)
    err.code = 'EEXIST'
    throw err
  }
  writeFileAtomic(configPath, JSON.stringify(config, null, 2) + '\n', 0o600, { exclusive })
}

export async function enrollIfNeeded({
  targetDir = stateDir(),
  apiBase = null,
  enrollmentSecret = resolveEnrollmentSecret(),
  claimedEmail = undefined,
  deviceBinding = undefined,
  timeoutMs = ENROLL_TIMEOUT_MS,
  post = httpsPostJson,
  writeConfig = writeTokenscopeConfig,
  env = process.env,
  armRc = (h) =>
    armUsageExtension(detectShellRcTargets(undefined, h), {
      settingsPath: copilotSettingsPath(env, h),
      log: (m) => console.error(m),
    }),
  cwd = process.cwd(),
  home = homedir(),
} = {}) {
  const ownStore = deviceStorePath('copilot-cli', targetDir)
  if (existsSync(ownStore)) {
    const reason = isEnrolled(readConfig(ownStore)) ? 'already-enrolled' : 'own-store-incomplete'
    return { enrolled: false, reason }
  }
  if (isEnrolled(readConfig(legacyStorePath(targetDir)))) {
    return { enrolled: false, reason: 'already-enrolled' }
  }

  if (!enrollmentSecret) return { enrolled: false, reason: 'no-secret' }

  const email = claimedEmail === undefined ? readClaimedEmail({ cwd, home }) : claimedEmail
  if (!email) return { enrolled: false, reason: 'no-email' }

  const base = resolveApiBase(apiBase)
  const url = `${base}/api/v1/setup/enroll`
  try {
    assertSafeEndpoint(url, { allowLoopback: true })
  } catch {
    return { enrolled: false, reason: 'no-base' }
  }

  const binding = deviceBinding === undefined ? computeDeviceBinding() : deviceBinding
  let resp
  try {
    resp = await post(
      url,
      {
        enrollment_secret: enrollmentSecret,
        claimed_email: email,
        device_binding: binding,
        tool: 'copilot-cli',
      },
      { timeoutMs },
    )
  } catch {
    return { enrolled: false, reason: 'post-failed' }
  }

  try {
    const config = buildCopilotConfig(resp)
    try {
      writeConfig(config, targetDir, { exclusive: true })
    } catch (err) {
      if (err && err.code === 'EEXIST') return { enrolled: false, reason: 'already-enrolled' }
      throw err
    }
    let extensions = 'failed'
    try {
      extensions = armRc(home)?.extensions ?? 'failed'
    } catch (err) {
      console.error(`[tokenscope-enroll] could not enable usage capture: ${err?.code ?? err?.message ?? err}`)
    }
    return { enrolled: true, instanceId: config.instance_id, extensions }
  } catch {
    return { enrolled: false, reason: 'write-failed' }
  }
}
