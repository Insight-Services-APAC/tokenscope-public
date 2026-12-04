// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/trusted-git.mjs. Re-generate with: npm run sync:copilot-plugin
// why(security): git resolves only from absolute fixed paths; a bare name searches the cwd on Windows, which a repo controls
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const POSIX_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin', '/opt/local/bin']

const WINDOWS_CANDIDATES = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\bin\\git.exe',
]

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
