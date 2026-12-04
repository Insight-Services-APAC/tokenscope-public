import { readFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { trustedGitPath } from './trusted-git.mjs'
import { configuredServerUrl, resolveApiBase } from './api-base.mjs'
import { discoverMcpOrigin } from './mcp-origin.mjs'
import { claudeInstallStateDir, httpsPostJson, resolveScriptsDir, storeHoldsEnrolment, trustedStateDir } from './plugin-runtime.mjs'
import { claudeSettingsPath } from './claude-config-dir.mjs'
import {
  assertClaudeRedeemResponse,
  buildClaudeDeviceEnv,
  writeClaudeSettings,
} from './claude-redeem.mjs'
import { resolveEnrollmentSecret } from './enrollment-secret.mjs'

const ENROLL_TIMEOUT_MS = 4000

// why(security): an unresolvable bundle path degrades to null (nothing registered), never to TOKENSCOPE_API_BASE.
function defaultDiscoverOrigin() {
  try {
    return discoverMcpOrigin(fileURLToPath(new URL('.', import.meta.url)), { client: 'claude' })
  } catch {
    return null
  }
}

export function isEnrolled(env = {}, storeDir = claudeInstallStateDir()) {
  const hasBearer = Boolean((env.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim())
  const hasRefresh =
    Boolean((env.TOKENSCOPE_OAUTH_REFRESH_TOKEN ?? '').trim()) ||
    (hasBearer && storeHoldsEnrolment('claude-code', env.TOKENSCOPE_BEARER_ENDPOINT, storeDir))
  const attrs = env.OTEL_RESOURCE_ATTRIBUTES
  const hasInstance = typeof attrs === 'string' && /tokenscope\.instance_id=[^,\s]/.test(attrs)
  return hasRefresh && hasBearer && hasInstance
}

export function readClaimedEmail({ cwd = process.cwd(), home = homedir() } = {}) {
  try {
    const j = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
    const e = j?.oauthAccount?.emailAddress
    if (typeof e === 'string' && e.includes('@')) return e.trim()
  } catch {
    /* no ~/.claude.json / not parseable — fall through */
  }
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
    /* no git / no configured identity */
  }
  return null
}

// why(security): the device binding is a display hint only, never an auth factor or a dedup key.
export function computeDeviceBinding({ home = homedir() } = {}) {
  let machineId = ''
  try {
    machineId = readFileSync('/etc/machine-id', 'utf8').trim()
  } catch {
    /* not a systemd host — try Claude's own machine id */
  }
  if (!machineId) {
    try {
      const j = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
      if (typeof j?.machineID === 'string') machineId = j.machineID.trim()
    } catch {
      /* ignore */
    }
  }
  return machineId ? `${hostname()}:${machineId}` : hostname()
}

export async function enrollIfNeeded({
  env = {},
  settingsPath = claudeSettingsPath({ home: homedir() }),
  apiBase = null,
  enrollmentSecret = resolveEnrollmentSecret(),
  claimedEmail = undefined,
  deviceBinding = undefined,
  timeoutMs = ENROLL_TIMEOUT_MS,
  post = httpsPostJson,
  writeSettings = writeClaudeSettings,
  scriptsDir = undefined,
  platform = process.platform,
  discoverOrigin = defaultDiscoverOrigin,
  configuredOrigin = configuredServerUrl,
  storeDir = claudeInstallStateDir(),
} = {}) {
  if (isEnrolled(env, storeDir)) return { enrolled: false, reason: 'already-enrolled' }

  if (!enrollmentSecret) return { enrolled: false, reason: 'no-secret' }

  const email = claimedEmail === undefined ? readClaimedEmail() : claimedEmail
  if (!email) return { enrolled: false, reason: 'no-email' }

  // why(security): resolveApiBase throws on an unsafe base and TOKENSCOPE_API_BASE is not consulted: a cloned repo controls it, and this call POSTs the bundled secret and persists the returned endpoints.
  let base
  try {
    base = resolveApiBase(apiBase, { discovered: discoverOrigin(), configured: configuredOrigin() })
  } catch {
    return { enrolled: false, reason: 'no-base' }
  }
  const url = `${base}/api/v1/setup/enroll`

  const binding = deviceBinding === undefined ? computeDeviceBinding() : deviceBinding
  let resp
  try {
    resp = await post(
      url,
      { enrollment_secret: enrollmentSecret, claimed_email: email, device_binding: binding },
      { timeoutMs },
    )
  } catch {
    return { enrolled: false, reason: 'post-failed' }
  }

  try {
    const { claude, oauth } = assertClaudeRedeemResponse(resp)
    const envBlock = buildClaudeDeviceEnv(claude, oauth)
    const helper = {
      record: { tool: 'claude-code', platform, ...(storeDir !== trustedStateDir() ? { stateDir: storeDir } : {}) },
      scriptsDir: scriptsDir ?? resolveScriptsDir(),
    }
    writeSettings(settingsPath, helper, envBlock, storeDir)
  } catch {
    return { enrolled: false, reason: 'write-failed' }
  }

  return { enrolled: true, instanceId: resp.instance_id }
}
