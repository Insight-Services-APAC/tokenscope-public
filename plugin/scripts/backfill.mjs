#!/usr/bin/env node

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname, sep } from 'node:path'
import { isMainModule } from './is-main.mjs'
import { execFileSync } from 'node:child_process'
import { encodeExportLogsServiceRequest } from './otlp-logs.mjs'
import {
  launchResourceAttrs,
  safeProcessEnv,
  trustedStateDir,
  claudeInstallStateDir,
  resolveScriptsDir,
  realHome,
} from './plugin-runtime.mjs'
import { assertConfinedPath } from './argv-guard.mjs'
import { assertSafeEndpoint, unsafeEndpointError } from './endpoint-guard.mjs'
import { resolveRepoRoot } from './tag-repo.mjs'
import { emitHelperSpawn, helperScriptName } from './emit-helper-spawn.mjs'
import { claudeConfigDir } from './claude-config-dir.mjs'
import { rerunWithCleanEnv } from './clean-node.mjs'

export { encodeExportLogsServiceRequest } from './otlp-logs.mjs'

const DEFAULT_SINCE_HOURS = 24
const DEFAULT_MAX_RECORDS = 5000
const HARD_MAX_RECORDS = 50000
const DEFAULT_MAX_WINDOW_HOURS = 48
const LIVE_SETTLE_MS = 15 * 60 * 1000
// why(provider): Azure Monitor replaces an event time older than two days with the time it arrived, which would book old usage on today.
const MAX_AGE_MS = 47 * 60 * 60 * 1000

// why(security): argv is model-composed, so --projects-dir may only narrow inside the passwd-home transcripts root
const defaultProjectsRoot = () => join(claudeConfigDir({ home: realHome() }), 'projects')

export function parseArgs(argv, { projectsRoot = defaultProjectsRoot() } = {}) {
  const out = {
    since: null,
    until: null,
    maxRecords: DEFAULT_MAX_RECORDS,
    maxWindowHours: DEFAULT_MAX_WINDOW_HOURS,
    projectsDir: null,
    allProjects: false,
    cwd: null,
    dryRun: false,
    json: false,
    jsonEmit: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case '--since':
        out.since = next()
        break
      case '--until':
        out.until = next()
        break
      case '--max-records':
        out.maxRecords = Number(next())
        break
      case '--max-window-hours':
        out.maxWindowHours = Number(next())
        break
      case '--projects-dir':
        out.projectsDir = assertConfinedPath(next() ?? '', { flag: '--projects-dir', roots: [projectsRoot] })
        break
      case '--all-projects':
        out.allProjects = true
        break
      case '--dry-run':
        out.dryRun = true
        break
      case '--json':
        out.json = true
        break
      case '--json-emit':
        out.jsonEmit = true
        break
      default:
        if (a && a.startsWith('--')) throw new Error(`unknown flag: ${a}`)
    }
  }
  return out
}

export function resolveBound(value, fallback, now) {
  if (value == null || value === '') return fallback
  const s = String(value).trim()
  const hoursMatch = /^(\d+(?:\.\d+)?)h?$/i.exec(s)
  if (hoursMatch) {
    return new Date(now.getTime() - Number(hoursMatch[1]) * 60 * 60 * 1000)
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date/duration: '${value}'`)
  return d
}

export function resolveWindow(opts, now = new Date()) {
  const until = resolveBound(opts.until, now, now)
  let since = resolveBound(
    opts.since,
    new Date(now.getTime() - DEFAULT_SINCE_HOURS * 60 * 60 * 1000),
    now,
  )
  if (since.getTime() > until.getTime()) {
    throw new Error('--since is after --until')
  }
  const maxWindowMs = Math.max(1, opts.maxWindowHours) * 60 * 60 * 1000
  let windowClamped = false
  if (until.getTime() - since.getTime() > maxWindowMs) {
    since = new Date(until.getTime() - maxWindowMs)
    windowClamped = true
  }
  return { since, until, windowClamped }
}

export function recordFromTranscriptLine(line) {
  let obj
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }
  if (!obj || obj.type !== 'assistant') return null
  const msg = obj.message
  if (!msg || typeof msg !== 'object') return null
  const usage = msg.usage
  if (!usage || typeof usage !== 'object') return null
  const ts = obj.timestamp
  if (typeof ts !== 'string') return null
  const tsDate = new Date(ts)
  if (Number.isNaN(tsDate.getTime())) return null

  const input = Number(usage.input_tokens ?? 0) || 0
  const output = Number(usage.output_tokens ?? 0) || 0
  const cacheRead = Number(usage.cache_read_input_tokens ?? 0) || 0
  const cacheCreation = Number(usage.cache_creation_input_tokens ?? 0) || 0
  const cacheCreation1h = Math.min(cacheCreation, Number(usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) || 0)
  if (input + output + cacheRead + cacheCreation <= 0) return null

  return {
    ts: tsDate.toISOString(),
    tsMs: tsDate.getTime(),
    model: typeof msg.model === 'string' ? msg.model : 'unknown',
    requestId: typeof obj.requestId === 'string' ? obj.requestId : (msg.id ?? null),
    claudeSessionId: typeof obj.sessionId === 'string' ? obj.sessionId : null,
    cwd: typeof obj.cwd === 'string' && obj.cwd ? obj.cwd : null,
    costUsd: typeof obj.costUSD === 'number' ? obj.costUSD : null,
    tokens: {
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_creation_tokens: cacheCreation,
      cache_creation_1h_tokens: cacheCreation1h,
    },
  }
}

export function cwdProjectSlug(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-')
}

const jsonlIn = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => join(dir, e.name))

function readable(dir, list) {
  try {
    return list(dir)
  } catch (err) {
    process.stderr.write(`[tokenscope] skipping unreadable transcript dir ${dir}: ${err?.code ?? err}\n`)
    return []
  }
}

const subdirs = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name))

// why(provider): Claude Code writes a helper's requests to <session>/subagents/agent-*.jsonl beside <session>.jsonl, under the parent session's id
function projectTranscripts(projectDir) {
  const helperDirs = subdirs(projectDir).map((d) => join(d, 'subagents')).filter((d) => existsSync(d))
  return [...jsonlIn(projectDir), ...helperDirs.flatMap((d) => readable(d, jsonlIn))]
}

export function listTranscriptFiles(projectOrAllProjectsDir) {
  const dir = projectOrAllProjectsDir
  if (!existsSync(dir)) return []
  return [dir, ...subdirs(dir)].flatMap((d) => readable(d, projectTranscripts))
}

// why(provider): Claude Code writes one transcript line per content block of a reply, all with the reply's request id and usage, and a forked session copies them under its own id. A request is one record: its first time, its largest counts.
export function foldRequests(records) {
  const byRequest = new Map()
  let noId = 0
  for (const r of records) {
    if (!r.requestId || !r.claudeSessionId) {
      noId += 1
      continue
    }
    const seen = byRequest.get(r.requestId)
    if (!seen) {
      byRequest.set(r.requestId, { ...r, tokens: { ...r.tokens } })
      continue
    }
    if (r.tsMs < seen.tsMs || (r.tsMs === seen.tsMs && r.claudeSessionId < seen.claudeSessionId)) {
      seen.tsMs = r.tsMs
      seen.ts = r.ts
      seen.claudeSessionId = r.claudeSessionId
    }
    for (const f of Object.keys(seen.tokens)) seen.tokens[f] = Math.max(seen.tokens[f], r.tokens[f])
    if (seen.cwd === null) seen.cwd = r.cwd
    if (seen.costUsd === null) seen.costUsd = r.costUsd
  }
  return { requests: [...byRequest.values()].sort((a, b) => a.tsMs - b.tsMs), noId }
}

export function collectRecords(files, since, until, maxRecords) {
  const sinceMs = since.getTime()
  const untilMs = until.getTime()
  const lines = []
  let filesScanned = 0
  for (const file of files) {
    let text
    try {
      const st = statSync(file)
      if (st.mtimeMs < sinceMs) continue
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    filesScanned++
    for (const line of text.split('\n')) {
      if (!line) continue
      const rec = recordFromTranscriptLine(line)
      if (rec) lines.push(rec)
    }
  }
  const within = (r) => r.tsMs >= sinceMs && r.tsMs <= untilMs
  // why(invariant): fold before the window: a request that straddles its start would otherwise get a later time, and a different one on each run.
  const inWindow = foldRequests(lines).requests.filter(within)
  const selected = inWindow.slice(0, maxRecords)
  return {
    selected,
    found: inWindow.length,
    capped: Math.max(0, inWindow.length - selected.length),
    filesScanned,
    noId: foldRequests(lines.filter(within)).noId,
  }
}

export function parseResourceAttrs(raw) {
  const out = {}
  if (typeof raw !== 'string') return out
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const k = pair.slice(0, eq).trim()
    const v = pair.slice(eq + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function kvList(attrs) {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: { stringValue: String(value) },
  }))
}

export function buildOtlpLogsPayload(records, resourceAttrs) {
  const resource = { attributes: kvList({ ...resourceAttrs, 'tokenscope.backfill': 'true' }) }
  const logRecords = records.map((r) => {
    const nanos = String(BigInt(r.tsMs) * 1000000n)
    const attributes = [
      { key: 'event.name', value: { stringValue: 'api_request' } },
      { key: 'model', value: { stringValue: r.model } },
      { key: 'input_tokens', value: { intValue: String(r.tokens.input_tokens) } },
      { key: 'output_tokens', value: { intValue: String(r.tokens.output_tokens) } },
      { key: 'cache_read_tokens', value: { intValue: String(r.tokens.cache_read_tokens) } },
      { key: 'cache_creation_tokens', value: { intValue: String(r.tokens.cache_creation_tokens) } },
      { key: 'cache_creation_1h_tokens', value: { intValue: String(r.tokens.cache_creation_1h_tokens) } },
    ]
    if (r.requestId) attributes.push({ key: 'request_id', value: { stringValue: r.requestId } })
    if (r.claudeSessionId)
      attributes.push({ key: 'session.id', value: { stringValue: r.claudeSessionId } })
    if (r.costUsd != null) attributes.push({ key: 'cost_usd', value: { doubleValue: r.costUsd } })
    return {
      timeUnixNano: nanos,
      observedTimeUnixNano: nanos,
      severityNumber: 9,
      severityText: 'INFO',
      body: { stringValue: 'api_request' },
      attributes,
    }
  })
  return {
    resourceLogs: [
      {
        resource,
        scopeLogs: [{ scope: { name: 'com.anthropic.claude_code' }, logRecords }],
      },
    ],
  }
}

export function mintBearer(pluginRoot, env, stateDirOverride = undefined, toolDirOverride = undefined) {
  const helper = join(pluginRoot, 'scripts', helperScriptName(process.platform))
  if (!existsSync(helper)) {
    throw new Error(`${helperScriptName(process.platform)} not found at ${helper} (is CLAUDE_PLUGIN_ROOT set?)`)
  }
  const underVitest =
    typeof globalThis.__vitest_worker__ === 'object' && globalThis.__vitest_worker__ !== null
  const stateDir = stateDirOverride ?? claudeInstallStateDir()
  if (underVitest && (stateDir === trustedStateDir() || stateDir.startsWith(trustedStateDir() + sep))) {
    throw new Error(
      'refusing to run the emit helper against the REAL state dir from a test — pass an explicit stateDir',
    )
  }
  const spawn = emitHelperSpawn({ helper, stateDir, tool: 'claude-code', env })
  if (!spawn) throw new Error('Windows PowerShell (powershell.exe) not found — cannot run the headers helper')
  if (toolDirOverride && process.platform !== 'win32') spawn.args.push('--tool-dir', toolDirOverride)
  let stdout
  try {
    stdout = execFileSync(spawn.file, spawn.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env,
      windowsHide: true,
    })
  } catch {
    throw new Error(
      'emission auth failed — /bearer did not return a token (instance may be revoked/expired). Run /tokenscope:status.',
    )
  }
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error('headers helper returned an unparseable bearer payload')
  }
  const auth = parsed && parsed.Authorization
  if (typeof auth !== 'string' || !auth)
    throw new Error('headers helper returned no Authorization header')
  return auth
}

function sumTokens(records) {
  const total = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, cache_creation_1h_tokens: 0 }
  for (const r of records) for (const f of Object.keys(total)) total[f] += r.tokens[f]
  return total
}

async function run(opts, env, now = new Date()) {
  if (!Number.isFinite(opts.maxRecords) || opts.maxRecords <= 0) {
    throw new Error('--max-records must be a positive number')
  }
  const maxRecords = Math.min(Math.floor(opts.maxRecords), HARD_MAX_RECORDS)
  const maxRecordsClamped = Math.floor(opts.maxRecords) > HARD_MAX_RECORDS
  if (!Number.isFinite(opts.maxWindowHours) || opts.maxWindowHours <= 0) {
    throw new Error('--max-window-hours must be a positive number')
  }

  const { since: askedSince, until: asked, windowClamped } = resolveWindow(opts, now)
  const oldest = new Date(now.getTime() - MAX_AGE_MS)
  if (asked.getTime() <= oldest.getTime()) {
    throw new Error('that period is more than 47 hours ago; Azure no longer accepts its times, so it cannot be backfilled')
  }
  const tooOld = askedSince.getTime() < oldest.getTime()
  const since = tooOld ? oldest : askedSince
  // why(invariant): usage from the last minutes may still be on its way live, and the server can only drop a double it already has.
  const settled = new Date(now.getTime() - LIVE_SETTLE_MS)
  const until = asked.getTime() > settled.getTime() ? settled : asked

  const projectsRoot = defaultProjectsRoot()
  let projectsDir, scope
  if (opts.projectsDir) {
    projectsDir = opts.projectsDir
    scope = `explicit:${projectsDir}`
  } else if (opts.allProjects) {
    projectsDir = projectsRoot
    scope = 'ALL-PROJECTS'
    process.stderr.write(
      "WARNING: --all-projects backfills EVERY project/CW transcript on this host under THIS instance. On a multi-CW host that mis-attributes other containers' sessions (untagged). Prefer the default (this project only) or --projects-dir.\n",
    )
  } else {
    const cwd = opts.cwd || process.cwd()
    projectsDir = join(projectsRoot, cwdProjectSlug(cwd))
    scope = `this-project:${cwd}`
    if (!existsSync(projectsDir)) {
      throw new Error(
        `No transcript dir for the current project (${projectsDir}). Pass --projects-dir <dir> for a specific project, or --all-projects to sweep every CW on this host (not recommended on a shared host).`,
      )
    }
  }
  const files = listTranscriptFiles(projectsDir)
  const { selected, found, capped, filesScanned, noId } = collectRecords(files, since, until, maxRecords)

  const resourceAttrs = parseResourceAttrs(env.OTEL_RESOURCE_ATTRIBUTES)
  const instanceId = resourceAttrs['tokenscope.instance_id'] ?? null

  const summary = {
    ok: true,
    dry_run: Boolean(opts.dryRun),
    window: { since: since.toISOString(), until: until.toISOString(), clamped: windowClamped || tooOld },
    scope,
    instance_id: instanceId,
    project_tagged: Boolean(resourceAttrs['project.code_hash']),
    files_scanned: filesScanned,
    records_found: found,
    records_selected: selected.length,
    records_capped: capped,
    skipped_no_request_id: noId,
    tokens_selected: sumTokens(selected),
    max_records: maxRecords,
    max_records_clamped: maxRecordsClamped,
    records_emitted: 0,
    provenance: 'tokenscope.backfill=true (non-reconciled / advisory: tier-2, telemetry-only)',
  }

  if (selected.length === 0) {
    summary.note = 'No api_request usage records in the window — nothing to backfill.'
    return summary
  }
  if (opts.dryRun) {
    summary.note = 'Dry run — nothing emitted. Re-run without --dry-run to backfill.'
    return summary
  }

  const endpoint = (env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? '').trim()
  if (!endpoint) {
    throw new Error(
      'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT not set — provision emit via the tokenscope-setup MCP prompt and bind the repo via the project MCP prompt first.',
    )
  }
  try {
    assertSafeEndpoint(endpoint, { allowLoopback: true })
  } catch (err) {
    throw unsafeEndpointError('OTLP endpoint', err)
  }
  if (!instanceId) {
    throw new Error('tokenscope.instance_id missing from OTEL_RESOURCE_ATTRIBUTES — not enrolled.')
  }
  // why(security): the helper path comes from the confined plugin root, not a raw env value a repository can set
  const pluginRoot = dirname(resolveScriptsDir())
  const authorization = mintBearer(pluginRoot, env, opts.stateDir, opts.toolDir)

  // why(provider): the Azure DCR rejects OTLP/JSON with HTTP 415; protobuf is the only accepted encoding
  const encoding = opts.jsonEmit ? 'otlp/json' : 'otlp/protobuf'
  summary.encoding = encoding

  // why(provider): Azure rejects POSTs over 1 MB (HTTP 413); 500 records per request keeps a typical batch well under it.
  const BATCH = 500
  let emitted = 0
  for (let i = 0; i < selected.length; i += BATCH) {
    const slice = selected.slice(i, i + BATCH)
    const payload = buildOtlpLogsPayload(slice, resourceAttrs)
    const body = opts.jsonEmit ? JSON.stringify(payload) : encodeExportLogsServiceRequest(payload)
    const contentType = opts.jsonEmit ? 'application/json' : 'application/x-protobuf'
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': contentType, authorization },
      body,
      signal: AbortSignal.timeout(30_000),
      // why(security): never follow redirects; the scheme guard checked only this URL
      redirect: 'error',
    })
    if (res.status >= 200 && res.status < 300) {
      emitted += slice.length
      continue
    }
    const bodyText = await res.text().catch(() => '')
    summary.ok = false
    summary.http_status = res.status
    summary.records_emitted = emitted
    summary.error =
      res.status === 415
        ? `Ingest endpoint rejected ${encoding} (HTTP 415) — the Azure DCR accepts OTLP protobuf only.${opts.jsonEmit ? ' Drop --json-emit to send protobuf.' : ''} Emitted ${emitted}/${selected.length} before this batch.`
        : `Ingest POST failed (HTTP ${res.status}) on batch at offset ${i}. ${bodyText.slice(0, 200)} Emitted ${emitted}/${selected.length}.`
    return summary
  }

  summary.records_emitted = emitted
  summary.http_status = 204
  summary.note = `Re-emitted ${emitted} record(s) over OTLP (${encoding}) in ${Math.ceil(selected.length / BATCH)} batch(es). The server leaves out requests it already has, so a repeat adds nothing. Backfilled spend is marked non-reconciled (advisory). Allow ~5-10 min before it shows.`
  return summary
}

export function withLaunchResourceAttrs(env, cwd, resolve = launchResourceAttrs) {
  return { ...env, OTEL_RESOURCE_ATTRIBUTES: resolve(resolveRepoRoot(cwd) ?? cwd) }
}

const isMain = isMainModule(import.meta.url)
if (isMain) {
  rerunWithCleanEnv()
  ;(async () => {
    try {
      const opts = parseArgs(process.argv.slice(2))
      const env = withLaunchResourceAttrs(safeProcessEnv(), opts.cwd || process.cwd())
      const summary = await run(opts, env)
      if (opts.json) {
        console.log(JSON.stringify(summary))
      } else {
        console.log(JSON.stringify(summary, null, 2))
      }
      process.exit(summary.ok ? 0 : 1)
    } catch (err) {
      console.log(
        JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      )
      process.exit(1)
    }
  })()
}

export { run }
