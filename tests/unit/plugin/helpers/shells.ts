import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const WIN = process.platform === 'win32'

export function resolvePwsh(name = process.env.TOKENSCOPE_PWSH || 'pwsh'): string | null {
  if (isAbsolute(name)) return existsSync(name) ? name : null
  if (WIN) {
    const r = spawnSync('where.exe', [name], { encoding: 'utf8' })
    const first = r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) : undefined
    if (first && isAbsolute(first)) return first
    if (/^powershell(\.exe)?$/i.test(name)) {
      const fixed = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      if (existsSync(fixed)) return fixed
    }
    return null
  }
  const r = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', name], { encoding: 'utf8' })
  const out = r.status === 0 ? r.stdout.trim() : ''
  return out && isAbsolute(out) ? out : null
}

export function resolvePosixShell(shell: 'sh' | 'bash'): string | null {
  const path = WIN
    ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', `${shell}.exe`)
    : `/bin/${shell}`
  return existsSync(path) ? path : null
}

export function childEnv(extra: Record<string, string>): Record<string, string> {
  if (!WIN) return { ...extra }
  const lowered = new Set(Object.keys(extra).map((k) => k.toLowerCase()))
  const base: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !lowered.has(k.toLowerCase())) base[k] = v
  }
  return { ...base, ...extra }
}
