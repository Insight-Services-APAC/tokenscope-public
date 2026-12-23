import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

const real = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return null
  }
}

function semver(v) {
  const m = typeof v === 'string' && /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
function newer(a, b) {
  if (!a) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

export function newerVersion(a, b) {
  const than = semver(b)
  return !!than && newer(semver(a), than)
}

export function staleInstall({ pluginRoot, configDir }) {
  const root = real(pluginRoot)
  const cache = real(join(configDir, 'plugins', 'cache'))
  if (!root || !cache || !root.startsWith(cache + sep)) return null

  let record
  try {
    record = JSON.parse(readFileSync(join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'))
  } catch {
    return null
  }
  const plugins = record && typeof record === 'object' ? record.plugins : null
  if (!plugins || typeof plugins !== 'object') return null

  const installed = []
  for (const [key, entries] of Object.entries(plugins)) {
    if (!key.startsWith('tokenscope@') || !Array.isArray(entries)) continue
    for (const e of entries) {
      const p = e && typeof e.installPath === 'string' ? real(e.installPath) : null
      if (p && existsSync(p)) installed.push({ path: p, version: typeof e.version === 'string' ? e.version : null })
    }
  }
  if (!installed.length || installed.some((i) => i.path === root)) return null

  let runningVersion
  try {
    runningVersion = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
  const run = semver(runningVersion)
  if (!run || !installed.every((i) => newer(semver(i.version), run))) return null
  return { running: root, runningVersion, installed }
}

export function staleInstallMessage(v) {
  const now = v.installed.map((i) => i.version).filter(Boolean)
  return (
    `[tokenscope] This session is running TokenScope ${v.runningVersion ?? 'from an older install'}` +
    `${now.length ? `, but ${now.join(', ')} is installed now` : ', but a different TokenScope install is active now'}. ` +
    'Setup was stopped before it changed anything, and your one-time code was not used. ' +
    'Quit and restart Claude Code, then run /tokenscope:setup again.'
  )
}
