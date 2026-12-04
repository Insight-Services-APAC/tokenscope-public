// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/argv-guard.mjs. Re-generate with: npm run sync:copilot-plugin
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { assertSafeEndpoint, isLoopbackHostname, unsafeEndpointError } from './endpoint-guard.mjs'
import { realHome } from './real-home.mjs'

const IS_WIN = process.platform === 'win32'
const realpathFs = IS_WIN ? realpathSync.native : realpathSync
const foldPath = (p) => (IS_WIN ? p.toLowerCase() : p)

function argvError(message, reason) {
  const err = new Error(message)
  err.reason = reason
  return err
}

function safeToken(token) {
  return String(token)
    .slice(0, 40)
    .replace(/[^A-Za-z0-9._=/:-]/g, '?')
}

export function flagValue(argv, i, flag, { allowLeadingDash = false } = {}) {
  const v = argv[i]
  if (typeof v !== 'string' || v === '') {
    throw argvError(`${safeToken(flag)} requires a value`, 'missing-value')
  }
  if (!allowLeadingDash && v.startsWith('--')) {
    throw argvError(`${safeToken(flag)} requires a value (got another flag)`, 'missing-value')
  }
  return v
}

export function assertKnownFlag(token) {
  if (typeof token === 'string' && token.startsWith('--')) {
    throw argvError(`unknown flag: ${safeToken(token)}`, 'unknown-flag')
  }
}

const MAX_PATH_DEPTH = 64

function realpathForWrite(p) {
  const tail = []
  let dir = p
  for (let i = 0; i <= MAX_PATH_DEPTH; i++) {
    try {
      const real = realpathFs(dir)
      return tail.length ? join(real, ...tail) : real
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err
      if (existsAsEntry(dir)) throw err
      const parent = dirname(dir)
      if (parent === dir) throw err
      tail.unshift(basename(dir))
      dir = parent
    }
  }
  throw new Error('path is too deep to resolve')
}

function existsAsEntry(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

// why(security): path flags name a durable-credential or shell-rc write target; compare real paths so a symlinked component cannot escape the home
function insideGitWorkTree(startDir, stopAt) {
  let stop
  try {
    stop = realpathSync(resolve(stopAt))
  } catch {
    stop = resolve(stopAt)
  }
  let cur = resolve(startDir)
  while (cur.startsWith(stop + sep)) {
    if (existsSync(join(cur, '.git'))) return true
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

export function assertConfinedPath(
  value,
  { flag, roots = [realHome()], allowedBasenames, refuseInsideRepo = false } = {},
) {
  const resolved = resolve(value)
  let real
  try {
    real = realpathForWrite(resolved)
  } catch {
    throw argvError(
      `${safeToken(flag)} could not be resolved to a real path inside your home directory (${roots[0]})`,
      'unresolvable-path',
    )
  }
  const inside = roots
    .filter((r) => typeof r === 'string' && r)
    .map((r) => {
      try {
        return realpathFs(resolve(r))
      } catch {
        return resolve(r)
      }
    })
    .some((root) => foldPath(real) === foldPath(root) || foldPath(real).startsWith(foldPath(root + sep)))
  if (!inside) {
    throw argvError(
      `${safeToken(flag)} must name a path inside your home directory (${roots[0]}), and must not be a symlink out of it`,
      'outside-home',
    )
  }
  if (allowedBasenames && !allowedBasenames.includes(basename(real))) {
    throw argvError(
      `${safeToken(flag)} must name one of: ${allowedBasenames.join(', ')}`,
      'unexpected-filename',
    )
  }
  if (refuseInsideRepo) {
    const startDir = allowedBasenames ? dirname(real) : real
    for (const root of roots.filter((r) => typeof r === 'string' && r)) {
      if (insideGitWorkTree(startDir, root)) {
        throw argvError(
          `${safeToken(flag)} must not name a path inside a git repository — it receives a durable credential, and a repository publishes what is written into it`,
          'inside-repository',
        )
      }
    }
  }
  return real
}

function originOf(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return new URL(value.trim()).origin
  } catch {
    return null
  }
}

// why(security): --api-base must match an origin the human configured or a loopback host; compared on URL origin so userinfo and homoglyph forms fail
export function assertAllowedApiBase(value, { allowed = [], flag = '--api-base' } = {}) {
  let parsed
  try {
    parsed = assertSafeEndpoint(String(value ?? '').trim(), { allowLoopback: true })
  } catch (err) {
    throw unsafeEndpointError(flag, err)
  }
  if (parsed.username || parsed.password) {
    throw argvError(`${safeToken(flag)} must not carry userinfo`, 'userinfo')
  }
  const loopback = isLoopbackHostname(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(loopback && parsed.protocol === 'http:')) {
    throw argvError(`${safeToken(flag)} must be https (or http on loopback)`, 'insecure-scheme')
  }
  if (loopback) return parsed.origin
  const allowedOrigins = new Set(allowed.map(originOf).filter(Boolean))
  if (!allowedOrigins.has(parsed.origin)) {
    throw argvError(
      `${safeToken(flag)} is not an origin this device recognises`,
      'origin-not-allowed',
    )
  }
  return parsed.origin
}

export function acceptApiBaseArg(
  value,
  { allowed = [], flag = '--api-base', warn = (m) => process.stderr.write(`${m}\n`) } = {},
) {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    return assertAllowedApiBase(value, { allowed, flag })
  } catch (err) {
    warn(
      `[tokenscope] WARN: ignoring ${safeToken(flag)} (${err.reason ?? 'invalid'}) — it does not name ` +
        'loopback, the packaged deployment, your configured TokenScope server URL, or the TokenScope MCP ' +
        'server registered in your own client config. Resolving the redeem host from local configuration ' +
        'instead. If this deployment really is yours, set it as the plugin\'s server URL (Claude Code: ' +
        '/plugin, tokenscope, Configure) or register it with your CLI (e.g. `copilot mcp add`).',
    )
    return null
  }
}
