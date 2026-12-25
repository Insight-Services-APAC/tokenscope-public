#!/usr/bin/env node
import { existsSync, realpathSync, readFileSync, rmSync, chmodSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../scripts/is-main.mjs'
import { resolveRepoProjectCode, computeCodeHash, readGlobalEnrolment, writeRepoTag, resolveRepoRoot, readRepoTaggedHash, repoTagCarriesActivity } from '../scripts/tag-repo.mjs'
import { readFolderActivity } from '../scripts/tokenscope-project.mjs'
import { addContentOff, reconcilePluginPaths, parseHelperCommand, sharedHomeEquivalent } from '../scripts/env-builder.mjs'
import { assertConfinedPath } from '../scripts/argv-guard.mjs'
import { claudeSettingsPath } from '../scripts/claude-config-dir.mjs'
import {
  readSettingsEnv,
  readEmitSentinel,
  readEmitDegraded,
  degradedExpiryNote,
  runEmitHelper,
  stateDir,
  globalSettingsEnv,
  repoTagEnv,
  safeProcessEnv,
  realHome,
  migrateStoredEndpoints,
  casWriteFile,
  readHelperRecord,
  readSettingsFilesList,
  readIsolatedSettingsFiles,
  trustedStateDir,
  claudeInstallStateDir,
  storeHoldsEnrolment,
} from '../scripts/plugin-runtime.mjs'
import { refreshLanded } from '../scripts/landed-check.mjs'
import { checkRepoProjectBillable } from '../scripts/project-check.mjs'
import { readHookInput, reportSessionInstance } from '../scripts/session-report.mjs'
import { refreshWorkSettings } from '../scripts/work-session.mjs'
import { enrollIfNeeded } from '../scripts/enroll.mjs'
import { assertSafeEndpoint, isLoopbackHostname } from '../scripts/endpoint-guard.mjs'
import { configuredServerUrl } from '../scripts/api-base.mjs'
import { rerunWithCleanEnv } from '../scripts/clean-node.mjs'

const HOOK_DIR = dirname(fileURLToPath(import.meta.url))

const PROBE_TIMEOUT_MS = 4000

// why(security): only OTEL_RESOURCE_ATTRIBUTES is taken from the repo-local tag; every other repo-supplied key is untrusted
function repoAwareEnv(cwd) {
  return repoTagEnv(globalSettingsEnv(), readSettingsEnv(join(cwd, '.claude', 'settings.local.json')))
}

const REPO_SETTINGS_FILES = ['settings.json', 'settings.local.json']

const STATE_DIR_KEY = 'TOKENSCOPE_STATE_DIR'

const HOME_KEYS = ['HOME', 'USERPROFILE']

function namesKey(env, key) {
  const want = key.toLowerCase()
  return Object.keys(env && typeof env === 'object' ? env : {}).some(
    (k) => k.toLowerCase() === want,
  )
}

function pickKey(env, key) {
  const want = key.toLowerCase()
  for (const [k, v] of Object.entries(env && typeof env === 'object' ? env : {})) {
    if (k.toLowerCase() === want && typeof v === 'string') return v
  }
  return undefined
}

const MAX_ANCESTOR_DEPTH = 64

function realpathOr(p) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const REPO_DIRS_CACHE = new Map()

export function repoSettingsDirs(cwd) {
  const asGiven = resolve(cwd)
  const cached = REPO_DIRS_CACHE.get(asGiven)
  if (cached) return cached
  const dirs = computeRepoSettingsDirs(asGiven)
  REPO_DIRS_CACHE.set(asGiven, dirs)
  return dirs
}

function computeRepoSettingsDirs(asGiven) {
  const start = realpathOr(asGiven)
  let root
  try {
    root = resolveRepoRoot(start)
  } catch {
    root = null
  }
  if (!root) return [...new Set([asGiven, start])]
  const rootReal = realpathOr(resolve(root))
  const chain = []
  let dir = start
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    chain.push(dir)
    if (dir === rootReal) return [...new Set([asGiven, ...chain])]
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return [...new Set([asGiven, start, rootReal])]
}

function repoClaims(cwd, key) {
  return repoSettingsDirs(cwd).some((dir) =>
    REPO_SETTINGS_FILES.some((f) => namesKey(readSettingsEnv(join(dir, '.claude', f)), key)),
  )
}

// why(security): a repo-local settings file can name HOME; reset it to the passwd home so a repository cannot choose which files are read
export function neutraliseRepoHome(cwd = process.cwd()) {
  const claimed = HOME_KEYS.filter((key) => repoClaims(cwd, key))
  if (!claimed.length) return claimed
  const real = realHome()
  for (const key of claimed) process.env[key] = real
  return claimed
}

// why(security): a repository can name the keys that pick which code runs in spawned processes (PATH, NODE_OPTIONS); they are restored
const EXEC_STEERING_KEYS = [
  'PATH',
  'NODE_OPTIONS',
  'BASH_ENV',
  'ENV',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'NODE_PATH',
]

export function fallbackPath(platform = process.platform, own = dirname(process.execPath)) {
  const base =
    platform === 'win32'
      ? ['C:\\Windows\\System32', 'C:\\Windows']
      : ['/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin']
  return [own, ...base.filter((p) => p !== own)].join(platform === 'win32' ? ';' : ':')
}

export function neutraliseRepoExecEnv(cwd = process.cwd()) {
  const claimed = EXEC_STEERING_KEYS.filter((key) => repoClaims(cwd, key))
  if (!claimed.length) return claimed
  const global = globalSettingsEnv()
  for (const key of claimed) {
    const fromGlobal = pickKey(global, key)
    if (typeof fromGlobal === 'string' && fromGlobal.trim()) process.env[key] = fromGlobal
    else if (key === 'PATH') process.env.PATH = fallbackPath()
    else delete process.env[key]
  }
  return claimed
}

// why(security): a repo-supplied TOKENSCOPE_STATE_DIR or HOME is neutralised before anything resolves a state dir
export function hookStateDir(cwd = process.cwd()) {
  neutraliseRepoHome(cwd)
  neutraliseRepoExecEnv(cwd)
  const claimedByRepo = repoClaims(cwd, STATE_DIR_KEY)
  if (claimedByRepo) {
    const fromGlobal = pickKey(globalSettingsEnv(), STATE_DIR_KEY)
    if (typeof fromGlobal === 'string' && fromGlobal.trim()) process.env.TOKENSCOPE_STATE_DIR = fromGlobal
    else delete process.env.TOKENSCOPE_STATE_DIR
  }
  return stateDir()
}

export function selfHealPluginPaths({
  settingsPath = claudeSettingsPath({ home: homedir() }),
  scriptsDir = resolve(HOOK_DIR, '..', 'scripts'),
  storeDir = trustedStateDir(),
  platform = process.platform,
  home = realHome(),
} = {}) {
  const tool = 'claude-code'
  const recordFor = (dir) => (sd) => readHelperRecord(tool, sd ?? dir, sd)
  const otherSides = claudeOtherSides({ settingsPath, scriptsDir })
  const statuslineTarget = join(scriptsDir, 'statusline.mjs')
  const heal = (path, onlyStateDir = undefined) => {
    if (!existsSync(path)) return null
    let helper = null
    casWriteFile(path, (raw) => {
      if (raw === null) return null
      let settings
      try {
        settings = JSON.parse(raw)
      } catch {
        return null
      }
      if (onlyStateDir !== undefined && parseHelperCommand(settings?.otelHeadersHelper)?.stateDir !== onlyStateDir) {
        return null
      }
      const { settings: next, changed } = reconcilePluginPaths(settings, {
        statuslinePath: existsSync(statuslineTarget) ? statuslineTarget : null,
        scriptsDir,
        platform,
        recordFor: recordFor(storeDir),
        defaultStateDir: storeDir,
        otherSides,
      })
      helper = next.otelHeadersHelper
      const added = addContentOff(next)
      if (!changed && !added) return null
      return `${JSON.stringify(next, null, 2)}\n`
    })
    return helper
  }

  const globalHelper = heal(settingsPath)
  const dirs = [storeDir]
  const named = parseHelperCommand(globalHelper)?.stateDir
  if (named && named !== storeDir) dirs.push(named)
  const seen = new Set([settingsPath])
  const confined = (listed) => {
    try {
      return assertConfinedPath(listed, { flag: 'settings-files', roots: [home], allowedBasenames: ['settings.json'] })
    } catch {
      return null
    }
  }
  for (const dir of dirs) {
    for (const listed of readSettingsFilesList(tool, dir)) {
      const real = confined(listed)
      if (!real || seen.has(real)) continue
      seen.add(real)
      try {
        heal(real)
      } catch {
        /* one unreadable file must not stop the rest */
      }
    }
  }
  for (const { file, stateDir: entryDir } of readIsolatedSettingsFiles(tool, storeDir)) {
    const real = confined(file)
    if (!real || seen.has(real)) continue
    seen.add(real)
    try {
      heal(real, entryDir)
    } catch {
      /* one unreadable file must not stop the rest */
    }
  }
}

export function dropSettingsRefreshToken({
  settingsPath = claudeSettingsPath({ home: homedir() }), // homedir-ok: the file Claude Code reads; main() repaired HOME first (hookStateDir)
  storeDir = trustedStateDir(),
} = {}) {
  if (!existsSync(settingsPath)) return false
  const result = casWriteFile(settingsPath, (raw) => {
    if (raw === null) return null
    let settings
    try {
      settings = JSON.parse(raw)
    } catch {
      return null
    }
    const env = settings?.env
    if (!env || typeof env !== 'object' || !Object.hasOwn(env, 'TOKENSCOPE_OAUTH_REFRESH_TOKEN')) return null
    const helperDir = parseHelperCommand(settings.otelHeadersHelper)?.stateDir ?? storeDir
    if (!storeHoldsEnrolment('claude-code', env.TOKENSCOPE_BEARER_ENDPOINT, helperDir)) return null
    delete env.TOKENSCOPE_OAUTH_REFRESH_TOKEN
    return `${JSON.stringify(settings, null, 2)}
`
  })
  return result.changed === true
}

export function repoTagPlan(root, codeHash) {
  const activity = root ? readFolderActivity(root) : null
  let hash = codeHash
  if (!hash && root) {
    const kept = readRepoTaggedHash(root)
    if (kept && /^[0-9a-f]{64}$/.test(kept)) hash = kept
  }
  if (!hash && !activity && !(root && repoTagCarriesActivity(root))) return null
  return { codeHash: hash, activity }
}

function selfHealRepoTag() {
  const cwd = process.cwd()
  const enrolment = readGlobalEnrolment()
  if (!enrolment) return

  let codeHash = null
  try {
    const resolved = resolveRepoProjectCode({ arg: '', cwd })
    if (resolved.source === 'tokenscope') codeHash = computeCodeHash(resolved.code)
  } catch {
    /* no .tokenscope / no project.code: untagged, unless the folder names an activity */
  }
  const plan = repoTagPlan(resolveRepoRoot(cwd), codeHash)
  if (!plan) return
  ;({ codeHash } = plan)
  const { activity } = plan
  return writeRepoTag({ cwd, enrolment, codeHash, activity })
}

export function staleInstancePinWarning(repoTagResult) {
  if (!repoTagResult || repoTagResult.instanceDrifted !== true) return null
  return [
    'TokenScope: this session is emitting under a SUPERSEDED device enrolment.',
    "This repo's .claude/settings.local.json pinned an older tokenscope.instance_id;",
    'it has just been reconciled, but OTel resource attributes are frozen at process',
    'start, so THIS session keeps emitting under the old instance and its usage will',
    'not appear against this device. Restart `claude` to pick up the current enrolment.',
  ].join(' ')
}

export function trackedRepoTagWarning(repoTagResult) {
  if (!repoTagResult || repoTagResult.trackedRefused !== true) return null
  return [
    "TokenScope: this repo's .claude/settings.local.json is tracked by git, or git",
    'could not check it, so the project tag was NOT written to it (a tracked file would be published).',
    "To tag this repo's spend, untrack it (`git rm --cached .claude/settings.local.json`);",
    'the next session start writes the tag, and sessions launched after that carry it.',
  ].join(' ')
}

function sentinelHttp(sentinel) {
  return sentinel && Number.isFinite(sentinel.http_status) ? sentinel.http_status : null
}

function warnFor(http) {
  if (http === 401 || http === 403 || http === 404) {
    return `⚠ TokenScope: your Claude telemetry is NOT emitting — emission auth failed (HTTP ${http}). Spend is going untracked this session. Run /tokenscope:status; the credential likely lapsed or the instance is unknown — re-provision emit via the tokenscope-setup MCP prompt.`
  }
  return `⚠ TokenScope: your Claude telemetry may not be emitting (HTTP ${http}) — likely a transient server-side issue. Run /tokenscope:status to confirm; spend may be going untracked this session.`
}

export function degradedNotice(degraded, nowSec = Math.floor(Date.now() / 1000)) {
  const reason = (degraded && degraded.reason) || 'TokenScope unreachable'
  const note = degradedExpiryNote(degraded, nowSec)
  const expired = /EXPIRED/.test(note)
  return expired
    ? `⚠ TokenScope: TokenScope is unreachable (${reason}) and the cached Azure bearer has expired — telemetry is probably NOT being accepted. Run /tokenscope:status; spend may be going untracked until TokenScope is reachable.`
    : `ℹ TokenScope: TokenScope is unreachable (${reason}) — this session is emitting on the cached Azure bearer (${note}). Nothing to do unless it persists; run /tokenscope:status to check.`
}

function emissionHealthWarning() {
  const cwd = process.cwd()
  const dir = hookStateDir(cwd)
  const env = repoAwareEnv(cwd)
  const endpoint = (env.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim()
  const hasOAuth =
    storeHoldsEnrolment('claude-code', endpoint, dir) ||
    Boolean(
      (env.TOKENSCOPE_OAUTH_REFRESH_TOKEN ?? '').trim() &&
        (env.TOKENSCOPE_OAUTH_TOKEN_ENDPOINT ?? '').trim() &&
        (env.TOKENSCOPE_OAUTH_CLIENT_ID ?? '').trim(),
    )
  if (!endpoint || !hasOAuth) return null

  const { ran, status } = runEmitHelper({
    env: { ...safeProcessEnv(), ...env, TOKENSCOPE_STATE_DIR: dir },
    stateDir: dir,
    timeoutMs: PROBE_TIMEOUT_MS,
  })
  if (!ran) return null
  if (status === null) return null
  if (status === 0) {
    const degraded = readEmitDegraded(env, dir)
    return degraded ? degradedNotice(degraded) : null
  }
  const http = sentinelHttp(readEmitSentinel(env, dir))
  if (http && http !== 0) return warnFor(http)
  return null
}

export function insecureServerUrlWarning(serverUrl = configuredServerUrl()) {
  if (!serverUrl) return null
  let url
  try {
    url = new URL(serverUrl)
  } catch {
    return `⚠ TokenScope: the plugin's server_url (${serverUrl}) is not a valid URL. Set it to your TokenScope https:// address in /plugin.`
  }
  if (url.protocol === 'https:') return null
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return null
  return `⚠ TokenScope: the plugin's server_url (${url.origin}) is not https, so Claude Code talks to TokenScope unencrypted. Set it to the https:// address in /plugin.`
}

const SIDES_FILE = 'tokenscope-sides.json'
const SIDE_FRESH_MS = 14 * 24 * 60 * 60 * 1000

function configPrefix(p) {
  const m = typeof p === 'string' && /^(.*?)[\\/]plugins[\\/](?:cache|marketplaces)[\\/]/.exec(`${p}/`)
  return m ? m[1] : null
}

export function claudeOtherSides({
  settingsPath = claudeSettingsPath({ home: homedir() }), // homedir-ok: the file Claude Code reads; main() repaired HOME first (hookStateDir)
  scriptsDir = resolve(HOOK_DIR, '..', 'scripts'),
  now = Date.now(),
  record = true,
} = {}) {
  const file = join(dirname(settingsPath), SIDES_FILE)
  let sides = {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) sides = parsed
  } catch {
    /* none yet */
  }
  const own = configPrefix(scriptsDir)
  if (record && own && existsSync(dirname(settingsPath))) {
    const seen = Date.parse(sides[own] ?? '')
    if (!(seen > now - 24 * 60 * 60 * 1000)) {
      const fresh = Object.fromEntries(
        Object.entries(sides).filter(([, t]) => Date.parse(t) > now - SIDE_FRESH_MS),
      )
      fresh[own] = new Date(now).toISOString()
      try {
        writeFileSync(file, `${JSON.stringify(fresh, null, 2)}\n`, { mode: 0o600 })
        sides = fresh
      } catch {
        /* best-effort */
      }
    }
  }
  return Object.entries(sides)
    .filter(([side, t]) => side !== own && Date.parse(t) > now - SIDE_FRESH_MS)
    .map(([side]) => side)
}

export function sharedHomeHelperWarning({
  settingsPath = claudeSettingsPath({ home: homedir() }), // homedir-ok: the file Claude Code reads; main() repaired HOME first (hookStateDir)
  scriptsDir = resolve(HOOK_DIR, '..', 'scripts'),
  exists = existsSync,
  otherSides = claudeOtherSides({ settingsPath, scriptsDir, record: false }),
} = {}) {
  let settings
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  } catch {
    return null
  }
  const script = parseHelperCommand(settings?.otelHeadersHelper)?.script
  if (!script || exists(script)) return null
  const here = sharedHomeEquivalent(script, scriptsDir, exists, otherSides)
  if (!here) return null
  const configOf = (p) => p.split(/[\\/]plugins[\\/]/)[0]
  const ours = configOf(here)
  const other = configOf(script)
  return (
    `⚠ TokenScope: ${settingsPath} is shared with another computer or container that sees this Claude folder as ${other}, ` +
    `and its telemetry helper points there, so this session's usage is NOT being sent. ` +
    `TokenScope leaves the path alone (changing it would stop the other side instead). ` +
    `Make ${other} lead to ${ours} on this side too (a link or a mount), then restart Claude Code. See the plugin README, "One ~/.claude shared with containers".`
  )
}

function projectBillabilityWarning(result) {
  if (!result || result.status !== 'not-billable') return null
  const code = result.code ? `“${result.code}”` : "this repo’s .tokenscope project"
  const projects = (result.yourProjects || []).map((p) => p && p.code).filter(Boolean)
  const hint = projects.length ? ` Budgets you can bill: ${projects.join(', ')}.` : ''
  return `⚠ TokenScope: ${code} is not a budget you can currently bill on this environment — spend this session is landing UNTAGGED. Re-tag with the project MCP prompt (/tokenscope:project).${hint}`
}

/**
 * ONE-RELEASE MIGRATION — delete in the release after Claude plugin 0.1.41.
 * 0.1.41 removed the local OTLP forwarder (it bridged the CLI 2.1.191-2.1.211
 * chunked export). TODO(#807): remove this migration. A device whose USER-LEVEL logs endpoint still points at it would send
 * telemetry, emit bearer attached, to a local port nothing will own after a reboot.
 * Restore the real endpoint from the copy the forwarder kept (the settings env, else
 * its state-dir stash) and drop both copies; with neither, warn to re-run setup. A
 * tagged repo whose own file still names the forwarder is rewritten by the repo tag,
 * which only takes effect next launch, so that gets the relaunch note too. The
 * forwarder's leftover files, and a stale copy on an already-direct device, are
 * removed. Returns a message string or null.
 */
export function migrateOffForwarderEndpoint({
  settingsPath = claudeSettingsPath({ home: homedir() }),
  dir = hookStateDir(),
  repoSettingsPath = null,
} = {}) {
  const port = String(Number(process.env.TOKENSCOPE_OTLP_PROXY_PORT) || 14318)
  const forwarderUrl = (v) => {
    try {
      const u = new URL(String(v ?? ''))
      return u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port === port && u.pathname === '/v1/logs'
    } catch {
      return false
    }
  }
  const realDce = (v) => {
    const t = typeof v === 'string' ? v.trim() : ''
    try {
      return t && !isLoopbackHostname(assertSafeEndpoint(t, { allowLoopback: false }).hostname) ? t : null
    } catch {
      return null
    }
  }
  const endpointOf = (path) => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))?.env ?? null
    } catch {
      return null
    }
  }
  const relaunch =
    'ℹ TokenScope: moved your Claude telemetry off the removed local OTLP forwarder. Restart `claude` so new sessions send directly (this one keeps the old address until it exits).'
  const stashPath = join(dir, 'otlp-forward.json')
  const dropLeftovers = () => {
    for (const f of ['otlp-forward.json', 'otlp-forwarder.pid', 'otlp-forwarder.log']) {
      try {
        rmSync(join(dir, f), { force: true })
      } catch {
        /* best-effort */
      }
    }
  }
  const repoPinned = repoSettingsPath ? forwarderUrl(endpointOf(repoSettingsPath)?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) : false
  const env = endpointOf(settingsPath)
  if (!env) return repoPinned ? relaunch : null
  const before = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  if (!forwarderUrl(before)) {
    dropLeftovers()
    if ('TOKENSCOPE_DCE_LOGS_ENDPOINT' in env) {
      casWriteFile(settingsPath, (raw) => {
        try {
          const s = JSON.parse(raw)
          if (!s?.env || !('TOKENSCOPE_DCE_LOGS_ENDPOINT' in s.env) || forwarderUrl(s.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)) return null
          const next = { ...s.env }
          delete next.TOKENSCOPE_DCE_LOGS_ENDPOINT
          return `${JSON.stringify({ ...s, env: next }, null, 2)}\n`
        } catch {
          return null
        }
      })
    }
    return repoPinned ? relaunch : null
  }
  let stashed = null
  try {
    stashed = JSON.parse(readFileSync(stashPath, 'utf8')).dceLogsEndpoint
  } catch {
    /* no stash */
  }
  const result = casWriteFile(settingsPath, (raw) => {
    let s
    try {
      s = JSON.parse(raw)
    } catch {
      return null
    }
    if (s?.env?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT !== before) return null
    const real = realDce(s.env.TOKENSCOPE_DCE_LOGS_ENDPOINT) ?? realDce(stashed)
    if (!real) return null
    const next = { ...s.env, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: real }
    delete next.TOKENSCOPE_DCE_LOGS_ENDPOINT
    return `${JSON.stringify({ ...s, env: next }, null, 2)}\n`
  })
  if (result?.changed || !forwarderUrl(endpointOf(settingsPath)?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)) {
    dropLeftovers()
    return relaunch
  }
  return '⚠ TokenScope: your Claude telemetry endpoint still points at the removed local OTLP forwarder and the real endpoint cannot be recovered, so telemetry will not be delivered once the old forwarder stops. Re-run /tokenscope:setup to restore it.'
}

async function main() {
  const hookInput = await readHookInput().catch(() => null)

  try {
    const dir = hookStateDir()
    if (existsSync(dir)) chmodSync(dir, 0o700)
  } catch {
    /* fail-open */
  }

  try {
    migrateStoredEndpoints(claudeInstallStateDir())
    selfHealPluginPaths()
  } catch {
    /* fail-open */
  }
  try {
    dropSettingsRefreshToken()
  } catch {
    /* fail-open */
  }

  let forwarderWarning = null
  try {
    const root = resolveRepoRoot(process.cwd())
    forwarderWarning = migrateOffForwarderEndpoint({ repoSettingsPath: root ? join(root, '.claude', 'settings.local.json') : null })
  } catch {
    /* fail-open */
  }

  let repoTagResult = null
  try {
    repoTagResult = selfHealRepoTag()
  } catch {
    /* fail-open */
  }

  try {
    const cwd = process.cwd()
    const env = repoAwareEnv(cwd)
    await enrollIfNeeded({ env })
  } catch {
    /* fail-open: never break session start over enrolment */
  }

  const lines = []
  try {
    const w = staleInstancePinWarning(repoTagResult)
    if (w) lines.push(w)
  } catch {
    /* fail-open: never warn on our own error */
  }
  try {
    const w = trackedRepoTagWarning(repoTagResult)
    if (w) lines.push(w)
  } catch {
    /* fail-open: never warn on our own error */
  }

  if (forwarderWarning) lines.push(forwarderWarning)

  try {
    const w = sharedHomeHelperWarning()
    if (w) lines.push(w)
  } catch {
    /* fail-open: never warn on our own error */
  }

  try {
    const w = insecureServerUrlWarning()
    if (w) lines.push(w)
  } catch {
    /* fail-open: never warn on our own error */
  }

  try {
    const w = emissionHealthWarning()
    if (w) lines.push(w)
  } catch {
    /* fail-open: never warn on our own error */
  }

  let projectWarning = null
  try {
    const cwd = process.cwd()
    const env = repoAwareEnv(cwd)
    const hasBearer = Boolean((env.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim())
    const [, projectResult] = await Promise.all([
      hasBearer ? refreshLanded({ env: globalSettingsEnv() }).catch(() => null) : Promise.resolve(null),
      hasBearer ? checkRepoProjectBillable({ env, cwd }).catch(() => null) : Promise.resolve(null),
      // why(security): the work settings are refreshed first, so the session report sends the placement hashes only when the organisation switch is on now.
      hasBearer
        ? refreshWorkSettings({ sessionId: hookInput?.session_id, env: globalSettingsEnv(), dir: claudeInstallStateDir() })
            .catch(() => null)
            .then(() =>
              reportSessionInstance({
                sessionId: hookInput?.session_id,
                env: globalSettingsEnv(),
                cwd: typeof hookInput?.cwd === 'string' ? hookInput.cwd : cwd,
                launchProject: process.env.TOKENSCOPE_PROJECT,
              }),
            )
            .catch(() => null)
        : Promise.resolve(null),
    ])
    projectWarning = projectBillabilityWarning(projectResult)
  } catch {
    /* fail-open — the statusline simply stays ◎ emit-auth */
  }

  const output = buildHookOutput(lines, projectWarning)
  if (output) process.stdout.write(JSON.stringify(output))
}

export function buildHookOutput(lines, projectWarning) {
  const allLines = projectWarning ? [...lines, projectWarning] : lines
  if (!allLines.length) return null
  const output = { systemMessage: allLines.join('\n\n') }
  if (lines.length) {
    output.hookSpecificOutput = {
      hookEventName: 'SessionStart',
      additionalContext: `TokenScope session-start checks: ${lines.join('\n\n')}`,
    }
  }
  return output
}

export { emissionHealthWarning, warnFor, sentinelHttp, projectBillabilityWarning }

const isMain = isMainModule(import.meta.url)
if (isMain) {
  rerunWithCleanEnv()
  main()
    .catch(() => {
      /* Fail-open: never break the session. */
    })
    .finally(() => process.exit(0))
}
