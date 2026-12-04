import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMainModule } from './is-main.mjs'
import { trustedStateDir } from './plugin-runtime.mjs'
import { claudeConfigDir } from './claude-config-dir.mjs'

export const KEYCHAIN_SERVICE = 'Claude Code-credentials'

export const MCP_AUTH_CACHE = 'mcp-auth.json'
export const MCP_AUTH_STAMP = 'mcp-auth-poll.stamp'
export const MCP_AUTH_TTL_MS = 60 * 1000

function keychainCredentials() {
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return JSON.parse(out)
  } catch {
    return null
  }
}

function fileCredentials() {
  try {
    // homedir-ok: the file Claude Code itself reads, through the same HOME.
    return JSON.parse(readFileSync(join(claudeConfigDir({ home: homedir() }), '.credentials.json'), 'utf8'))
  } catch {
    return null
  }
}

export function readClaudeCredentials({
  platform = process.platform,
  readKeychain = keychainCredentials,
  readFile = fileCredentials,
} = {}) {
  if (platform === 'darwin') {
    const fromKeychain = readKeychain()
    return fromKeychain && typeof fromKeychain === 'object' ? fromKeychain : null
  }
  return readFile()
}

export function isMcpAuthed(creds) {
  const mcp = creds && typeof creds === 'object' ? creds.mcpOAuth : null
  if (!mcp || typeof mcp !== 'object') return false
  return Object.keys(mcp).some(
    (k) => k === 'plugin:tokenscope:tokenscope' || k.startsWith('plugin:tokenscope:tokenscope|'),
  )
}

export function probeMcpAuth(opts) {
  try {
    return isMcpAuthed(readClaudeCredentials(opts))
  } catch {
    return false
  }
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function readMcpAuthCache(dir = trustedStateDir()) {
  const c = readJson(join(dir, MCP_AUTH_CACHE))
  return c && typeof c.authed === 'boolean' && typeof c.checkedAt === 'string' ? c : null
}

export function writeMcpAuthCache(authed, dir = trustedStateDir(), now = new Date()) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, MCP_AUTH_CACHE), `${JSON.stringify({ authed: Boolean(authed), checkedAt: now.toISOString() })}\n`, {
    mode: 0o600,
  })
}

export function mcpAuthRefreshDue(cache, stampAt, now = Date.now()) {
  const fresh = (ts) => {
    const t = ts ? Date.parse(ts) : NaN
    return Number.isFinite(t) && now >= t && now - t < MCP_AUTH_TTL_MS
  }
  if (cache && fresh(cache.checkedAt)) return false
  return !fresh(stampAt)
}

// why(security): the refresh starts with an empty env so nothing a repository sets reaches the process that reads the Keychain
export function mcpAuthRefreshSpawn(scriptPath) {
  return { file: process.execPath, args: [scriptPath, '--refresh-cache'], options: { detached: true, stdio: 'ignore', env: {} } }
}

export function readMcpAuthStamp(dir = trustedStateDir()) {
  return readJson(join(dir, MCP_AUTH_STAMP))?.at ?? null
}

if (isMainModule(import.meta.url) && process.argv.includes('--refresh-cache')) {
  try {
    writeMcpAuthCache(probeMcpAuth())
  } catch {
    /* best-effort: the next render retries after the throttle */
  }
}
