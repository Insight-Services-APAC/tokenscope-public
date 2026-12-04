// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/managed-telemetry.mjs. Re-generate with: npm run sync:copilot-plugin
// why(provider): a managed telemetry block with endpoint or headers discards the file exporter's filePath and enabled:false forces telemetry off, while the emit credential still mints a healthy bearer.
// why(security): never print header contents or any other config value; results carry only booleans, enums and paths.
import { readFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const TELEMETRY_KEYS = [
  'enabled',
  'endpoint',
  'protocol',
  'headers',
  'resourceAttributes',
  'captureContent',
  'lockCaptureContent',
  'serviceName',
]

const HOSTILE_ENDPOINT_KEYS = ['endpoint', 'headers']

export function classifyTelemetryBlock(telemetry) {
  if (!telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)) return 'none'
  const t = /** @type {Record<string, unknown>} */ (telemetry)
  const live = TELEMETRY_KEYS.some((k) => t[k] !== undefined)
  if (!live) return 'none'
  if (t.enabled === false) return 'hostile'
  if (HOSTILE_ENDPOINT_KEYS.some((k) => t[k] !== undefined)) return 'hostile'
  return 'benign'
}

export function describeTelemetryBlock(telemetry) {
  const t = telemetry && typeof telemetry === 'object' && !Array.isArray(telemetry) ? /** @type {Record<string, unknown>} */ (telemetry) : {}
  const out = {}
  for (const k of TELEMETRY_KEYS) out[`${k}Set`] = t[k] !== undefined
  out.enabledExplicitlyFalse = t.enabled === false
  return out
}

export function wellKnownFileBasedPath(platformName) {
  if (platformName === 'darwin') return '/Library/Application Support/GitHubCopilot/managed-settings.json'
  if (platformName === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    return `${programFiles}\\GitHubCopilot\\managed-settings.json`
  }
  return '/etc/github-copilot/managed-settings.json'
}

export function readManagedSettingsFile(path, deps = {}) {
  const exists = deps.exists ?? existsSync
  const readFile = deps.readFile ?? ((p) => readFileSync(p, 'utf8'))
  if (!exists(path)) return { present: false }
  let raw
  try {
    raw = readFile(path)
  } catch {
    return { present: true, error: 'unreadable' }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { present: true, error: 'invalid-json' }
    return { present: true, telemetry: /** @type {Record<string, unknown>} */ (parsed).telemetry }
  } catch {
    return { present: true, error: 'invalid-json' }
  }
}

export function parseWindowsRegistryOutput(regOutput) {
  const out = {}
  for (const line of regOutput.split(/\r?\n/)) {
    const m = /^\s*(\S+)\s+(REG_[A-Z_]+)\s+(.*)$/.exec(line)
    if (m) out[m[1]] = m[3].trim()
  }
  return out
}

export function telemetryFromFlatKeys(flat) {
  const prefix = 'telemetry.'
  const keys = Object.keys(flat).filter((k) => k.startsWith(prefix))
  if (keys.length === 0) return undefined
  const out = {}
  for (const k of keys) {
    const shortKey = k.slice(prefix.length)
    const v = flat[k]
    out[shortKey] = v === 'true' ? true : v === 'false' ? false : v
  }
  return out
}

// why(security): reg.exe and defaults are absolute literals, never %SystemRoot%: Windows searches the cwd before PATH and an env-derived path is repo-controlled.
const REG_EXE = 'C:\\Windows\\System32\\reg.exe'
const DEFAULTS_BIN = '/usr/bin/defaults'

function readWindowsNativeMdm(deps = {}) {
  const exec = deps.exec ?? ((cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true }))
  let out
  try {
    out = exec(REG_EXE, ['query', 'HKLM\\SOFTWARE\\Policies\\GitHubCopilot', '/s'])
  } catch (err) {
    // why(provider): reg query exits 1 when the key does not exist; this probe maps every status 1 to no policy and any other failure to unknown.
    const status = /** @type {{ status?: number }} */ (err)?.status
    return status === 1 ? { status: 'none' } : { status: 'unknown' }
  }
  const flat = parseWindowsRegistryOutput(out)
  const telemetry = telemetryFromFlatKeys(flat)
  return telemetry === undefined ? { status: 'none' } : { status: 'present', telemetry }
}

function readMacosNativeMdm(deps = {}) {
  const exec = deps.exec ?? ((cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }))
  try {
    exec(DEFAULTS_BIN, ['read', 'com.github.copilot'])
    return { status: 'present-unparsed' }
  } catch (err) {
    const message = String(/** @type {{ message?: string }} */ (err)?.message ?? '')
    // why(provider): defaults read reports a missing preferences domain with a "does not exist" error, which this probe maps to no managed preferences.
    if (/does not exist/i.test(message)) return { status: 'none' }
    return { status: 'unknown' }
  }
}

export async function detectManagedTelemetry(opts = {}) {
  const platformName = opts.platform ?? process.platform
  const serverManagedNote =
    'Server-managed settings (a signed-in account against an enterprise .github-private repo) cannot be read from this local script — only native-MDM and file-based channels are checked. If your enterprise uses server-managed telemetry settings, this result may under-report.'

  let mdm = { status: 'none' }
  if (platformName === 'win32') {
    mdm = readWindowsNativeMdm(opts)
  } else if (platformName === 'darwin') {
    mdm = readMacosNativeMdm(opts)
  }
  // why(provider): GitHub ships no native-MDM channel on Linux.

  if (mdm.status === 'present') {
    const classification = classifyTelemetryBlock(mdm.telemetry)
    return {
      classification,
      source: 'native-mdm',
      checkedPaths: ['native-mdm:registry-or-preferences'],
      serverManagedNote,
      details: describeTelemetryBlock(mdm.telemetry),
    }
  }
  if (mdm.status === 'present-unparsed') {
    return {
      classification: 'unknown',
      source: 'unknown',
      checkedPaths: ['native-mdm:com.github.copilot'],
      serverManagedNote,
      details: describeTelemetryBlock(undefined),
    }
  }
  if (mdm.status === 'unknown') {
    return {
      classification: 'unknown',
      source: 'unknown',
      checkedPaths: ['native-mdm'],
      serverManagedNote,
      details: describeTelemetryBlock(undefined),
    }
  }

  const filePath = wellKnownFileBasedPath(platformName)
  const file = readManagedSettingsFile(filePath, opts)
  if (file.error) {
    return {
      classification: 'unknown',
      source: 'unknown',
      checkedPaths: [filePath],
      serverManagedNote,
      details: describeTelemetryBlock(undefined),
    }
  }
  if (file.present) {
    const classification = classifyTelemetryBlock(file.telemetry)
    return {
      classification,
      source: 'file-based',
      checkedPaths: [filePath],
      serverManagedNote,
      details: describeTelemetryBlock(file.telemetry),
    }
  }

  return {
    classification: 'none',
    source: 'none',
    checkedPaths: [filePath],
    serverManagedNote,
    details: describeTelemetryBlock(undefined),
  }
}
