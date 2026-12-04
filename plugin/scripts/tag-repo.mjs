import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  renameSync,
  unlinkSync,
  lstatSync,
} from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { parseTokenscope } from './tokenscope-reader.mjs'
import { buildRepoResourceAttrs, parseHelperCommand, readDeviceEnrolment } from './env-builder.mjs'
import { keptRepoTagEnrolment, trustedStateDir } from './plugin-runtime.mjs'
import { claudeSettingsPath } from './claude-config-dir.mjs'
import { ensureGitignored, isGitTracked } from './copilot-forwarder.mjs'

export { computeCodeHash, resolveRepoProjectCode } from './tokenscope-project.mjs'

export function writeTokenscopeFile(cwd, code) {
  if (!code || !String(code).trim()) {
    throw new Error(
      'Project code is empty — pass the canonical project code (e.g. TokenScope-MVP) via the project MCP prompt or a committed .tokenscope.',
    )
  }
  if (/[#"\r\n]/.test(code)) {
    throw new Error(
      `Project code ${JSON.stringify(code)} contains a character that does not round-trip in .tokenscope (#, ", or newline). Use the canonical project code.`,
    )
  }
  if (code !== String(code).trim()) {
    throw new Error(
      `Project code ${JSON.stringify(code)} has leading/trailing whitespace — trim it to the canonical code.`,
    )
  }
  const path = join(cwd, '.tokenscope')
  let project = { code }
  let optional = {}
  if (existsSync(path)) {
    try {
      const parsed = parseTokenscope(path)
      project = { ...(parsed?.project ?? {}), code }
      optional = parsed?.optional ?? {}
    } catch {
      /* unparseable — fall back to a minimal file */
    }
  }
  const lines = ['# TokenScope — commit this so the project tag travels with the repo.', 'project:']
  for (const [k, v] of Object.entries(project)) {
    if (v != null && v !== '') lines.push(`  ${k}: ${v}`)
  }
  for (const [k, v] of Object.entries(optional)) {
    if (v != null && v !== '') lines.push(`${k}: ${v}`)
  }
  writeFileSync(path, lines.join('\n') + '\n', { encoding: 'utf8' })
  return path
}

export function globalSettingsPath() {
  return claudeSettingsPath({ home: homedir() })
}

export function readGlobalEnrolment() {
  const path = globalSettingsPath()
  if (!existsSync(path)) return null
  let settings
  try {
    settings = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
  return readDeviceEnrolment(settings)
}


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

function ensureRepoTagGitignored(root) {
  return ensureGitignored(root, {
    entry: '.claude/settings.local.json',
    comment: '# TokenScope repo tag (carries device config; do not commit)',
  })
}

export function writeRepoTag({ cwd, enrolment, codeHash, activity = null, storeDir = trustedStateDir() }) {
  const root = resolveRepoRoot(cwd)
  if (!root) {
    return { settingsPath: null, changed: false, healed: false, instanceDrifted: false }
  }
  ensureRepoTagGitignored(root)
  const claudeDir = join(root, '.claude')
  // why(security): refuse a symlinked .claude: mkdirSync follows a link and every write below would land outside the repo.
  try {
    const st = lstatSync(claudeDir)
    if (!st.isDirectory()) {
      return { settingsPath: null, changed: false, healed: false, instanceDrifted: false }
    }
  } catch {
    /* absent — mkdirSync below creates it, and creation cannot follow a link */
  }
  mkdirSync(claudeDir, { recursive: true })
  const settingsPath = join(claudeDir, 'settings.local.json')

  if (isGitTracked(settingsPath)) {
    return { settingsPath: null, changed: false, healed: false, instanceDrifted: false, trackedRefused: true }
  }

  // why(security): refuse a settings.local.json that is not a regular file at check time (a link or a FIFO); the later path-based read is not race-proof.
  let existing = {}
  let existingRaw = null
  try {
    if (!lstatSync(settingsPath).isFile()) {
      return { settingsPath: null, changed: false, healed: false, instanceDrifted: false }
    }
  } catch {
    /* absent */
  }
  if (existsSync(settingsPath)) {
    try {
      existingRaw = readFileSync(settingsPath, 'utf8')
      existing = JSON.parse(existingRaw)
    } catch {
      existing = {}
      existingRaw = null
    }
  }

  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  if (!isObject(existing)) existing = {}
  const prevEnv = isObject(existing.env) ? existing.env : {}
  const prevInstance = parseInstanceId(prevEnv.OTEL_RESOURCE_ATTRIBUTES)
  const kept = keptRepoTagEnrolment(
    prevInstance,
    enrolment.sessionId,
    enrolment.env?.TOKENSCOPE_BEARER_ENDPOINT,
    storeDir,
  )
  const instance = kept ? kept.instanceId : enrolment.sessionId
  const instanceDrifted = prevInstance != null && prevInstance !== instance

  const env = { ...prevEnv }
  for (const k of Object.keys(env)) if (isCopiedEnvKey(k)) delete env[k]
  env.OTEL_RESOURCE_ATTRIBUTES = buildRepoResourceAttrs(instance, codeHash, activity)
  const target = { ...existing, env }
  const stripHelper = 'otelHeadersHelper' in existing && hasUsableHelper(enrolment)
  if (stripHelper) delete target.otelHeadersHelper
  const healed = instanceDrifted || stripHelper || Object.keys(prevEnv).some(isCopiedEnvKey)
  const targetRaw = JSON.stringify(target, null, 2) + '\n'

  if (targetRaw === existingRaw) {
    return { settingsPath, changed: false, healed: false, instanceDrifted: false }
  }
  const tmpPath = `${settingsPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    writeFileSync(tmpPath, targetRaw, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, settingsPath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      /* temp may not exist — best effort */
    }
    throw err
  }
  try {
    chmodSync(settingsPath, 0o600)
  } catch {
    /* best-effort hardening — never fail the tag over a chmod */
  }
  return {
    settingsPath,
    changed: true,
    healed: Boolean(healed),
    instanceDrifted: Boolean(instanceDrifted),
  }
}

const COPIED_TELEMETRY_KEYS = new Set([
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'OTEL_LOGS_EXPORTER',
  'OTEL_METRICS_EXPORTER',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL',
])

function hasUsableHelper(enrolment) {
  const parsed = parseHelperCommand(enrolment?.helperCommand)
  return Boolean(parsed) && existsSync(parsed.script)
}

function isCopiedEnvKey(k) {
  return k.startsWith('TOKENSCOPE_') || COPIED_TELEMETRY_KEYS.has(k)
}

function parseInstanceId(attrs) {
  if (typeof attrs !== 'string') return null
  const m = /(?:^|,)\s*tokenscope\.instance_id=([^,]+)/.exec(attrs)
  return m ? m[1].trim() : null
}

export function repoTagCarriesActivity(cwd) {
  try {
    const attrs = JSON.parse(readFileSync(join(cwd, '.claude', 'settings.local.json'), 'utf8'))?.env?.OTEL_RESOURCE_ATTRIBUTES
    return typeof attrs === 'string' && /(?:^|,)\s*tokenscope\.activity=/.test(attrs)
  } catch {
    return false
  }
}

export function readRepoTaggedHash(cwd) {
  const settingsPath = join(cwd, '.claude', 'settings.local.json')
  if (!existsSync(settingsPath)) return null
  let settings
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  } catch {
    return null
  }
  const attrs = settings?.env?.OTEL_RESOURCE_ATTRIBUTES
  if (typeof attrs !== 'string') return null
  const m = /(?:^|,)\s*project\.code_hash=([^,]+)/.exec(attrs)
  return m ? m[1].trim() : null
}
