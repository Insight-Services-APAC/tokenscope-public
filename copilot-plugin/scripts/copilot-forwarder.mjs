#!/usr/bin/env node
// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-forwarder.mjs. Re-generate with: npm run sync:copilot-plugin
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { trustedGitPath } from './trusted-git.mjs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { isMainModule } from './is-main.mjs'
import {
  transcodeChatSpans,
  transcodeSignalSpans,
  buildCopilotOtlpPayload,
  encodeExportLogsServiceRequest,
} from './otlp-logs.mjs'
import { detectManagedTelemetry } from './managed-telemetry.mjs'
import { realHome } from './real-home.mjs'
import { resolveStorePath } from './device-store.mjs'
import { findFolderActivity } from './tokenscope-project.mjs'
import { recordLastSession } from './copilot-session.mjs'
import {
  TOKENSCOPE_DIR,
  CONFIG_PATH,
  configPathNow,
  LEGACY_SPAN_PATH,
  extensionsEnabled,
  loadConfig,
  mintBearer,
  httpsPost,
  postWithRetry,
  parseGithubOrg,
  gitRemoteOrgUrl,
  resolveGithubOrg,
  resolveProjectCodeHash,
} from './copilot-emit.mjs'


export { TOKENSCOPE_DIR, CONFIG_PATH, postWithRetry, parseGithubOrg, gitRemoteOrgUrl, resolveGithubOrg, resolveProjectCodeHash }
const PROJECT_LOCAL_DIRNAME = '.tokenscope.local'

function projectLocalDir(cwd = process.cwd()) {
  return join(cwd, PROJECT_LOCAL_DIRNAME)
}

export function projectLocalDirRedirected(cwd = process.cwd()) {
  try {
    return !fs.lstatSync(projectLocalDir(cwd)).isDirectory()
  } catch {
    return false
  }
}

const PID_FILE =
  process.env.TOKENSCOPE_FWD_PID_FILE ?? join(projectLocalDir(), 'copilot-forwarder.pid')
const OFFSET_FILE =
  process.env.TOKENSCOPE_FWD_OFFSET_FILE ?? join(projectLocalDir(), 'forwarder-offset')
const MIN_FORWARD_INTERVAL_MS = 1_000
export function clampForwardIntervalMs(raw) {
  const n = Number(raw ?? 60_000)
  return Number.isFinite(n) && n >= MIN_FORWARD_INTERVAL_MS ? n : 60_000
}

const FORWARD_INTERVAL_MS = clampForwardIntervalMs(process.env.TOKENSCOPE_FORWARD_INTERVAL_MS)
const HEARTBEAT_STALE_MS = Math.max(2.5 * FORWARD_INTERVAL_MS, 150_000)

export function extractCodeHash(attrString) {
  for (const pair of String(attrString || '').split(',')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx > 0) {
      const k = pair.slice(0, eqIdx).trim()
      const v = pair.slice(eqIdx + 1).trim()
      if (k === 'project.code_hash' && v) return v
    }
  }
  return null
}

export function repoFromSpan(span) {
  const attrs = span?.attributes
  if (!attrs) return null
  let v
  if (Array.isArray(attrs)) {
    const kv = attrs.find((a) => a.key === 'github.copilot.git.repository')
    v = kv?.value?.stringValue
  } else {
    v = attrs['github.copilot.git.repository']
  }
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t === '' ? null : t
}

function isGitRepo(cwd = process.cwd()) {
  try {
    return fs.existsSync(join(cwd, '.git'))
  } catch {
    return false
  }
}

async function forwardSpans(spans) {
  if (!spans.length) return 0
  const cfg = loadConfig()
  // why(security): instance_id comes from the device config, never from a span.
  const instanceId = cfg.instance_id
  const projectCodeHash = resolveProjectCodeHash(cfg, { cwd: process.cwd() })
  const githubOrg = resolveGithubOrg({ cwd: process.cwd(), spanRepo: lastBatchRepo })

  const logRecords = [
    ...transcodeChatSpans(spans, { instanceId, projectCodeHash }),
    ...transcodeSignalSpans(spans, { instanceId }),
  ]
  if (!logRecords.length) return 0

  const activity = findFolderActivity(process.cwd())
  const payload = buildCopilotOtlpPayload(logRecords, instanceId, projectCodeHash, { githubOrg, activity })
  const proto = encodeExportLogsServiceRequest(payload)

  const result = await postWithRetry(cfg.logs_endpoint, proto, mintBearer, httpsPost)

  if (result.status >= 200 && result.status < 300) {
    recordLastConversation(logRecords)
    return logRecords.length
  }
  throw new Error(`Azure Monitor forward HTTP ${result.status}: ${result.body}`)
}

export function recordLastConversation(logRecords, cwd = process.cwd(), stateDir) {
  let id = null
  for (const r of logRecords) {
    const v = (r?.attributes ?? []).find((a) => a?.key === 'session.id')?.value?.stringValue
    if (typeof v === 'string' && v) id = v
  }
  if (id) recordLastSession(id, cwd, stateDir)
}

let offset = 0
let buf = ''
let lastBatchRepo = null

export function loadPersistedOffset(filePath) {
  try {
    const stored = JSON.parse(fs.readFileSync(OFFSET_FILE, 'utf8'))
    let currentIno = null
    try {
      currentIno = fs.statSync(filePath).ino
    } catch {
      return
    }
    if (stored.ino === currentIno && Number.isFinite(stored.offset) && stored.offset >= 0) {
      offset = stored.offset
    }
  } catch {
    /* first run or absent — offset stays 0 */
  }
}

export function persistOffset(filePath) {
  try {
    let ino = 0
    try {
      ino = fs.statSync(filePath).ino
    } catch {
      /* best effort */
    }
    const tmp = `${OFFSET_FILE}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
    fs.writeFileSync(tmp, JSON.stringify({ offset, ino }), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.renameSync(tmp, OFFSET_FILE)
  } catch {
    /* best effort */
  }
}

export function _resetStateForTest() {
  offset = 0
  buf = ''
  lastBatchRepo = null
}

export function _getLastBatchRepo() {
  return lastBatchRepo
}

// why(security): a git-tracked span file is always refused (it would be POSTed under the developer's bearer), and where getuid() exists a foreign-owned one is too; checked on every read.
// why(security): no spawn-time size baseline: Copilot may flush genuine spans before the first tick, and a baseline would drop them.

export function isForeignOwned(st) {
  if (typeof process.getuid !== 'function') return false
  return typeof st?.uid === 'number' && st.uid !== process.getuid()
}

export function isGitTracked(filePath) {
  try {
    const git = trustedGitPath()
    if (!git) return true
    execFileSync(git, ['ls-files', '--error-unmatch', filePath], {
      cwd: dirname(filePath),
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}

export function readNewSpans(filePath) {
  let st
  try {
    st = fs.statSync(filePath)
  } catch {
    return []
  }

  if (projectLocalDirRedirected()) {
    console.error(
      `[tokenscope-fwd] refusing ${filePath}: ${PROJECT_LOCAL_DIRNAME} is not a real directory (provenance guard)`,
    )
    return []
  }
  if (isForeignOwned(st)) {
    console.error(
      `[tokenscope-fwd] refusing ${filePath}: not owned by this process's uid (provenance guard)`,
    )
    return []
  }
  if (isGitTracked(filePath)) {
    console.error(
      `[tokenscope-fwd] refusing ${filePath}: file is tracked by git, or no trusted git was found to check — a committed span file is never forwarded (provenance guard)`,
    )
    return []
  }

  if (st.size < offset) {
    offset = 0
    buf = ''
    persistOffset(filePath)
  }

  if (st.size <= offset) return []

  const fd = fs.openSync(filePath, 'r')
  const len = st.size - offset
  const b = Buffer.alloc(len)
  fs.readSync(fd, b, 0, len, offset)
  fs.closeSync(fd)
  offset = st.size

  buf += b.toString('utf8')
  const lines = buf.split('\n')
  buf = lines.pop()

  const chatSpans = []
  let batchRepo = null
  for (const line of lines) {
    if (!line.trim()) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj.type !== 'span') continue
    const r = repoFromSpan(obj)
    if (r) batchRepo = r
    if (obj.attributes?.['gen_ai.operation.name'] === 'chat') {
      chatSpans.push(obj)
    }
  }
  lastBatchRepo = batchRepo
  return chatSpans
}

export function readPidRecord() {
  try {
    const rec = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'))
    if (rec && typeof rec === 'object' && Number.isFinite(rec.heartbeatAt)) return rec
  } catch {
    /* missing / corrupt / legacy plain-pid format */
  }
  return null
}

export function isAlreadyRunning() {
  const rec = readPidRecord()
  if (!rec) {
    removePidFile()
    return false
  }
  if (Date.now() - rec.heartbeatAt < HEARTBEAT_STALE_MS) return true
  removePidFile()
  return false
}

export function writeHeartbeat(startedAt) {
  try {
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({ pid: process.pid, startedAt, heartbeatAt: Date.now() }),
      { encoding: 'utf8' },
    )
  } catch {
    /* best effort */
  }
}

export function claimSingleton() {
  fs.mkdirSync(dirname(PID_FILE), { recursive: true })
  const startedAt = Date.now()
  try {
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({ pid: process.pid, startedAt, heartbeatAt: startedAt }),
      { encoding: 'utf8', flag: 'wx' },
    )
  } catch (err) {
    if (err.code === 'EEXIST') {
      console.error('[tokenscope-fwd] lost singleton race, yielding to existing process')
      process.exit(0)
    }
    throw err
  }
  return startedAt
}

function removePidFile() {
  try {
    fs.unlinkSync(PID_FILE)
  } catch {
    /* best effort */
  }
}

export function ensureGitignored(
  cwd = process.cwd(),
  {
    entry = `${PROJECT_LOCAL_DIRNAME}/`,
    comment = '# TokenScope per-project telemetry (do not commit)',
  } = {},
) {
  if (!isGitRepo(cwd)) return false
  const bare = entry.endsWith('/') ? entry.slice(0, -1) : null
  const gitignorePath = join(cwd, '.gitignore')
  try {
    // why(security): lstat before reading and refuse anything that is not a regular file; a committed FIFO or device .gitignore would block the plugin.
    try {
      const st = fs.lstatSync(gitignorePath)
      if (!st.isFile()) return false
    } catch {
      /* absent → the open below creates it */
    }
    let content = ''
    try {
      content = fs.readFileSync(gitignorePath, 'utf8')
    } catch {
      /* absent → create */
    }
    const already = content.split(/\r?\n/).some((line) => {
      const t = line.trim().replace(/#.*$/, '').trim()
      return t === entry || t === `/${entry}` || (bare !== null && (t === bare || t === `/${bare}`))
    })
    if (already) return false
    const prefix = content === '' ? '' : content.endsWith('\n') ? '' : '\n'
    // why(security): open with O_NOFOLLOW so a committed .gitignore symlink cannot redirect the append; where O_NOFOLLOW is missing, an lstat check is the weaker fallback.
    const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
    if (NOFOLLOW === 0) {
      try {
        if (!fs.lstatSync(gitignorePath).isFile()) return false
      } catch {
        /* absent — the open below creates it */
      }
    }
    let fd
    try {
      fd = fs.openSync(
        gitignorePath,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW,
        0o644,
      )
    } catch {
      return false
    }
    try {
      fs.writeSync(fd, `${prefix}${comment}\n${entry}\n`)
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch {
    return false
  }
}

export async function readAndForward(filePath, label, forwardFn = forwardSpans) {
  const snapOffset = offset
  const snapBuf = buf
  const spans = readNewSpans(filePath)
  if (!spans.length) return 0
  try {
    const n = await forwardFn(spans)
    persistOffset(filePath)
    if (n > 0) console.error(`[tokenscope-fwd] ${label}: forwarded ${n} chat span(s)`)
    return n
  } catch (err) {
    offset = snapOffset
    buf = snapBuf
    console.error(`[tokenscope-fwd] ${label} error (will retry): ${String(err)}`)
    return 0
  }
}

async function catchUpForward(filePath) {
  await readAndForward(filePath, 'catch-up')
}

function startDaemonLoop(filePath, startedAt) {
  let inFlight = false
  const timer = setInterval(async () => {
    if (extensionsEnabled(process.env)) {
      console.error('[tokenscope-fwd] Copilot extensions were enabled: the usage extension captures sessions now; forwarder exiting.')
      removePidFile()
      process.exit(0)
    }
    writeHeartbeat(startedAt)
    if (inFlight) return
    inFlight = true
    try {
      await readAndForward(filePath, 'forward')
    } finally {
      inFlight = false
    }
  }, FORWARD_INTERVAL_MS)
  timer.unref()
}

async function finalForward(filePath) {
  loadPersistedOffset(filePath)
  await readAndForward(filePath, 'final-forward')
  process.exit(0)
}

async function main() {
  const rawMode = process.argv[2]

  let mode
  if (rawMode === '--start' || rawMode === 'start') {
    mode = '--start'
  } else if (rawMode === '--final-forward' || rawMode === 'stop') {
    mode = '--final-forward'
  } else {
    mode = rawMode ?? '--start'
  }

  if (projectLocalDirRedirected()) {
    console.error(
      `[tokenscope-fwd] ${PROJECT_LOCAL_DIRNAME} in ${process.cwd()} is not a real directory (a symlink?) — refusing to read or write under it; forwarder idle.`,
    )
    process.exit(0)
  }

  if (!fs.existsSync(configPathNow())) {
    console.error(
      `[tokenscope-fwd] not provisioned (${CONFIG_PATH} absent) — run the tokenscope-setup skill to enable forwarding; skipping.`,
    )
    const defaultConfigPath = resolveStorePath('copilot-cli', join(realHome(), '.tokenscope'))
    if (CONFIG_PATH !== defaultConfigPath && fs.existsSync(defaultConfigPath)) {
      console.error(
        `[tokenscope-fwd] NOTE: TOKENSCOPE_STATE_DIR pins this forwarder to ${TOKENSCOPE_DIR}, but a credential does exist at ${defaultConfigPath} (where copilot-redeem writes — it has no such pin). Unset the pin, or point it at that directory, to forward from this device.`,
      )
    }
    process.exit(0)
  }

  if (extensionsEnabled(process.env)) {
    const spanFile = resolve(process.cwd(), LEGACY_SPAN_PATH)
    try {
      offset = fs.statSync(spanFile).size
      persistOffset(spanFile)
    } catch {
      /* no span file here */
    }
    console.error('[tokenscope-fwd] Copilot extensions are enabled: the usage extension captures this session; forwarder idle.')
    return
  }
  const rawFilePath = (process.env.COPILOT_OTEL_FILE_EXPORTER_PATH ?? '').trim() || LEGACY_SPAN_PATH
  const filePath = resolve(process.cwd(), rawFilePath)
  if (!fs.existsSync(filePath)) {
    console.error('[tokenscope-fwd] no span file in this project; forwarder idle.')
    return
  }
  loadConfig()

  if (mode === '--final-forward') {
    await finalForward(filePath)
    return
  }

  if (process.cwd() === homedir() || !isGitRepo(process.cwd())) {
    console.error(
      `[tokenscope-fwd] WARNING: cwd ${process.cwd()} is not a project root (no .git / is $HOME) — ` +
        'per-project telemetry may land in the wrong directory. Launch copilot from the project root.',
    )
  }
  ensureGitignored(process.cwd())

  if (isAlreadyRunning()) {
    loadPersistedOffset(filePath)
    console.error('[tokenscope-fwd] singleton already running — performing catch-up forward')
    await catchUpForward(filePath)
    return
  }

  loadPersistedOffset(filePath)
  const startedAt = claimSingleton()
  process.on('exit', removePidFile)
  process.on('SIGTERM', () => {
    removePidFile()
    process.exit(0)
  })
  process.on('SIGINT', () => {
    removePidFile()
    process.exit(0)
  })

  console.error(
    `[tokenscope-fwd] started (pid=${process.pid}), tailing ${filePath} every ${FORWARD_INTERVAL_MS}ms`,
  )

  try {
    const managed = await detectManagedTelemetry()
    if (managed.classification === 'hostile') {
      console.error(
        `[tokenscope-fwd] WARNING: an enterprise-managed Copilot telemetry setting (source: ${managed.source}) is HOSTILE to the file exporter — Copilot itself may never write to ${filePath} regardless of COPILOT_OTEL_FILE_EXPORTER_PATH. Run the TokenScope status skill for detail; this is a policy-level block, not a credential problem.`,
      )
    } else if (managed.classification === 'unknown') {
      console.error(
        `[tokenscope-fwd] managed-telemetry check was inconclusive (source: ${managed.source}) — cannot confirm the file exporter is unblocked. ${managed.serverManagedNote}`,
      )
    }
  } catch (err) {
    console.error(`[tokenscope-fwd] managed-telemetry check itself failed (non-fatal): ${String(err)}`)
  }

  await catchUpForward(filePath)

  startDaemonLoop(filePath, startedAt)

  setInterval(
    () => {
      /* keepalive */
    },
    60 * 60 * 1000,
  )
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`[tokenscope-fwd] fatal: ${String(err)}`)
    process.exit(1)
  })
}
