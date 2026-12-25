// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/claude-config-dir.mjs. Re-generate with: npm run sync:copilot-plugin
// why(security): CLAUDE_CONFIG_DIR can come from a repository's env, so it is honoured only when absolute, inside the passwd home, outside any git work tree and unnamed by project settings
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { assertConfinedPath } from './argv-guard.mjs'
import { realHome } from './real-home.mjs'

export const CONFIG_DIR_VAR = 'CLAUDE_CONFIG_DIR'

const SETTINGS_MAX_BYTES = 1024 * 1024

function readEnvBlock(path) {
  let fd
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
  } catch (err) {
    return err && err.code === 'ENOENT' ? {} : null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > SETTINGS_MAX_BYTES) return null
    const buf = Buffer.alloc(st.size)
    readSync(fd, buf, 0, st.size, 0)
    const s = JSON.parse(buf.toString('utf8'))
    if (!s || typeof s !== 'object') return null
    return typeof s.env === 'object' && s.env ? s.env : {}
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function canonical(p) {
  const tail = []
  let cur = resolve(p)
  for (let i = 0; i < 64; i++) {
    try {
      return join(realpathSync(cur), ...tail)
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolve(p)
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]/, ''))
      cur = parent
    }
  }
  return resolve(p)
}

export function projectSetsEnvKey(key, cwd = process.cwd(), { userFiles = [], readEnv = readEnvBlock } = {}) {
  const mine = new Set(userFiles.flatMap((f) => [resolve(f), canonical(f)]))
  for (let dir = canonical(cwd); ; dir = dirname(dir)) {
    for (const f of ['settings.json', 'settings.local.json']) {
      const path = join(dir, '.claude', f)
      if (mine.has(path) || mine.has(canonical(path))) continue
      const env = readEnv(path)
      // why(security): Windows environment names ignore case.
      if (env === null || Object.keys(env).some((k) => k.toLowerCase() === key.toLowerCase())) return true
    }
    if (dirname(dir) === dir) return false
  }
}

export function resolveClaudeConfigDir({
  env = process.env,
  cwd = process.cwd(),
  home = realHome(),
  trustedHome = realHome(),
  readEnv = readEnvBlock,
} = {}) {
  const fallback = (refused) => ({ dir: join(home, '.claude'), source: 'default', refused })
  const raw = typeof env[CONFIG_DIR_VAR] === 'string' ? env[CONFIG_DIR_VAR].trim() : ''
  if (!raw) return fallback(null)
  const refuse = (reason) => fallback({ reason, value: raw.slice(0, 200) })
  if (!isAbsolute(raw)) return refuse('not-absolute')
  const userFiles = [join(trustedHome, '.claude', 'settings.json')]
  if (projectSetsEnvKey(CONFIG_DIR_VAR, cwd, { userFiles, readEnv })) return refuse('set-by-project')
  let real
  try {
    real = assertConfinedPath(raw, { flag: CONFIG_DIR_VAR, roots: [trustedHome], refuseInsideRepo: true })
  } catch (err) {
    return refuse(err?.reason || 'outside-home')
  }
  let homeReal
  try {
    homeReal = assertConfinedPath(trustedHome, { flag: 'home', roots: [trustedHome] })
  } catch {
    homeReal = resolve(trustedHome)
  }
  if (real === homeReal) return refuse('is-home')
  let st = null
  try {
    st = statSync(real)
  } catch {
    /* absent */
  }
  if (st && !st.isDirectory()) return refuse('not-a-directory')
  return { dir: real, source: 'env', refused: null }
}

export function claudeConfigDir(opts) {
  return resolveClaudeConfigDir(opts).dir
}

export function claudeSettingsPath(opts) {
  return join(claudeConfigDir(opts), 'settings.json')
}
