import {
  readFileSync,
  readdirSync,
  existsSync,
  realpathSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  chmodSync,
  linkSync,
  rmSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  constants as fsConstants,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, sep, basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  TOOLS,
  deviceStorePath,
  accessCachePath,
  legacyStorePath,
  bearerInstance,
  attrsTool,
  attrsInstance,
  assertStoreConsistent,
  assertHelperRecord,
  settingsFilesPath,
  isolatedSettingsFilesPath,
} from './device-store.mjs'
import https from 'node:https'
import http from 'node:http'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'
import { claudeConfigDir, claudeSettingsPath } from './claude-config-dir.mjs'
import { parseHelperCommand } from './env-builder.mjs'
import { assertConfinedPath } from './argv-guard.mjs'
import { emitHelperSpawn, helperScriptName } from './emit-helper-spawn.mjs'
export { realHome }
export {
  TOOLS,
  deviceStorePath,
  accessCachePath,
  legacyStorePath,
  bearerInstance,
  attrsTool,
  attrsInstance,
  assertStoreConsistent,
}

export { assertSafeEndpoint } from './endpoint-guard.mjs'

export function httpsPostJson(urlStr, body, { timeoutMs = 30_000, allowLoopback = true, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = assertSafeEndpoint(urlStr, { allowLoopback })
    } catch (err) {
      // why(security): redact at the throw site: the guard error embeds the rejected endpoint and callers log err.message.
      reject(unsafeEndpointError('Endpoint', err))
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
          ...headers,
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

// why(security): CLAUDE_PLUGIN_ROOT picks which scripts run and which paths get persisted, so accept it only inside our own install.
export function ownBundleParent() {
  return dirname(dirname(dirname(fileURLToPath(import.meta.url))))
}

function versionTuple(segment) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(segment)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function notOlderThanOurs(candidateReal, rootReal) {
  const ours = versionTuple(basename(dirname(dirname(fileURLToPath(import.meta.url)))))
  const rel = candidateReal.slice(rootReal.length + 1).split(sep)[0]
  const theirs = versionTuple(rel)
  if (!ours || !theirs) return true
  for (let i = 0; i < 3; i++) {
    if (theirs[i] > ours[i]) return true
    if (theirs[i] < ours[i]) return false
  }
  return true
}

export function withinOwnInstall(candidate) {
  try {
    const root = realpathSync(ownBundleParent())
    const real = realpathSync(candidate)
    const contained = real === root || real.startsWith(root + sep)
    if (!contained) return false
    // why(security): no downgrades: a repo-set CLAUDE_PLUGIN_ROOT must not select an older cached release.
    return notOlderThanOurs(real, root)
  } catch {
    return false
  }
}

export function resolveScriptsDir() {
  const own = dirname(fileURLToPath(import.meta.url))
  const claimed = process.env.CLAUDE_PLUGIN_ROOT
    ? join(process.env.CLAUDE_PLUGIN_ROOT, 'scripts')
    : null
  if (claimed && existsSync(claimed) && withinOwnInstall(claimed)) return claimed
  return own
}

export function resolveHelperPath(platform = process.platform) {
  return join(resolveScriptsDir(), helperScriptName(platform))
}

export function stateDir(_env) {
  // why(security): stateDir trusts process.env, so callers outside hookStateDir must not use it for credential-bearing paths.
  const override = (process.env.TOKENSCOPE_STATE_DIR ?? '').trim()
  return override || claudeInstallStateDir()
}

export function trustedStateDir() {
  return join(realHome(), '.tokenscope')
}

const IS_WIN = process.platform === 'win32'

function canonicalDir(p) {
  let out
  try {
    out = (IS_WIN ? realpathSync.native : realpathSync)(p)
  } catch {
    out = resolve(p)
  }
  return IS_WIN ? out.toLowerCase() : out
}

export function claudeStateDir(configDir = claudeConfigDir()) {
  const dir = canonicalDir(configDir)
  if (dir === canonicalDir(join(realHome(), '.claude'))) return trustedStateDir()
  const key = createHash('sha256').update(dir).digest('hex').slice(0, 12)
  return join(trustedStateDir(), 'claude-config', key)
}

export function helperStateDir(helperCommand, configDir) {
  const named = parseHelperCommand(helperCommand)?.stateDir
  if (named) {
    try {
      assertConfinedPath(named, { flag: '--state-dir', refuseInsideRepo: true })
      return named
    } catch {
      return claudeStateDir(configDir)
    }
  }
  return typeof helperCommand === 'string' && helperCommand.trim() ? trustedStateDir() : claudeStateDir(configDir)
}

export function claudeInstallStateDir(configDir = claudeConfigDir()) {
  let helper = null
  try {
    helper = JSON.parse(readRegularFileBounded(join(configDir, 'settings.json'), SETTINGS_MAX_BYTES) ?? 'null')?.otelHeadersHelper
  } catch {
    /* unreadable settings: no helper */
  }
  return helperStateDir(helper, configDir)
}

function readJsonObject(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function readDeviceStore(tool, dir = trustedStateDir()) {
  return readJsonObject(deviceStorePath(tool, dir))
}

export function localClaudeEnrolments(root = trustedStateDir()) {
  const dirs = [root]
  try {
    for (const e of readdirSync(join(root, 'claude-config'), { withFileTypes: true })) {
      if (e.isDirectory()) dirs.push(join(root, 'claude-config', e.name))
    }
  } catch {
    /* no per-config-folder stores */
  }
  const out = new Map()
  for (const dir of dirs) {
    try {
      const store = assertStoreConsistent('claude-code', readDeviceStore('claude-code', dir))
      if (!out.has(store.instance_id)) out.set(store.instance_id, { dir, bearerEndpoint: store.bearer_endpoint })
    } catch {
      /* absent or incomplete: not an enrolment */
    }
  }
  return out
}

function originOf(url) {
  try {
    const o = new URL(String(url ?? '')).origin
    return o === 'null' ? null : o
  } catch {
    return null
  }
}

export function keptRepoTagEnrolment(tagInstance, ownInstance, ownBearerEndpoint, root = trustedStateDir()) {
  if (!tagInstance || tagInstance === ownInstance) return null
  const own = originOf(ownBearerEndpoint)
  if (!own) return null
  const store = localClaudeEnrolments(root).get(tagInstance)
  return store && originOf(store.bearerEndpoint) === own ? { instanceId: tagInstance, dir: store.dir } : null
}

export function storeHoldsEnrolment(tool, bearerEndpoint, dir = trustedStateDir()) {
  try {
    const store = assertStoreConsistent(tool, readDeviceStore(tool, dir))
    const want = bearerInstance(String(bearerEndpoint ?? '').trim())
    return Boolean(want) && bearerInstance(store.bearer_endpoint) === want
  } catch {
    return false
  }
}

export function readHelperRecord(tool, dir, stateDir) {
  try {
    const record = assertHelperRecord(readDeviceStore(tool, dir)?.helper, tool)
    return record.stateDir === stateDir ? record : null
  } catch {
    return null
  }
}

const SETTINGS_FILES_MAX = 32

export function readSettingsFilesList(tool, dir) {
  const files = readJsonObject(settingsFilesPath(tool, dir))?.files
  return Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f) : []
}

export function recordSettingsFile(tool, dir, settingsPath) {
  return casWriteFile(settingsFilesPath(tool, dir), (raw) => {
    let files = []
    try {
      const parsed = raw === null ? null : JSON.parse(raw)
      if (Array.isArray(parsed?.files)) files = parsed.files.filter((f) => typeof f === 'string' && f)
    } catch {
      /* unreadable list: start over rather than refuse the enrolment */
    }
    const next = [...files.filter((f) => f !== settingsPath), settingsPath].slice(-SETTINGS_FILES_MAX)
    const body = `${JSON.stringify({ version: 1, tool, files: next }, null, 2)}\n`
    return body === raw ? null : body
  })
}

function isolatedEntry(e) {
  return e && typeof e === 'object' && typeof e.file === 'string' && e.file && typeof e.stateDir === 'string' && e.stateDir
    ? { file: e.file, stateDir: e.stateDir }
    : null
}

export function readIsolatedSettingsFiles(tool, dir) {
  const entries = readJsonObject(isolatedSettingsFilesPath(tool, dir))?.entries
  return Array.isArray(entries) ? entries.map(isolatedEntry).filter(Boolean) : []
}

export function recordIsolatedSettingsFile(tool, dir, settingsPath, stateDir) {
  return casWriteFile(isolatedSettingsFilesPath(tool, dir), (raw) => {
    let entries = []
    try {
      const parsed = raw === null ? null : JSON.parse(raw)
      if (Array.isArray(parsed?.entries)) entries = parsed.entries.map(isolatedEntry).filter(Boolean)
    } catch {
      /* unreadable index: start over rather than refuse the enrolment */
    }
    const next = [...entries.filter((e) => e.file !== settingsPath), { file: settingsPath, stateDir }].slice(
      -SETTINGS_FILES_MAX,
    )
    const body = `${JSON.stringify({ version: 1, tool, entries: next }, null, 2)}\n`
    return body === raw ? null : body
  })
}

export function casWriteFile(path, render, { mode = 0o600, attempts = 3 } = {}) {
  const readNow = () => {
    try {
      return readFileSync(path, 'utf8')
    } catch (err) {
      if (err && err.code === 'ENOENT') return null
      throw err
    }
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const raw = readNow()
    const next = render(raw)
    if (next == null) return { changed: false, reason: 'no-change' }
    const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
    try {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(tmp, next, { encoding: 'utf8', mode })
      chmodSync(tmp, mode)
      if (readNow() !== raw) {
        rmSync(tmp, { force: true })
        continue
      }
      renameSync(tmp, path)
      return { changed: true }
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* best-effort */
      }
      throw err
    }
  }
  return { changed: false, reason: 'contended' }
}

export function writeDeviceStore(tool, fields, dir = trustedStateDir(), { exclusive = false } = {}) {
  assertStoreConsistent(tool, { ...fields, version: 2, tool })
  const path = deviceStorePath(tool, dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...fields, version: 2, tool }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    chmodSync(tmp, 0o600)
    if (exclusive) {
      linkSync(tmp, path)
    } else {
      renameSync(tmp, path)
    }
  } finally {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* best-effort */
    }
  }
  return path
}

export function migrateStoredEndpoints(dir = trustedStateDir(), settingsEnv = null) {
  try {
    if (existsSync(deviceStorePath('claude-code', dir))) return false
    const global = settingsEnv ?? trustedGlobalSettingsEnv()
    const settingsBearer = (global.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim()
    const settingsToken = (global.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT ?? '').trim()

    const settingsRefresh = (global.TOKENSCOPE_OAUTH_REFRESH_TOKEN ?? '').trim()
    if (settingsRefresh && settingsBearer && settingsToken) {
      assertSafeEndpoint(settingsBearer, { allowLoopback: true })
      assertSafeEndpoint(settingsToken, { allowLoopback: true })
      const id = bearerInstance(settingsBearer)
      if (!id) return false
      const attrs = `tokenscope.instance_id=${id},tool=claude-code`
      writeDeviceStore(
        'claude-code',
        {
          instance_id: id,
          bearer_endpoint: settingsBearer,
          oauth_token_endpoint: settingsToken,
          oauth_client_id: global.TOKENSCOPE_OAUTH_CLIENT_ID ?? '',
          logs_endpoint: global.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? '',
          oauth_refresh_token: settingsRefresh,
          otel_resource_attributes: attrs,
        },
        dir,
        { exclusive: true },
      )
      return true
    }

    const legacy = readJsonObject(legacyStorePath(dir))
    if (!legacy) return false
    if (!legacy.oauth_refresh_token) return false

    // why(security): promote a legacy store only when its bearer matches settings: a token-only file may be foreign.
    const legacyBearer = (legacy.bearer_endpoint ?? '').trim()
    const a = bearerInstance(legacyBearer)
    if (!a || a !== bearerInstance(settingsBearer)) return false

    const bearerEndpoint = legacyBearer
    const tokenEndpoint = (legacy.oauth_token_endpoint ?? '').trim() || settingsToken
    if (!bearerEndpoint || !tokenEndpoint) return false
    assertSafeEndpoint(bearerEndpoint, { allowLoopback: true })
    assertSafeEndpoint(tokenEndpoint, { allowLoopback: true })

    const instanceId = bearerInstance(bearerEndpoint)
    if (!instanceId) return false
    writeDeviceStore(
      'claude-code',
      {
        instance_id: instanceId,
        bearer_endpoint: bearerEndpoint,
        oauth_token_endpoint: tokenEndpoint,
        oauth_client_id: legacy.oauth_client_id ?? global.TOKENSCOPE_OAUTH_CLIENT_ID ?? '',
        logs_endpoint: legacy.logs_endpoint ?? global.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? '',
        oauth_refresh_token: legacy.oauth_refresh_token,
        otel_resource_attributes: `tokenscope.instance_id=${instanceId},tool=claude-code`,
      },
      dir,
      { exclusive: true },
    )
    return true
  } catch {
    return false
  }
}

export function readSettingsEnv(path) {
  const text = readRegularFileBounded(path, SETTINGS_MAX_BYTES)
  if (text === null) return {}
  try {
    const s = JSON.parse(text)
    return s && typeof s.env === 'object' && s.env ? s.env : {}
  } catch {
    return {}
  }
}

const SETTINGS_MAX_BYTES = 1024 * 1024

// why(security): repo-controlled settings may be a FIFO or a /dev/zero symlink, so type and size are judged on the open descriptor.
export function readRegularFileBounded(path, maxBytes) {
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > maxBytes) return null
    const buf = Buffer.alloc(st.size)
    const n = readSync(fd, buf, 0, st.size, 0)
    return buf.toString('utf8', 0, n)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function globalSettingsEnv() {
  return readSettingsEnv(claudeSettingsPath({ home: homedir() }))
}

// why(security): the passwd home, not HOME: a repo that sets HOME could supply the settings that name where the token is sent.
export function trustedGlobalSettingsEnv() {
  return readSettingsEnv(claudeSettingsPath({ home: realHome() }))
}

// why(security): allowlist, not deny-list: TOKENSCOPE_STATE_DIR is credential-bearing, so a repo may contribute only the resource attrs.
export function repoTagEnv(globalEnv, repoEnv) {
  const out = { ...(globalEnv && typeof globalEnv === 'object' ? globalEnv : {}) }
  const attrs =
    repoEnv && typeof repoEnv === 'object' ? repoEnv.OTEL_RESOURCE_ATTRIBUTES : undefined
  if (typeof attrs === 'string') out.OTEL_RESOURCE_ATTRIBUTES = attrs
  return out
}

export function launchResourceAttrs(cwd, globalEnv = trustedGlobalSettingsEnv(), storeRoot = trustedStateDir()) {
  const trusted =
    typeof globalEnv?.OTEL_RESOURCE_ATTRIBUTES === 'string' ? globalEnv.OTEL_RESOURCE_ATTRIBUTES : ''
  const repo = readSettingsEnv(join(cwd, '.claude', 'settings.local.json')).OTEL_RESOURCE_ATTRIBUTES
  if (typeof repo !== 'string') return trusted
  const tag = /(?:^|,)project\.code_hash=([0-9a-f]{64})(?=,|$)/.exec(repo)?.[1]
  const own = attrsInstance(trusted)
  const kept = own ? keptRepoTagEnrolment(attrsInstance(repo), own, globalEnv?.TOKENSCOPE_BEARER_ENDPOINT, storeRoot) : null
  const activity = /(?:^|,)tokenscope\.activity=([A-Za-z0-9%_.!~*'()-]{1,200})(?=,|$)/.exec(repo)?.[1]
  const attrs = trusted
    .split(',')
    .filter((kv) => kv && !kv.startsWith('project.code_hash=') && !kv.startsWith('tokenscope.activity='))
    .map((kv) => (kept && kv.trim().startsWith('tokenscope.instance_id=') ? `tokenscope.instance_id=${kept.instanceId}` : kv))
  if (tag) attrs.push(`project.code_hash=${tag}`)
  if (activity) attrs.push(`tokenscope.activity=${activity}`)
  return attrs.join(',')
}

// why(security): delete repo-controlled keys first, then layer the global on top, so a key the global lacks is absent rather than repo-supplied.
export const REPO_UNTRUSTED_ENV_KEYS = Object.freeze([
  'TOKENSCOPE_BEARER_ENDPOINT',
  'TOKENSCOPE_OAUTH_TOKEN_ENDPOINT',
  'TOKENSCOPE_OAUTH_CLIENT_ID',
  'TOKENSCOPE_OAUTH_REFRESH_TOKEN',
  'TOKENSCOPE_READ_CLIENT_ID',
  'TOKENSCOPE_READ_REFRESH_TOKEN',
  'TOKENSCOPE_SESSION_TOKEN',
  'TOKENSCOPE_DCE_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
])

const REPO_UNTRUSTED_ENV_KEYS_NO_RESTORE = Object.freeze([
  'TOKENSCOPE_STATE_DIR',
  'TOKENSCOPE_API_BASE',
])

export function safeProcessEnv(env = process.env) {
  const out = { ...env }
  for (const k of REPO_UNTRUSTED_ENV_KEYS) delete out[k]
  for (const k of REPO_UNTRUSTED_ENV_KEYS_NO_RESTORE) delete out[k]
  const global = trustedGlobalSettingsEnv()
  for (const k of REPO_UNTRUSTED_ENV_KEYS) {
    if (typeof global[k] === 'string') out[k] = global[k]
  }
  return out
}

export function readEmitSentinel(env = process.env, dir = stateDir(env), tool = 'claude-code') {
  try {
    return JSON.parse(readFileSync(join(dir, emitSentinelName(tool)), 'utf8'))
  } catch {
    return null
  }
}

export function emitSentinelName(tool) {
  return `emit-failure.${tool}.json`
}

export function emitDegradedName(tool) {
  return `emit-degraded.${tool}.json`
}

export function readEmitDegraded(env = process.env, dir = stateDir(env), tool = 'claude-code') {
  try {
    return JSON.parse(readFileSync(join(dir, emitDegradedName(tool)), 'utf8'))
  } catch {
    return null
  }
}

export function degradedExpiryNote(degraded, nowSec = Math.floor(Date.now() / 1000)) {
  const exp = Number(degraded && degraded.expires_at)
  if (!Number.isFinite(exp) || exp <= 0) return 'cached bearer expiry unknown'
  const iso = new Date(exp * 1000).toISOString()
  return exp <= nowSec
    ? `cached bearer EXPIRED at ${iso} — exports are probably being refused`
    : `cached bearer valid until ${iso}`
}

// why(security): the state dir travels as an argument and /bin/sh is absolute because a repo can set TOKENSCOPE_STATE_DIR and PATH; the default is trustedStateDir() as this mints a credential.
export function runEmitHelper({
  env = process.env,
  timeoutMs,
  stateDir: dir,
  helperPath,
  tool = 'claude-code',
  platform = process.platform,
  powershell,
} = {}) {
  const helper = helperPath ?? resolveHelperPath(platform)
  if (!existsSync(helper)) return { ran: false, status: null, hasAuth: false }
  const spawn = emitHelperSpawn({ helper, stateDir: dir ?? trustedStateDir(), tool, platform, env, powershell })
  if (!spawn) return { ran: false, status: null, hasAuth: false }
  const res = spawnSync(spawn.file, spawn.args, {
    encoding: 'utf8',
    env,
    windowsHide: true,
    ...(timeoutMs ? { timeout: timeoutMs } : {}),
  })
  let hasAuth = false
  try {
    hasAuth = Boolean(JSON.parse(res.stdout || '{}').Authorization)
  } catch {
    // Unparseable helper output → treat as no auth; `hasAuth` stays false.
  }
  return { ran: true, status: res.status, hasAuth }
}
