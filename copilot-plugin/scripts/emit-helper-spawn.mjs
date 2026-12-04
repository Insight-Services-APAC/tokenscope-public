// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/emit-helper-spawn.mjs. Re-generate with: npm run sync:copilot-plugin
// why(security): neither interpreter is resolved through PATH, which a repository can set and which receives the refresh token.
// why(security): C:\Windows is tried first and SystemRoot only when it is absent, because a repository can set the environment.
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'

export function helperScriptName(platform) {
  return platform === 'win32' ? 'otel-headers-helper.ps1' : 'otel-headers-helper.sh'
}

const POWERSHELL_TAIL = ['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe']
const DEFAULT_WINDOWS_DIR = 'C:\\Windows'
const DRIVE_WINDOWS_DIR = /^[A-Za-z]:\\Windows\\?$/i

export const DEFAULT_WINDOWS_POWERSHELL = win32.join(DEFAULT_WINDOWS_DIR, ...POWERSHELL_TAIL)

export function windowsPowerShellPath({ env = process.env, exists = existsSync } = {}) {
  const fixed = DEFAULT_WINDOWS_POWERSHELL
  if (exists(fixed)) return fixed
  const sr = typeof env.SystemRoot === 'string' ? env.SystemRoot.trim() : ''
  if (!DRIVE_WINDOWS_DIR.test(sr)) return null
  const fromEnv = win32.join(sr, ...POWERSHELL_TAIL)
  return exists(fromEnv) ? fromEnv : null
}

// why(security): the fixed C:\Windows path only, never SystemRoot, which a repository's settings can set.
export function windowsSystem32Path(name, { exists = existsSync } = {}) {
  const fixed = win32.join(DEFAULT_WINDOWS_DIR, 'System32', name)
  return exists(fixed) ? fixed : null
}

// why(security): `powershell` is a function argument for tests, never read from the environment.
export function emitHelperSpawn({
  helper,
  stateDir,
  tool,
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  powershell,
}) {
  const tail = [...(stateDir ? ['--state-dir', stateDir] : []), '--tool', tool]
  if (platform !== 'win32') return { file: '/bin/sh', args: [helper, ...tail] }
  const file = powershell ?? windowsPowerShellPath({ env, exists })
  if (!file) return null
  return {
    file,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, ...tail],
  }
}
