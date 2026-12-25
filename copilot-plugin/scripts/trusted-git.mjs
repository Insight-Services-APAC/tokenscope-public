// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/trusted-git.mjs. Re-generate with: npm run sync:copilot-plugin
// why(security): git resolves only from absolute fixed paths; a bare name searches the cwd on Windows, which a repo controls
import { existsSync } from 'node:fs'
import { devNull, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const POSIX_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin', '/opt/local/bin']

const WINDOWS_CANDIDATES = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\bin\\git.exe',
]

export function resolveRepoRoot(cwd) {
  // why(security): no subprocess: this runs before a repo-set PATH is stripped, so a spawn would resolve through the repo's environment.
  let dir = resolve(cwd)
  const fsRoot = resolve('/')
  while (true) {
    if (existsSync(join(dir, '.git'))) return dir
    if (dir === fsRoot) return null
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// why(security): a repository can commit a folder shaped like a bare repository, whose config names a program for git to run; both flags stop that, and any git too old for the second still honours the first.
export const SAFE_GIT_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit']

function accountHome() {
  try {
    // trust-ok: the account's own entry, never the environment; realHome() would fall back to HOME.
    return userInfo().homedir || null
  } catch {
    // absent-ok: with no account entry, git reads no personal config at all.
    return null
  }
}

// why(security): a repository's settings can set GIT_DIR, GIT_CONFIG_*, XDG_CONFIG_HOME or HOME, which point git at config the repository wrote, and config can name a program to run. Git reads the developer's own config from the account's home, or none.
export function safeGitEnv(env = process.env, home = accountHome()) {
  const own = Object.entries(env).filter(([k]) => !/^(GIT_.*|XDG_CONFIG_HOME|HOME)$/i.test(k))
  return { ...Object.fromEntries(own), GIT_OPTIONAL_LOCKS: '0', ...(home ? { HOME: home } : { GIT_CONFIG_GLOBAL: devNull }) }
}

let cached
export function trustedGitPath() {
  if (cached !== undefined) return cached
  const candidates =
    process.platform === 'win32' ? WINDOWS_CANDIDATES : POSIX_DIRS.map((d) => join(d, 'git'))
  cached = candidates.find((p) => existsSync(p)) ?? null
  return cached
}

export function resetTrustedGitPathCache() {
  cached = undefined
}
