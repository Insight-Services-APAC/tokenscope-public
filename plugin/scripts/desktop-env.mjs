// why(provider): Desktop launches claude with its own OTEL_RESOURCE_ATTRIBUTES and merges an inherited value into it, so the labels go in the login environment.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { windowsSystem32Path } from './emit-helper-spawn.mjs'
import { readSettingsEnv } from './plugin-runtime.mjs'
import { realHome } from './real-home.mjs'
import { claudeSettingsPath, projectSetsEnvKey } from './claude-config-dir.mjs'

export const DESKTOP_ENV_VAR = 'OTEL_RESOURCE_ATTRIBUTES'
export const LAUNCH_AGENT_LABEL = 'com.tokenscope.desktop-otel-env'

export const DESKTOP_ENTRYPOINT = 'claude-desktop'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isDesktopSession(env = process.env) {
  return String(env.CLAUDE_CODE_ENTRYPOINT ?? '').trim() === DESKTOP_ENTRYPOINT
}

export function isNearDesktopSession(env = process.env) {
  const e = String(env.CLAUDE_CODE_ENTRYPOINT ?? '').trim()
  return e !== DESKTOP_ENTRYPOINT && e.startsWith(DESKTOP_ENTRYPOINT)
}

// why(security): a project settings file must not switch the Desktop step on in a CLI session; only the user's own settings are trusted.
export function projectSetsEntrypoint(cwd = process.cwd(), { home = realHome(), readEnv = readSettingsEnv } = {}) {
  const userFiles = [join(home, '.claude', 'settings.json'), claudeSettingsPath({ home, trustedHome: home, cwd })]
  return projectSetsEnvKey('CLAUDE_CODE_ENTRYPOINT', cwd, { userFiles, readEnv })
}

export function isTrustedDesktopSession(env = process.env, cwd = process.cwd(), opts) {
  return isDesktopSession(env) && !projectSetsEntrypoint(cwd, opts)
}

export function desktopAttrsValue(instanceId) {
  return typeof instanceId === 'string' && UUID.test(instanceId)
    ? `tokenscope.instance_id=${instanceId.toLowerCase()},tool=claude-code`
    : null
}

const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

export function mergeDesktopAttrs(existing, instanceId) {
  const ours = desktopAttrsValue(instanceId)
  if (!ours) return null
  const kept = []
  for (const seg of String(existing ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const eq = seg.indexOf('=')
    if (eq <= 0) return null
    const key = seg.slice(0, eq).trim()
    if (key !== 'tokenscope.instance_id' && key !== 'tool') kept.push(seg)
  }
  return [...kept, ours].join(',')
}

export function launchAgentPlist(value) {
  const v = String(value).replace(/[&<>"']/g, (c) => XML[c])
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/launchctl</string>
    <string>setenv</string>
    <string>${DESKTOP_ENV_VAR}</string>
    <string>${v}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`
}

const run = (file, args) => execFileSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, encoding: 'utf8' })

// why(security): use the passwd home, not XDG_CONFIG_HOME, which a repository can set.
export function linuxEnvFilePath(home = realHome()) {
  return join(home, '.config', 'environment.d', '90-tokenscope.conf')
}

// why(provider): environment.d expands ${VAR:+${VAR},}, so the assignment appends to the login's existing value instead of replacing it.
const LINUX_APPEND_PREFIX = `\${${DESKTOP_ENV_VAR}:+\${${DESKTOP_ENV_VAR}},}`

export function parseLinuxEnvFile(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*OTEL_RESOURCE_ATTRIBUTES=(.*)$/)
    if (!m) continue
    const v = m[1].trim()
    const ours = v.startsWith(LINUX_APPEND_PREFIX) ? v.slice(LINUX_APPEND_PREFIX.length) : v
    return ours || null
  }
  return null
}

export function linuxEnvFileText(labels) {
  return [
    '# Written by TokenScope setup (/tokenscope:setup in the Claude app). It labels',
    '# Claude app sessions with this device so their usage is linked to you.',
    '# Read at login; remove this file to stop. Rewritten by the next setup.',
    `${DESKTOP_ENV_VAR}=${LINUX_APPEND_PREFIX}${labels}`,
    '',
  ].join('\n')
}

function readLinuxEnvFile(home, read = readFileSync) {
  try {
    return parseLinuxEnvFile(read(linuxEnvFilePath(home), 'utf8'))
  } catch {
    return null
  }
}

export function applyDesktopEnv(
  instanceId,
  {
    platform = process.platform,
    home = realHome(),
    exec = run,
    write = writeFileSync,
    mkdir = mkdirSync,
    system32 = windowsSystem32Path,
    current = () => readDesktopEnv({ platform, exec, system32 }),
  } = {},
) {
  const labels = desktopAttrsValue(instanceId)
  if (!labels) return { applied: false, reason: 'no-instance' }
  if (platform === 'linux') {
    try {
      const file = linuxEnvFilePath(home)
      mkdir(join(home, '.config', 'environment.d'), { recursive: true })
      write(file, linuxEnvFileText(labels), { mode: 0o644 })
      return { applied: true, how: 'environment.d', file }
    } catch (err) {
      return { applied: false, reason: `failed: ${err.message}` }
    }
  }
  if (platform !== 'darwin' && platform !== 'win32') return { applied: false, reason: 'unsupported-platform' }
  const value = mergeDesktopAttrs(current(), instanceId)
  if (!value) return { applied: false, reason: `your login ${DESKTOP_ENV_VAR} is not key=value pairs; left unchanged` }
  try {
    if (platform === 'darwin') {
      const dir = join(home, 'Library', 'LaunchAgents')
      mkdir(dir, { recursive: true })
      write(join(dir, `${LAUNCH_AGENT_LABEL}.plist`), launchAgentPlist(value), { mode: 0o644 })
      exec('/bin/launchctl', ['setenv', DESKTOP_ENV_VAR, value])
      return { applied: true, how: 'launchctl' }
    }
    if (platform === 'win32') {
      const setx = system32('setx.exe')
      if (!setx) return { applied: false, reason: 'C:\\Windows\\System32\\setx.exe not found' }
      exec(setx, [DESKTOP_ENV_VAR, value])
      return { applied: true, how: 'setx' }
    }
    return { applied: false, reason: 'unsupported-platform' }
  } catch (err) {
    return { applied: false, reason: `failed: ${err.message}` }
  }
}

export function readDesktopEnv({
  platform = process.platform,
  exec = run,
  system32 = windowsSystem32Path,
  home = realHome(),
  read = readFileSync,
} = {}) {
  if (platform === 'linux') return readLinuxEnvFile(home, read)
  try {
    if (platform === 'darwin') return exec('/bin/launchctl', ['getenv', DESKTOP_ENV_VAR]).trim() || null
    if (platform === 'win32') {
      const reg = system32('reg.exe')
      if (!reg) return null
      const out = exec(reg, [
        'query',
        'HKCU\\Environment',
        '/v',
        DESKTOP_ENV_VAR,
      ])
      return out.match(/REG_(?:EXPAND_)?SZ\s+(.+)$/m)?.[1].trim() || null
    }
  } catch {
    /* unset, or the tool is unavailable */
  }
  return null
}

function instanceIds(value) {
  return [...String(value ?? '').matchAll(/(?:^|,)\s*tokenscope\.instance_id=([^,]+)/g)].map((m) => m[1].trim().toLowerCase())
}

function carriesInstance(value, instanceId) {
  const ids = instanceIds(value)
  const want = String(instanceId ?? '').toLowerCase()
  return Boolean(want) && ids.length > 0 && ids.every((id) => id === want)
}

export function desktopEnvVerdict(loginValue, instanceId, sessionValue = undefined) {
  if (sessionValue !== undefined && carriesInstance(sessionValue, instanceId)) return 'ok'
  if (sessionValue !== undefined && instanceId && instanceIds(sessionValue).includes(String(instanceId).toLowerCase())) {
    return 'duplicate'
  }
  if (!loginValue) return 'missing'
  if (!carriesInstance(loginValue, instanceId)) return 'mismatch'
  return sessionValue === undefined ? 'ok' : 'next-login'
}

export function desktopRestartAdvice(platform = process.platform) {
  return platform === 'linux'
    ? 'log out of your computer and back in, then open the Claude app'
    : 'quit the Claude app completely and open it again'
}

// why(security): extract only OTEL_RESOURCE_ATTRIBUTES from the session's claude process; the rest of its environ holds credentials and is never kept.
export function sessionDesktopAttrs({
  platform = process.platform,
  pid = process.pid,
  readProc = (p, file) => readFileSync(`/proc/${p}/${file}`),
  maxDepth = 12,
} = {}) {
  if (platform !== 'linux') return undefined
  try {
    let cur = pid
    for (let i = 0; i < maxDepth && cur > 1; i++) {
      const status = readProc(cur, 'status').toString('utf8')
      const name = status.match(/^Name:\s*(.+)$/m)?.[1].trim()
      if (name === 'claude') {
        const environ = readProc(cur, 'environ')
        const prefix = `${DESKTOP_ENV_VAR}=`
        for (const entry of environ.toString('utf8').split('\0')) {
          if (entry.startsWith(prefix)) return entry.slice(prefix.length)
        }
        return ''
      }
      const ppid = Number(status.match(/^PPid:\s*(\d+)$/m)?.[1])
      if (!Number.isInteger(ppid) || ppid <= 0 || ppid === cur) return undefined
      cur = ppid
    }
  } catch {
    /* /proc unavailable or not ours to read */
  }
  return undefined
}
