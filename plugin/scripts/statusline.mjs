#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './is-main.mjs'
import { spawn } from 'node:child_process'
import {
  MCP_AUTH_STAMP,
  mcpAuthRefreshDue,
  mcpAuthRefreshSpawn,
  probeMcpAuth,
  readMcpAuthCache,
  readMcpAuthStamp,
} from './claude-credentials.mjs'
import {
  attrsInstance,
  claudeInstallStateDir,
  keptRepoTagEnrolment,
  readEmitDegraded,
  readEmitSentinel,
  readSettingsEnv,
  trustedGlobalSettingsEnv,
  trustedStateDir,
} from './plugin-runtime.mjs'
import { resolveRepoRoot, resolveRepoProjectCode } from './tag-repo.mjs'
import { readFolderActivity } from './tokenscope-project.mjs'
import { readSessionActivity } from './session-activity.mjs'

const C = {
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
  reset: '\x1b[0m',
}

export const DEAD_EXPORT_MS = 90 * 60 * 1000

export const LANDED_LAG_MS = 24 * 60 * 60 * 1000

export const NEVER_LANDED_GRACE_MS = 2 * 60 * 60 * 1000

export function classifyLanding(cache, instanceId, now = Date.now()) {
  if (!cache || typeof cache !== 'object' || cache.ok !== true) return 'unknown'
  if (instanceId && cache.instanceId && cache.instanceId !== instanceId) return 'unknown'
  if (cache.revoked === true) return 'revoked'

  const emission = parseTs(cache.lastEmission)
  const bearer = parseTs(cache.lastBearer)

  if (bearer !== null && now - bearer <= DEAD_EXPORT_MS) {
    if (emission === null) {
      const enrolled = parseTs(cache.tsStart)
      if (enrolled !== null && bearer - enrolled > NEVER_LANDED_GRACE_MS) return 'dead'
      return 'unknown'
    }
    if (bearer - emission > LANDED_LAG_MS) return 'dead'
    return 'landed'
  }

  return emission !== null ? 'landed' : 'unknown'
}

function parseTs(v) {
  if (!v || typeof v !== 'string') return null
  let iso = v.includes('T') ? v : v.replace(' ', 'T')
  iso = iso.replace(/([+-]\d{2})$/, '$1:00')
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(iso)) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

export function formatStatusLine({
  configured,
  emitting,
  mcpAuthed,
  landing = 'unknown',
  sessionId,
  envLabel = null,
  color = true,
  degraded = false,
  project = null,
  activity = null,
}) {
  const paint = (c, s) => (color ? `${c}${s}${C.reset}` : s)
  if (!configured) return paint(C.dim, 'TokenScope · not configured')
  const sid = sessionId ? ` ${paint(C.dim, `#${String(sessionId).slice(0, 8)}`)}` : ''
  const tag = envLabel ? ` ${paint(C.dim, `(${envLabel})`)}` : ''
  const what = [project, activity]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => ` · ${v.replace(/[^\P{Cc}\x80-\x9f]/gu, '').trim()}`)
    .join('')
  const line = (c, label) => `${paint(c, `TokenScope ${label}`)}${what}${sid}${tag}`
  if (!emitting) return line(C.red, '✗ emit-auth failing')
  if (degraded) return line(C.yellow, '⚠ emit-auth degraded')
  if (landing === 'revoked') return line(C.red, '✗ enrolment revoked')
  if (landing === 'dead') return line(C.red, '✗ not landing')
  if (landing === 'landed')
    return mcpAuthed ? line(C.green, '✓ landed') : line(C.yellow, '⚠ landed · emit-only')
  if (!mcpAuthed) return line(C.yellow, '⚠ emit-only')
  return line(C.cyan, '◎ emit-auth')
}

export function emitEnvLabel(env) {
  const hostOf = (u) => {
    try {
      return new URL((u || '').trim()).host.toLowerCase()
    } catch {
      return ''
    }
  }
  const bearer = hostOf(env?.TOKENSCOPE_BEARER_ENDPOINT)
  const otlp = hostOf(env?.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT)
  if (!bearer && !otlp) return null
  const m = `${bearer} ${otlp}`.match(/\btokenscope-(dev|sandbox|staging|production|prod)\b/)
  if (m) {
    const name = m[1] === 'production' ? 'prod' : m[1]
    return name.charAt(0).toUpperCase() + name.slice(1)
  }
  const isLocal = (h) => /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(h)
  if (isLocal(bearer) || isLocal(otlp)) return 'Local'
  return bearer || otlp
}

function readStdinJson() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    return {}
  }
}

function isConfigured(env) {
  const attrs = env?.OTEL_RESOURCE_ATTRIBUTES
  return typeof attrs === 'string' && attrs.includes('tokenscope.instance_id')
}

function isMcpAuthed() {
  if (process.platform !== 'darwin') return probeMcpAuth()
  const dir = trustedStateDir()
  const cache = readMcpAuthCache(dir)
  maybeSpawnMcpAuthRefresh(dir, cache)
  return cache?.authed === true
}

function maybeSpawnMcpAuthRefresh(dir, cache) {
  try {
    if (!mcpAuthRefreshDue(cache, readMcpAuthStamp(dir))) return
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, MCP_AUTH_STAMP), `${JSON.stringify({ at: new Date().toISOString() })}\n`, { mode: 0o600 })
    } catch {
      /* stamp is best-effort; a failed write just means the throttle can't engage */
    }
    const script = join(dirname(fileURLToPath(import.meta.url)), 'claude-credentials.mjs')
    const { file, args, options } = mcpAuthRefreshSpawn(script)
    const child = spawn(file, args, options)
    child.on('error', () => {})
    child.unref()
  } catch {
    /* never let a refresh attempt break the render */
  }
}

function instanceIdOf(env) {
  return (env?.OTEL_RESOURCE_ATTRIBUTES || '').match(/tokenscope\.instance_id=([^,]+)/)?.[1] || null
}

export function readLandedCache(dir = claudeInstallStateDir()) {
  for (const name of ['last-landed.claude-code.json', 'last-landed.json']) {
    try {
      return JSON.parse(readFileSync(join(dir, name), 'utf8'))
    } catch {
      /* try the next name */
    }
  }
  return null
}

export function sessionLanding(
  env,
  cwd = process.cwd(),
  { now = Date.now(), ownDir = claudeInstallStateDir(), storeRoot = trustedStateDir() } = {},
) {
  const own = instanceIdOf(env)
  const repoRoot = resolveRepoRoot(cwd)
  const tagInstance = repoRoot
    ? attrsInstance(readSettingsEnv(join(repoRoot, '.claude', 'settings.local.json')).OTEL_RESOURCE_ATTRIBUTES)
    : ''
  if (!tagInstance || tagInstance === own) {
    const cache = readLandedCache(ownDir)
    return { landing: classifyLanding(cache, own, now), cache, tagged: false }
  }
  const kept = keptRepoTagEnrolment(tagInstance, own, env?.TOKENSCOPE_BEARER_ENDPOINT, storeRoot)
  if (!kept) return { landing: 'unknown', cache: readLandedCache(ownDir), tagged: false }
  const cache = readLandedCache(kept.dir)
  const checked = parseTs(cache?.checkedAt)
  const fresh = checked !== null && now - checked <= NEVER_LANDED_GRACE_MS
  return { landing: fresh ? classifyLanding(cache, kept.instanceId, now) : 'unknown', cache, tagged: true }
}

export const POLL_INTERVAL_MS = 5 * 60 * 1000

function readPollStamp() {
  try {
    return JSON.parse(readFileSync(join(claudeInstallStateDir(), 'landed-poll.stamp'), 'utf8'))?.at ?? null
  } catch {
    return null
  }
}

export function landedRefreshDue(cache, now = Date.now(), stampAt = readPollStamp()) {
  const freshEnough = (ts) => {
    const t = ts ? Date.parse(ts) : NaN
    return Number.isFinite(t) && now - t < POLL_INTERVAL_MS
  }
  if (cache && freshEnough(cache.checkedAt)) return false
  return !freshEnough(stampAt)
}

function maybeSpawnLandedRefresh(env, cache) {
  try {
    if (!landedRefreshDue(cache)) return
    // why(security): claudeInstallStateDir(), not stateDir(): a repo-set TOKENSCOPE_STATE_DIR could pre-seed the delivery cache and suppress the refresh.
    const dir = claudeInstallStateDir()
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'landed-poll.stamp'),
        `${JSON.stringify({ at: new Date().toISOString() })}\n`,
        {
          mode: 0o600,
        },
      )
    } catch {
      /* stamp is best-effort; a failed write just means the throttle can't engage */
    }
    const script = join(dirname(fileURLToPath(import.meta.url)), 'landed-check.mjs')
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ...env },
      detached: true,
      stdio: 'ignore',
    })
    child.on('error', () => {})
    child.unref()
  } catch {
    /* never let a refresh attempt break the render */
  }
}

export function sessionWork(sessionId, cwd, stateDir = claudeInstallStateDir()) {
  const out = { project: null, activity: null }
  try {
    const set = sessionId ? readSessionActivity(sessionId, stateDir) : null
    let code = null
    try {
      code = resolveRepoProjectCode({ arg: '', cwd }).code
    } catch {
      /* untagged repo */
    }
    const root = resolveRepoRoot(cwd)
    out.project = set?.project ?? code ?? null
    out.activity = set?.activity ?? (root ? readFolderActivity(root) : null)
  } catch {
    /* never break the render */
  }
  return out
}

function main() {
  let out = ''
  try {
    const input = readStdinJson()
    // why(security): trusted read: this env names the endpoint the access token is posted to.
    const env = trustedGlobalSettingsEnv()
    const configured = isConfigured(env)
    let landing = 'unknown'
    if (configured) {
      const s = sessionLanding(env)
      landing = s.landing
      if (!s.tagged && (env.TOKENSCOPE_BEARER_ENDPOINT ?? '').trim()) maybeSpawnLandedRefresh(env, s.cache)
    }
    out = formatStatusLine({
      configured,
      // why(security): claudeInstallStateDir() so a repo-set TOKENSCOPE_STATE_DIR cannot point the sentinel read at an empty directory.
      emitting: configured && !readEmitSentinel(process.env, claudeInstallStateDir()),
      degraded: configured && Boolean(readEmitDegraded(process.env, claudeInstallStateDir())),
      mcpAuthed: isMcpAuthed(),
      landing,
      sessionId: input.session_id ?? null,
      envLabel: configured ? emitEnvLabel(env) : null,
      ...sessionWork(input.session_id ?? null, process.cwd()),
    })
  } catch {
    // Never break the UI — `out` stays '' from the initializer.
  }
  process.stdout.write(out)
}

if (isMainModule(import.meta.url)) {
  main()
}
