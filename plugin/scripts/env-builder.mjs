import { existsSync } from 'node:fs'
import { dirname, join, posix, win32 } from 'node:path'
import { assertHelperRecord } from './device-store.mjs'
import { helperScriptName, windowsPowerShellPath, DEFAULT_WINDOWS_POWERSHELL } from './emit-helper-spawn.mjs'

export { helperScriptName }

const pathFor = (platform) => (platform === 'win32' ? win32 : posix)

const CONTROL = /[^\P{Cc}\x80-\x9f]/u

// why(security): the command string is run by sh or cmd.exe, so quote for that shell and refuse anything it would still expand.
function quoteSh(value, { always = false } = {}) {
  if (CONTROL.test(value)) throw new Error('helper command value has a control character')
  if (!always && /^[A-Za-z0-9_./:@%+,=-]+$/.test(value)) return value
  return `"${value.replace(/["\\$`]/g, '\\$&')}"`
}

function quoteCmd(value, { always = false } = {}) {
  if (CONTROL.test(value)) throw new Error('helper command value has a control character')
  // why(security): refuse rather than escape: cmd.exe expands %VAR% even inside double quotes and has no escape that works there.
  if (/["%]/.test(value)) throw new Error('helper command value has a character cmd.exe would rewrite')
  if (!always && /^[A-Za-z0-9_.\\/:@+,=-]+$/.test(value)) return value
  return `"${value.replace(/(\\+)$/, '$1$1')}"`
}

// why(security): the Windows interpreter is an absolute path: cmd.exe searches the repository before PATH and a repo can set PATH, so a bare powershell.exe would receive the refresh token.
export function buildHelperCommand(record, { scriptsDir, powershell } = {}) {
  const { tool, platform, stateDir } = assertHelperRecord(record)
  const p = pathFor(platform)
  if (typeof scriptsDir !== 'string' || !p.isAbsolute(scriptsDir)) {
    throw new Error('helper scripts dir is not an absolute path')
  }
  const quote = platform === 'win32' ? quoteCmd : quoteSh
  const script = quote(p.join(scriptsDir, helperScriptName(platform)), { always: true })
  const args = ['--tool', tool]
  if (stateDir !== undefined) args.push('--state-dir', quote(stateDir))
  const head =
    platform === 'win32'
      ? [quoteCmd(persistedPowerShell(powershell), { always: true }), ...PS_ARGS, script]
      : [script]
  return [...head, ...args].join(' ')
}

const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']
const PS_ARGS_TEXT = ` ${PS_ARGS.join(' ')} `
const LEGACY_PS_PREFIX = `powershell.exe${PS_ARGS_TEXT}`
const ABS_POWERSHELL = /^[A-Za-z]:\\(?:[^"\\]+\\)*WindowsPowerShell\\v1\.0\\powershell\.exe$/i

function persistedPowerShell(powershell) {
  const file = powershell ?? (process.platform === 'win32' ? windowsPowerShellPath() : DEFAULT_WINDOWS_POWERSHELL)
  if (typeof file !== 'string' || !ABS_POWERSHELL.test(file)) {
    throw new Error('Windows PowerShell was not found at an absolute path')
  }
  return file
}

function powerShellPrefixLength(value) {
  if (value.startsWith(LEGACY_PS_PREFIX)) return LEGACY_PS_PREFIX.length
  if (!value.startsWith('"')) return 0
  const end = value.indexOf('"', 1)
  if (end < 0 || !ABS_POWERSHELL.test(value.slice(1, end))) return 0
  return value.startsWith(PS_ARGS_TEXT, end + 1) ? end + 1 + PS_ARGS_TEXT.length : 0
}

function readToken(s, i, kind) {
  if (s[i] === '"') {
    if (kind === 'cmd') {
      const end = s.indexOf('"', i + 1)
      if (end < 0) return null
      return [s.slice(i + 1, end).replace(/\\+$/, (run) => run.slice(run.length / 2)), end + 1]
    }
    let out = ''
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\' && j + 1 < s.length) out += s[++j]
      else if (s[j] === '"') return [out, j + 1]
      else out += s[j]
    }
    return null
  }
  let j = i
  while (j < s.length && s[j] !== ' ') j++
  return j > i ? [s.slice(i, j), j] : null
}

export function parseHelperCommand(value) {
  if (typeof value !== 'string' || !value || CONTROL.test(value)) return null
  let script
  let i
  let kind = 'sh'
  const psPrefix = powerShellPrefixLength(value)
  if (psPrefix) {
    kind = 'cmd'
    const t = readToken(value, psPrefix, kind)
    if (!t) return null
    ;[script, i] = t
  } else if (value.startsWith('"')) {
    const t = readToken(value, 0, kind)
    if (!t) return null
    ;[script, i] = t
  } else {
    const m = /^(.*?otel-headers-helper\.(?:sh|ps1))(?= |$)/.exec(value)
    if (!m) return null
    script = m[1]
    i = m[1].length
  }
  if (!/[\\/]otel-headers-helper\.(sh|ps1)$/.test(script)) return null
  const out = {
    script,
    scriptDir: (/^[A-Za-z]:[\\/]|^\\\\/.test(script) ? win32 : posix).dirname(script),
  }
  while (i < value.length) {
    if (value[i] === ' ') {
      i++
      continue
    }
    const flag = readToken(value, i, kind)
    if (!flag || value[flag[1]] !== ' ') return null
    const arg = readToken(value, flag[1] + 1, kind)
    if (!arg) return null
    const key = { '--tool': 'tool', '--state-dir': 'stateDir' }[flag[0]]
    if (!key || key in out) return null
    out[key] = arg[0]
    i = arg[1]
  }
  return out
}
export function buildRepoResourceAttrs(sessionId, projectCodeHash, activity = null) {
  const parts = [`tokenscope.instance_id=${sessionId}`]
  if (projectCodeHash) parts.push(`project.code_hash=${projectCodeHash}`)
  parts.push('tool=claude-code')
  if (activity) parts.push(`tokenscope.activity=${encodeURIComponent(activity)}`)
  return parts.join(',')
}

// why(invariant): TokenScope collects no prompts or tool arguments, so its device settings say so instead of relying on the client default.
export const CONTENT_OFF_ENV = Object.freeze({ OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_DETAILS: '0' })

// why(invariant): adds to a device enrolled before the keys were written; a value the person put in the file stays theirs.
export function addContentOff(settings) {
  const env = settings?.env
  if (!env || typeof env !== 'object' || !env.TOKENSCOPE_BEARER_ENDPOINT) return false
  const missing = Object.keys(CONTENT_OFF_ENV).filter((k) => !Object.hasOwn(env, k))
  for (const k of missing) env[k] = CONTENT_OFF_ENV[k]
  return missing.length > 0
}

export function mergeClaudeSettings(existing, helper, envBlock, { replaceEnv = false } = {}) {
  if (typeof helper === 'string') throw new TypeError('mergeClaudeSettings takes { record, scriptsDir }, not a path')
  const settings = existing && typeof existing === 'object' ? { ...existing } : {}
  if (helper) settings.otelHeadersHelper = buildHelperCommand(helper.record, { scriptsDir: helper.scriptsDir })
  settings.env = replaceEnv ? { ...envBlock } : { ...(settings.env ?? {}), ...envBlock }
  // why(invariant): a person who set content logging themselves keeps their value when setup runs again.
  for (const k of Object.keys(CONTENT_OFF_ENV)) {
    if (k in settings.env && typeof existing?.env?.[k] === 'string') settings.env[k] = existing.env[k]
  }
  return settings
}

// why(security): the status-line interpreter is an absolute quoted path, never a bare `node`: a repository can set PATH and cmd.exe searches the repository first.
export function tokenscopeStatusLine(statuslinePath, { node = process.execPath, platform = process.platform } = {}) {
  const quote = platform === 'win32' ? quoteCmd : quoteSh
  return {
    type: 'command',
    command: `${quote(node, { always: true })} ${quote(statuslinePath, { always: true })}`,
    padding: 0,
  }
}

function statusLineNeedsInterpreter(command, platform, exists) {
  const token = readToken(command, 0, platform === 'win32' ? 'cmd' : 'sh')
  if (!token) return true
  try {
    return !pathFor(platform).isAbsolute(token[0]) || !exists(token[0])
  } catch {
    return true
  }
}

function isOurStatusLine(statusLine) {
  return Boolean(
    statusLine &&
    typeof statusLine === 'object' &&
    typeof statusLine.command === 'string' &&
    statusLine.command.includes('statusline.mjs'),
  )
}

function isOurPluginPath(p) {
  return (
    typeof p === 'string' &&
    (/[\\/]plugins[\\/](cache|marketplaces)[\\/]tokenscope[\\/]/.test(p) ||
      /[\\/]plugin[\\/]scripts[\\/](otel-headers-helper\.(sh|ps1)|statusline\.mjs)"?$/.test(p))
  )
}

export function sharedHomeEquivalent(script, scriptsDir, exists = existsSync, otherSides = []) {
  const root = /^(.*?)[\\/]plugins[\\/](?:cache|marketplaces)[\\/]/
  if (typeof script !== 'string' || typeof scriptsDir !== 'string') return null
  const cur = root.exec(script)
  const act = root.exec(`${scriptsDir}/`)
  if (!cur || !act || cur[1] === act[1] || !otherSides.includes(cur[1])) return null
  const local = act[1] + script.slice(cur[1].length)
  try {
    return exists(local) ? local : null
  } catch {
    return null
  }
}

function statusLineScript(command) {
  const m = typeof command === 'string' && /"((?:[^"\\]|\\.)*statusline\.mjs)"\s*$/.exec(command)
  return m ? m[1].replace(/\\(.)/g, '$1') : null
}

function pluginPathVersion(p) {
  const m =
    typeof p === 'string' && p.match(/[\\/]tokenscope[\\/]tokenscope[\\/](\d+)\.(\d+)\.(\d+)[\\/]/)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function isForwardMove(currentPath, activePath) {
  const act = pluginPathVersion(activePath)
  if (!act) return false
  const cur = pluginPathVersion(currentPath)
  if (!cur) return true
  for (let i = 0; i < 3; i++) if (act[i] !== cur[i]) return act[i] > cur[i]
  return false
}

export function installStatusLine(existing, statuslinePath, { force = false } = {}) {
  const settings = existing && typeof existing === 'object' ? { ...existing } : {}
  const current = settings.statusLine
  if (!current || isOurStatusLine(current) || force) {
    settings.statusLine = tokenscopeStatusLine(statuslinePath)
    return { settings, installed: true }
  }
  return { settings, installed: false }
}

export function removeStatusLine(existing) {
  const settings = existing && typeof existing === 'object' ? { ...existing } : {}
  if (isOurStatusLine(settings.statusLine)) {
    delete settings.statusLine
    return { settings, removed: true }
  }
  return { settings, removed: false }
}

export function reconcilePluginPaths(
  existing,
  {
    statuslinePath,
    scriptsDir,
    platform = process.platform,
    recordFor = () => null,
    exists = existsSync,
    defaultStateDir,
    otherSides = [],
  } = {},
) {
  const settings = existing && typeof existing === 'object' ? { ...existing } : {}
  let changed = false

  const sl = settings.statusLine
  if (statuslinePath && isOurStatusLine(sl) && isOurPluginPath(sl.command)) {
    let wantCommand = null
    try {
      wantCommand = tokenscopeStatusLine(statuslinePath, { platform }).command
    } catch {
      // inexpressible on this platform: leave it rather than break it
    }
    const curVer = pluginPathVersion(sl.command)
    const actVer = pluginPathVersion(statuslinePath)
    const sameVersion = Boolean(curVer && actVer && curVer.join('.') === actVer.join('.'))
    const curScript = statusLineScript(sl.command)
    const otherSide = Boolean(curScript && !exists(curScript) && sharedHomeEquivalent(curScript, dirname(statuslinePath), exists, otherSides))
    if (
      !otherSide &&
      wantCommand &&
      sl.command !== wantCommand &&
      (isForwardMove(sl.command, statuslinePath) ||
        (sameVersion && statusLineNeedsInterpreter(sl.command, platform, exists)))
    ) {
      settings.statusLine = { ...sl, command: wantCommand }
      changed = true
    }
  }

  const want = reconcileHelperCommand(settings.otelHeadersHelper, {
    scriptsDir,
    platform,
    recordFor,
    exists,
    defaultStateDir,
    otherSides,
  })
  if (want !== null && want !== settings.otelHeadersHelper) {
    settings.otelHeadersHelper = want
    changed = true
  }

  return { settings, changed }
}

function isHelperSnapshot(parsed, defaultStateDir) {
  const stateDir = parsed.stateDir ?? defaultStateDir
  if (typeof stateDir !== 'string' || !stateDir) return false
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(parsed.script)
  const p = windows ? win32 : posix
  const want = p.join(stateDir, 'helper', 'scripts', 'otel-headers-helper.ps1')
  const got = p.normalize(parsed.script)
  return windows ? want.toLowerCase() === got.toLowerCase() : want === got
}

export function reconcileHelperCommand(
  current,
  {
    scriptsDir,
    platform = process.platform,
    recordFor = () => null,
    exists = existsSync,
    defaultStateDir,
    otherSides = [],
  } = {},
) {
  const parsed = parseHelperCommand(current)
  if (!parsed || !(isOurPluginPath(parsed.script) || isHelperSnapshot(parsed, defaultStateDir))) return null
  const file = helperScriptName(platform)
  const has = (dir) => {
    try {
      return Boolean(dir) && exists(join(dir, file))
    } catch {
      return false
    }
  }
  const curVer = pluginPathVersion(parsed.script)
  const actVer = scriptsDir ? pluginPathVersion(join(scriptsDir, file)) : null
  const broken = !exists(parsed.script)
  if (broken && sharedHomeEquivalent(parsed.script, scriptsDir, exists, otherSides)) return null
  let dir = null
  if (has(scriptsDir) && (broken || isForwardMove(parsed.script, join(scriptsDir, file)))) dir = scriptsDir
  else if (!broken && curVer && actVer && curVer.join('.') === actVer.join('.') && has(parsed.scriptDir)) dir = parsed.scriptDir
  if (!dir) return null
  const stored = recordFor(parsed.stateDir)
  const tool = stored?.tool ?? parsed.tool ?? 'claude-code'
  const stateDir = stored ? stored.stateDir : parsed.stateDir
  try {
    return buildHelperCommand(
      { tool, platform, ...(stateDir !== undefined ? { stateDir } : {}) },
      { scriptsDir: dir },
    )
  } catch {
    return null
  }
}

export function readDeviceEnrolment(globalSettings) {
  const attrs = globalSettings?.env?.OTEL_RESOURCE_ATTRIBUTES
  if (typeof attrs !== 'string') return null
  const m = /(?:^|,)\s*tokenscope\.instance_id=([^,]+)/.exec(attrs)
  if (!m) return null
  return {
    sessionId: m[1].trim(),
    helperCommand:
      typeof globalSettings.otelHeadersHelper === 'string'
        ? globalSettings.otelHeadersHelper
        : null,
    env: globalSettings.env && typeof globalSettings.env === 'object' ? globalSettings.env : null,
  }
}
