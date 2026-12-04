// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/copilot-usage.mjs. Re-generate with: npm run sync:copilot-plugin
import fs from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
  KV,
  safeNonNegNumber,
  resolveTimeUnixNano,
  buildCopilotOtlpPayload,
  encodeExportLogsServiceRequest,
} from './otlp-logs.mjs'
import {
  TOKENSCOPE_DIR,
  legacyForwarderActive,
  isProvisioned,
  loadConfig,
  mintBearer,
  httpsPost,
  postWithRetry,
  resolveGithubOrg,
  resolveProjectCodeHash,
} from './copilot-emit.mjs'
import { findFolderActivity } from './tokenscope-project.mjs'
import { recordLastSession } from './copilot-session.mjs'

export const EMITTER = 'extension'
export const SPOOL_DIRNAME = 'copilot-usage-spool'
const SHADOW_DIRNAME = 'copilot-usage-shadow'
const BATCH_MAX = 200
const SPOOL_MAX_AGE_MS = 7 * 24 * 3600 * 1000
const DRIFT_DIRNAME = 'copilot-usage-drift'
const DRIFT_MAX_AGE_MS = SPOOL_MAX_AGE_MS
const STICKY_DRIFT = new Set(['contract', 'persist', 'poison'])
export const HEARTBEAT_MS = 30_000
export const WRITER_STALE_MS = Math.max(2.5 * HEARTBEAT_MS, 150_000)
export const WRITER_ID = `w${randomBytes(6).toString('hex')}`
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

const hashId = (prefix, ...parts) =>
  prefix + createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32)

export function usageRequestId(data, eventId) {
  const raw = data?.apiCallId || data?.providerCallId || data?.serviceRequestId || eventId
  return raw ? hashId('cu', String(raw)) : null
}

export function querySourceFor(data) {
  const t = typeof data?.interactionType === 'string' ? data.interactionType : ''
  if (t === '' || t === 'conversation-agent' || t === 'conversation-subagent') return 'main'
  return t.replace(/^conversation-/, '').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'auto'
}

export function isoToUnixNano(iso) {
  return resolveTimeUnixNano(typeof iso === 'string' ? iso : null)
}

export function countInt(v) {
  if (v == null) return '0'
  const n = Number(v)
  return Number.isSafeInteger(n) && n >= 0 ? String(n) : null
}

export function encodable(entry, surface = 'cli') {
  try {
    for (const b of buildBatches([entry], 'encodable-check', { surface })) encodeExportLogsServiceRequest(b.payload)
    return true
  } catch {
    return false
  }
}

function record(eventName, timeUnixNano, attributes) {
  return {
    timeUnixNano,
    observedTimeUnixNano: timeUnixNano,
    severityNumber: 9,
    severityText: 'INFO',
    body: { stringValue: eventName },
    attributes: [KV('event.name', eventName), ...attributes],
  }
}

const USAGE_COUNT_FIELDS = ['inputTokens', 'outputTokens', 'cacheWriteTokens', 'cacheReadTokens']

export function invalidUsageCounts(data) {
  return USAGE_COUNT_FIELDS.filter((k) => countInt(data?.[k]) == null)
}

export function mapUsageEvent(event, sessionId) {
  if (event?.type !== 'assistant.usage' || !SAFE_ID.test(String(sessionId ?? ''))) return null
  const d = event.data ?? {}
  if (safeNonNegNumber(d.inputTokens) == null && safeNonNegNumber(d.outputTokens) == null) return null
  const requestId = usageRequestId(d, event.id)
  if (!requestId) return null
  const [input, output, cacheWrite, cacheRead] = USAGE_COUNT_FIELDS.map((k) => countInt(d[k]) ?? '0')
  const attrs = [
    KV('request_id', requestId),
    KV('model', String(d.model || 'unknown').slice(0, 128)),
    KV('session.id', sessionId),
    KV('input_tokens', input, 'intValue'),
    KV('output_tokens', output, 'intValue'),
    KV('cache_creation_tokens', cacheWrite, 'intValue'),
    KV('cache_read_tokens', cacheRead, 'intValue'),
    KV('query_source', querySourceFor(d)),
  ]
  const nanoAiu = safeNonNegNumber(d.copilotUsage?.totalNanoAiu)
  if (nanoAiu != null) attrs.push(KV('github.copilot.nano_aiu', String(nanoAiu), 'doubleValue'))
  return record('api_request', isoToUnixNano(event.timestamp), attrs)
}

export function signalRecord(requestId, sessionId, timeUnixNano, signals) {
  const sig = Object.entries(signals)
    .filter(([, v]) => v != null && countInt(v) != null)
    .map(([k, v]) => KV(`sig.${k}`, countInt(v), 'intValue'))
  if (!sig.length || !SAFE_ID.test(String(sessionId ?? ''))) return null
  return record('usage_signal', timeUnixNano, [
    KV('request_id', requestId),
    KV('session.id', sessionId),
    ...sig,
  ])
}

export function ctxPct(info) {
  const used = safeNonNegNumber(info?.currentTokens)
  const limit = safeNonNegNumber(info?.tokenLimit)
  return used != null && limit ? Math.min(100, Math.round((used / limit) * 100)) : null
}

export function emitMode(env = process.env) {
  return legacyForwarderActive(env) ? 'shadow' : 'send'
}

export function surfaceOf(env = process.env) {
  return env.AI_AGENT === 'github_copilot_app_agent' ? 'app' : 'cli'
}

const heartbeatPath = (dir, writerId) => join(dir, `.hb-${writerId}`)

export function touchHeartbeat(dir, writerId = WRITER_ID) {
  try {
    ensureDir(dir)
    fs.writeFileSync(heartbeatPath(dir, writerId), '', { mode: 0o600 })
  } catch {
    /* best-effort */
  }
}

function writerLive(dir, token, fileMtimeMs, now) {
  if (/^\d+$/.test(token)) return now - fileMtimeMs < WRITER_STALE_MS
  try {
    return now - fs.statSync(heartbeatPath(dir, token)).mtimeMs < WRITER_STALE_MS
  } catch {
    return false
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
}

// why(invariant): a read error must throw: an empty result would be kept as all delivered and the file deleted.
function readLines(path) {
  const entries = []
  let dropped = 0
  for (const l of fs.readFileSync(path, 'utf8').split('\n')) {
    if (!l) continue
    try {
      entries.push(JSON.parse(l))
    } catch {
      dropped += 1
    }
  }
  return { entries, dropped }
}

export function readUsageDrift(stateDir = TOKENSCOPE_DIR, now = Date.now()) {
  const dir = join(stateDir, DRIFT_DIRNAME)
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return null
  }
  let latest = null
  let sessions = 0
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const d = JSON.parse(fs.readFileSync(join(dir, n), 'utf8'))
      const t = Date.parse(d?.ts)
      if (!Number.isFinite(t) || now - t > DRIFT_MAX_AGE_MS) continue
      sessions += 1
      if (!latest || t > Date.parse(latest.ts)) latest = d
    } catch {
      /* cleared or torn mid-read */
    }
  }
  return latest ? { ...latest, sessions } : null
}

export function createSpool({ stateDir = TOKENSCOPE_DIR, sessionId, writerId = WRITER_ID, now = Date.now } = {}) {
  const dir = join(stateDir, SPOOL_DIRNAME)
  const own = join(dir, `${sessionId}.${writerId}.jsonl`)
  return {
    dir,
    path: own,
    append(entries) {
      if (!entries.length) return
      ensureDir(dir)
      fs.appendFileSync(own, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
    },
    claim() {
      let names
      try {
        names = fs.readdirSync(dir)
      } catch (err) {
        if (err?.code === 'ENOENT') return []
        throw err
      }
      const files = []
      for (const name of names) {
        const full = join(dir, name)
        if (name.startsWith('.hb-')) {
          try {
            if (now() - fs.statSync(full).mtimeMs > SPOOL_MAX_AGE_MS) fs.rmSync(full, { force: true })
          } catch {
            /* raced with its writer or another pruner */
          }
          continue
        }
        const m = name.match(/^(.+)\.(\d+|w[0-9a-f]+)\.jsonl$/)
        if (!m) continue
        const mine = m[2] === writerId
        if (!mine) {
          let st
          try {
            st = fs.statSync(full)
          } catch {
            continue
          }
          if (writerLive(dir, m[2], st.mtimeMs, now())) continue
          if (now() - st.mtimeMs > SPOOL_MAX_AGE_MS) {
            fs.rmSync(full, { force: true })
            continue
          }
        }
        const base = m[1].replace(/\.claimed-[0-9a-f]+$/, '')
        const adopted = join(dir, `${base}.claimed-${randomBytes(4).toString('hex')}.${writerId}.jsonl`)
        try {
          fs.renameSync(full, adopted)
          files.push(adopted)
        } catch {
          /* another adopter won */
        }
      }
      return files
    },
    read: readLines,
    retain(path, entries) {
      if (!entries.length) {
        fs.rmSync(path, { force: true })
        return
      }
      const { atime, mtime } = fs.statSync(path)
      const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`
      fs.writeFileSync(tmp, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
      fs.utimesSync(tmp, atime, mtime)
      fs.renameSync(tmp, path)
    },
  }
}

const recordSession = (r) => (r?.attributes ?? []).find((a) => a?.key === 'session.id')?.value?.stringValue ?? null

const groupKey = (e, surface) => `${e.h ?? ''}\u0000${e.o ?? ''}\u0000${e.s ?? surface}\u0000${e.a ?? ''}`

// why(security): instance_id comes from the store at send time only, never from an event or the spool.
export function buildBatches(entries, instanceId, { surface = 'cli' } = {}) {
  const groups = new Map()
  for (const e of entries) {
    const k = groupKey(e, surface)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(e)
  }
  const out = []
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += BATCH_MAX) {
      const slice = group.slice(i, i + BATCH_MAX)
      const payload = buildCopilotOtlpPayload(
        slice.map((e) => e.r),
        instanceId,
        slice[0].h,
        { githubOrg: slice[0].o, activity: slice[0].a ?? null },
      )
      payload.resourceLogs[0].resource.attributes.push(
        KV('tokenscope.emitter', EMITTER),
        KV('copilot.surface', slice[0].s ?? surface),
      )
      out.push({ entries: slice, payload })
    }
  }
  return out
}

export function createUsageEmitter(opts = {}) {
  const env = opts.env ?? process.env
  const stateDir = opts.stateDir ?? TOKENSCOPE_DIR
  const mode = opts.mode ?? emitMode(env)
  const surface = opts.surface ?? surfaceOf(env)
  const log = opts.log ?? (() => {})
  const provisioned = opts.isProvisioned ?? isProvisioned
  const load = opts.loadConfig ?? loadConfig
  const post = opts.post ?? httpsPost
  const mint = opts.mint ?? mintBearer
  const resolveHash = opts.resolveProjectCodeHash ?? ((cwd) => resolveProjectCodeHash(null, { cwd }))
  const resolveOrg = opts.resolveGithubOrg ?? ((cwd) => resolveGithubOrg({ cwd }))
  const resolveActivity = opts.resolveFolderActivity ?? ((cwd) => findFolderActivity(cwd))
  const noteSession = opts.recordLastSession ?? ((id, dir) => recordLastSession(id, dir, stateDir))
  const debounceMs = opts.debounceMs ?? 5_000
  const retryMaxMs = opts.retryMaxMs ?? 5 * 60_000
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS
  const writerId = opts.writerId ?? WRITER_ID
  const nowFn = opts.now ?? Date.now

  let sessionId = opts.sessionId ?? null
  let cwd = opts.cwd ?? process.cwd()
  let stamp = null
  let spool = null
  let lastInfo = null
  let turns = 0
  let mcpCount = null
  let timer = null
  let inflight = null
  let retries = 0
  let closed = false
  let shadowPruned = false
  let driftPruned = false
  let heartbeat = null
  let lastCheckpointNano = null
  let recordedNanoSinceCheckpoint = 0

  const stamps = () => (stamp ??= { h: resolveHash(cwd) ?? null, o: resolveOrg(cwd) ?? null, a: resolveActivity(cwd) ?? null })

  function persist(records) {
    if (!records.length || !sessionId || !provisioned()) return
    const { h, o, a } = stamps()
    const entries = records.map((r) => ({ r, h, o, a, s: surface }))
    if (mode === 'shadow') {
      const dir = join(stateDir, SHADOW_DIRNAME)
      ensureDir(dir)
      if (!shadowPruned) {
        shadowPruned = true
        for (const n of fs.readdirSync(dir)) {
          try {
            if (nowFn() - fs.statSync(join(dir, n)).mtimeMs > SPOOL_MAX_AGE_MS) fs.rmSync(join(dir, n), { force: true })
          } catch {
            /* raced with another pruner */
          }
        }
      }
      fs.appendFileSync(
        join(dir, `${sessionId}.jsonl`),
        entries.map((e) => JSON.stringify({ ...e, surface: e.s })).join('\n') + '\n',
        { mode: 0o600 },
      )
      return
    }
    spool ??= createSpool({ stateDir, sessionId, writerId, now: nowFn })
    startHeartbeat()
    spool.append(entries)
    schedule()
  }

  function startHeartbeat() {
    if (heartbeat || !spool) return
    touchHeartbeat(spool.dir, writerId)
    heartbeat = setInterval(() => touchHeartbeat(spool.dir, writerId), heartbeatMs)
    heartbeat.unref?.()
  }

  function recordDrift(drift) {
    const dir = join(stateDir, DRIFT_DIRNAME)
    const own = SAFE_ID.test(String(sessionId ?? '')) ? sessionId : 'pending'
    const path = join(dir, `${own}.json`)
    let prior = null
    try {
      prior = JSON.parse(fs.readFileSync(path, 'utf8'))
    } catch {
      /* none yet, or unreadable: nothing known to keep */
    }
    const priorSticky = STICKY_DRIFT.has(prior?.kind)
    try {
      if (!drift) {
        if (prior && !priorSticky) fs.rmSync(path, { force: true })
        return
      }
      if (priorSticky && !STICKY_DRIFT.has(drift.kind)) return
      ensureDir(dir)
      if (!driftPruned) {
        driftPruned = true
        for (const n of fs.readdirSync(dir)) {
          try {
            if (nowFn() - fs.statSync(join(dir, n)).mtimeMs > DRIFT_MAX_AGE_MS) fs.rmSync(join(dir, n), { force: true })
          } catch {
            /* raced with another pruner */
          }
        }
      }
      const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`
      fs.writeFileSync(tmp, JSON.stringify({ ts: new Date(nowFn()).toISOString(), session: sessionId, ...drift }) + '\n', {
        mode: 0o600,
      })
      fs.renameSync(tmp, path)
      log(`usage drift: ${JSON.stringify(drift)}`)
    } catch {
      /* diagnostics only */
    }
  }

  function onCheckpoint(d) {
    const total = safeNonNegNumber(d.totalNanoAiu)
    if (total == null) return
    if (lastCheckpointNano != null && total >= lastCheckpointNano) {
      const expected = total - lastCheckpointNano
      const recorded = recordedNanoSinceCheckpoint
      if (recorded < expected * 0.99) {
        recordDrift({ kind: 'shortfall', expected_nano_aiu: expected, recorded_nano_aiu: recorded })
      } else if (recorded > expected * 1.01) {
        recordDrift({ kind: 'excess', expected_nano_aiu: expected, recorded_nano_aiu: recorded })
      } else {
        recordDrift(null)
      }
    }
    lastCheckpointNano = total
    recordedNanoSinceCheckpoint = 0
  }

  function schedule(delayMs = debounceMs) {
    if (timer || closed || mode !== 'send') return
    timer = setTimeout(() => {
      timer = null
      flush().catch(() => {})
    }, delayMs)
    timer.unref?.()
  }

  function afterFlush(failed) {
    if (!failed) {
      retries = 0
      return
    }
    retries += 1
    schedule(Math.min(debounceMs * 2 ** retries, retryMaxMs))
  }

  async function sendAll() {
    if (!provisioned()) return { sent: 0, kept: 0 }
    spool ??= createSpool({ stateDir, sessionId: sessionId ?? 'pending', writerId, now: nowFn })
    startHeartbeat()
    const cfg = load()
    let sent = 0
    let ownSent = false
    let kept = 0
    for (const path of spool.claim()) {
      let read
      try {
        read = spool.read(path)
      } catch (err) {
        log(`spool read failed, kept: ${err?.message ?? String(err)}`)
        kept += 1
        continue
      }
      const pending = read.entries.filter((e) => encodable(e, surface))
      const lost = read.dropped + read.entries.length - pending.length
      if (lost) {
        log(`dropped ${lost} spooled record(s) that cannot be sent`)
        recordDrift({ kind: 'poison', dropped: lost })
      }
      const failed = []
      for (const batch of buildBatches(pending, cfg.instance_id, { surface })) {
        try {
          const res = await postWithRetry(
            cfg.logs_endpoint,
            encodeExportLogsServiceRequest(batch.payload),
            mint,
            post,
          )
          if (res.status >= 200 && res.status < 300) {
            sent += batch.entries.length
            if (!ownSent && batch.entries.some((e) => recordSession(e.r) === sessionId)) ownSent = true
          } else {
            log(`post rejected: HTTP ${res.status}`)
            failed.push(...batch.entries)
          }
        } catch (err) {
          log(`post failed: ${err?.message ?? String(err)}`)
          failed.push(...batch.entries)
        }
      }
      kept += failed.length
      spool.retain(path, failed)
    }
    if (ownSent && sessionId) noteSession(sessionId, cwd)
    return { sent, kept }
  }

  function flush() {
    if (mode !== 'send') return Promise.resolve({ sent: 0, kept: 0 })
    inflight ??= sendAll()
      .finally(() => {
        inflight = null
      })
      .then(
        (r) => {
          afterFlush(r.kept > 0)
          return r
        },
        (err) => {
          afterFlush(true)
          throw err
        },
      )
    return inflight
  }

  function onEvent(event) {
    if (!event || typeof event.type !== 'string') return
    const d = event.data ?? {}
    switch (event.type) {
      case 'session.context_changed':
        if (typeof d.cwd === 'string' && d.cwd && d.cwd !== cwd) {
          cwd = d.cwd
          stamp = null
        }
        return
      case 'session.usage_info':
        lastInfo = d
        return
      case 'session.usage_checkpoint':
        onCheckpoint(d)
        return
      case 'session.mcp_servers_loaded':
        if (Array.isArray(d.servers)) mcpCount = d.servers.filter((s) => s?.status === 'connected').length
        return
      case 'assistant.turn_start':
        turns += 1
        return
      case 'assistant.usage': {
        const r = mapUsageEvent(event, sessionId)
        if (!r) {
          log('assistant.usage without token counts or ids — event contract changed? not recorded')
          recordDrift({ kind: 'contract', event_keys: Object.keys(d).slice(0, 40) })
          return
        }

        const invalid = invalidUsageCounts(d)
        if (invalid.length) {
          recordDrift({ kind: 'contract', invalid })
        }
        const out = [r]
        const pct = event.agentId ? null : ctxPct(lastInfo)
        const reqId = r.attributes.find((a) => a.key === 'request_id').value.stringValue
        const s = signalRecord(`${reqId}-ctx`, sessionId, r.timeUnixNano, { ctx_pct: pct })
        if (s) out.push(s)
        try {
          persist(out)
        } catch (err) {
          recordDrift({ kind: 'persist', error: String(err?.code ?? err?.message ?? err).slice(0, 80) })
          throw err
        }
        recordedNanoSinceCheckpoint += safeNonNegNumber(d.copilotUsage?.totalNanoAiu) ?? 0
        return
      }
      case 'session.idle': {
        if (turns > 0) {
          const s = signalRecord(
            hashId('ct', sessionId, event.id ?? event.timestamp ?? ''),
            sessionId,
            isoToUnixNano(event.timestamp),
            { turn_count: turns, mcp_count: mcpCount },
          )
          turns = 0
          try {
            if (s) persist([s])
          } catch (err) {
            recordDrift({ kind: 'persist', error: String(err?.code ?? err?.message ?? err).slice(0, 80) })
          }
        }
        flush().catch(() => {})
        return
      }
    }
  }

  return {
    get mode() {
      return mode
    },
    attach(id) {
      sessionId = id
    },
    onEvent,
    flush,
    async close() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = null
      try {
        let sent = 0
        let last = { sent: 0, kept: 0 }
        for (let pass = 0; pass < 3; pass++) {
          last = await flush().catch(() => ({ sent: 0, kept: 0 }))
          sent += last.sent
          if (!spool || !fs.existsSync(spool.path)) break
        }
        return { sent, kept: last.kept }
      } finally {
        if (heartbeat) clearInterval(heartbeat)
        heartbeat = null
        if (spool) fs.rmSync(heartbeatPath(spool.dir, writerId), { force: true })
      }
    },
  }
}
