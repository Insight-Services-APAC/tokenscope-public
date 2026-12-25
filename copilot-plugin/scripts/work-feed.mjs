// SYNC NOTE: Auto-generated copy for standalone copilot-plugin distribution. Source: plugin/scripts/work-feed.mjs. Re-generate with: npm run sync:copilot-plugin
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, normalize, relative } from 'node:path'
import { randomBytes } from 'node:crypto'
import { SAFE_GIT_FLAGS, safeGitEnv, trustedGitPath } from './trusted-git.mjs'
import {
  applyReply,
  classifyCommand,
  commandSegments,
  emptyState,
  isCommitCommand,
  isReadOnlyCommand,
  insideCheckout,
  releaseOffStop,
  sanitizeState,
  step,
  workItemFromBranch,
} from './work-detect.mjs'
import { detectionEffective, postWork, readCachedRules, readSettingsCache, refreshSettingsCache, resolveCredential } from './work-client.mjs'
import { FINGERPRINT, readRepoFingerprint } from './repo-fingerprint.mjs'
import { ACTIVITY, SOURCE, WORK_RULES, evaluateRules } from './work-rules.mjs'

// why(security): reads git metadata (branch, remote name, commit subject, file paths) and PR labels through absolute binaries; never file contents, diffs or prompts.

const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/
const DIR = 'work-detect'
const KEEP_STATES = 60
const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'trunk', 'HEAD'])
const RETRY_AFTER_MS = 60_000
const GIT_TIMEOUT_MS = 2000
const GH_TIMEOUT_MS = 2500
const GH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin', '/opt/local/bin']

export function statePath(dir, sessionId) {
  return join(dir, DIR, `${sessionId}.json`)
}

function boundedMap(raw, max, valid) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw).slice(-max)) if (valid(v)) out[k.slice(0, 300)] = v
  return out
}

// why(invariant): unsent stretches wait until delivered; the bound only keeps the state file small, sized past a day of activity changes, and an entry already past the server's 24-hour window is still sent so the server counts it as a late drop.
const OUTBOX_MAX = 200

// why(invariant): a read-only command a default rule gives an activity other than Review (a CI log is Support) is labelled like any command; one that would be Review stays a read, so a reading session still ends as Review.
function defaultLabelsIt(command, rules) {
  const act = classifyCommand(command, rules)?.activity
  return !!act && act !== ACTIVITY.review
}
const SHORT = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null)

function sanitizeOutbox(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const e of raw.slice(-OUTBOX_MAX)) {
    const from = SHORT(e?.from, 40)
    const activity = SHORT(e?.activity, 120)
    // why(invariant): a stretch with no activity ends the label before it, so an unsent one is kept and retried in order like any other.
    const clears = e?.activity === null
    if (!from || !Number.isFinite(Date.parse(from)) || (!activity && !clears)) continue
    const entry = { from, activity: clears ? null : activity, source: SOURCE, key: SHORT(e.key, 400) ?? '' }
    for (const k of clears ? ['work_item'] : ['work_item', 'use_case']) if (SHORT(e[k], 120)) entry[k] = e[k].slice(0, 120)
    if (typeof e.repo === 'string' && FINGERPRINT.test(e.repo)) entry.repo = e.repo
    out.push(entry)
  }
  return out
}

function sanitizeSess(raw) {
  const first = SHORT(raw?.firstFrom, 40)
  return {
    firstFrom: first && Number.isFinite(Date.parse(first)) ? first : null,
    reads: Number.isFinite(raw?.reads) ? Math.min(Math.max(0, Math.floor(raw.reads)), 1e6) : 0,
    commands: Number.isFinite(raw?.commands) ? Math.min(Math.max(0, Math.floor(raw.commands)), 1e6) : 0,
    other: raw?.other === true,
    sent: raw?.sent === true,
  }
}

export function loadState(dir, sessionId) {
  let raw
  try {
    raw = JSON.parse(readFileSync(statePath(dir, sessionId), 'utf8'))
  } catch {
    raw = null
  }
  const engine = raw?.engine ? sanitizeState(raw.engine) : emptyState()
  return {
    engine,
    repo: boundedMap(raw?.repo, 8, (v) => v === null || typeof v === 'string'),
    pr: boundedMap(raw?.pr, 24, (v) => v && typeof v === 'object' && Array.isArray(v.labels)),
    holdUntil: Number.isFinite(raw?.holdUntil) ? raw.holdUntil : 0,
    offSince: Number.isFinite(raw?.offSince) ? raw.offSince : 0,
    outbox: sanitizeOutbox(raw?.outbox),
    sess: sanitizeSess(raw?.sess),
    sentKey: raw && Object.hasOwn(raw, 'sentKey') ? (typeof raw.sentKey === 'string' ? raw.sentKey : null) : (engine.key ?? null),
    lastFrom: Number.isFinite(raw?.lastFrom) ? raw.lastFrom : 0,
    tool: typeof raw?.tool === 'string' ? raw.tool : null,
    instance: typeof raw?.instance === 'string' ? raw.instance : null,
    cursor: sanitizeCursor(raw?.cursor),
  }
}

const CURSOR_IDS = 200

function sanitizeCursor(c) {
  const offset = Number.isSafeInteger(c?.offset) && c.offset >= 0 ? c.offset : 0
  const ids = Array.isArray(c?.ids) ? c.ids.filter((x) => typeof x === 'string' && x.length <= 100).slice(-CURSOR_IDS) : []
  return { offset, ids }
}

export function saveState(dir, sessionId, envelope) {
  const path = statePath(dir, sessionId)
  try {
    const fresh = !existsSync(path)
    mkdirSync(join(dir, DIR), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
    writeFileSync(tmp, `${JSON.stringify(envelope)}\n`, { mode: 0o600 })
    renameSync(tmp, path)
    if (fresh) pruneStates(join(dir, DIR))
    return true
  } catch {
    // absent-ok: git, gh or the state file being unavailable means no detection for this event
    return false
  }
}

function pruneStates(folder) {
  try {
    const files = readdirSync(folder)
      .filter((n) => n.endsWith('.json'))
      .map((n) => ({ n, m: statSync(join(folder, n)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
    const now = Date.now()
    for (const f of files.slice(KEEP_STATES)) pruneOne(join(folder, f.n), now - f.m >= STRANDED_MAX_AGE_MS)
  } catch {
    // why(invariant): pruning old state is housekeeping and never fails an event
  }
}

// why(invariant): a state still holding undelivered stretches is recovery's only copy until recovery stops looking (STRANDED_MAX_AGE_MS), so only an empty or expired one is pruned, and only under its session's lock, taken here without waiting: a session in use is skipped, and none can save between the check and the delete.
function pruneOne(path, expired) {
  const lock = `${path}.lock`
  try {
    mkdirSync(lock, { mode: 0o700 })
  } catch {
    // absent-ok: the session holds its lock, so its state is in use and stays
    return
  }
  try {
    writeFileSync(join(lock, 'owner'), `prune.${process.pid}.${randomBytes(6).toString('hex')}`, { mode: 0o600 })
    if (expired || !hasOutbox(path)) rmSync(path, { force: true })
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
}

function hasOutbox(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(raw?.outbox) && raw.outbox.length > 0
  } catch {
    // absent-ok: a state that cannot be read holds nothing recovery could send, so it may be pruned
    return false
  }
}

export async function releaseOffStopForSession(dir, sessionId) {
  if (!SESSION_ID.test(String(sessionId ?? ''))) return
  if (!existsSync(statePath(dir, sessionId))) return
  await withSessionLock(
    dir,
    sessionId,
    () => {
      const s = loadState(dir, sessionId)
      if (s.engine.stop === 'off') saveState(dir, sessionId, { ...s, engine: releaseOffStop(s.engine), offSince: 0 })
    },
    { waitMs: RELEASE_WAIT_MS },
  )
}

const STRANDED_MAX_AGE_MS = 24 * 60 * 60 * 1000
const STRANDED_IDLE_MS = 30 * 60 * 1000
const STRANDED_SESSIONS = 5
const STRANDED_BUDGET_MS = 10_000

// why(invariant): a session that ended while the server could not be reached keeps its unsent stretches (its Review among them), and no later turn of it will send them; a later session of the same tool and device instance sends them under that session's lock, with that session's id and times, in order: only sessions idle half an hour (so a live one never waits on it), at most a few a day old, within a few seconds in all.
export async function deliverStrandedStretches({ tool, dir, env = {}, fetchImpl, now = Date.now(), skipSessionId = null } = {}) {
  let names
  try {
    names = readdirSync(join(dir, DIR))
  } catch {
    // absent-ok: no state folder means no session has anything waiting
    return 0
  }
  const candidates = []
  for (const n of names) {
    const id = n.endsWith('.json') ? n.slice(0, -'.json'.length) : null
    if (!id || id === skipSessionId || !SESSION_ID.test(id)) continue
    let m
    try {
      m = statSync(join(dir, DIR, n)).mtimeMs
    } catch {
      // absent-ok: a state file that went away has nothing to send
      continue
    }
    if (now - m < STRANDED_MAX_AGE_MS && now - m >= STRANDED_IDLE_MS) candidates.push({ id, m })
  }
  candidates.sort((a, b) => b.m - a.m)
  const instance = resolveCredential({ tool, dir, env }).instanceId ?? null
  if (!instance) return 0
  const deadline = Date.now() + STRANDED_BUDGET_MS
  let tried = 0
  for (const { id } of candidates) {
    if (tried >= STRANDED_SESSIONS || Date.now() >= deadline) break
    const peek = loadState(dir, id)
    if (peek.tool !== tool || peek.instance !== instance || !peek.outbox.length) continue
    tried += 1
    await withSessionLock(
      dir,
      id,
      async () => {
        const s = loadState(dir, id)
        if (s.tool !== tool || s.instance !== instance || !s.outbox.length) return
        await finishEvent({ ...s, outbox: [...s.outbox] }, { tool, dir, env, sessionId: id, fetchImpl, now, deadline }, null, 'nothing-to-send')
      },
      { waitMs: RELEASE_WAIT_MS },
    )
  }
  return tried
}

export async function releaseAllOffStops(dir) {
  let names
  try {
    names = readdirSync(join(dir, DIR))
  } catch {
    // absent-ok: no state folder means no session has a stop to release
    return
  }
  for (const n of names) {
    if (n.endsWith('.json')) await releaseOffStopForSession(dir, n.slice(0, -'.json'.length))
  }
}

function git(cwd, args, run = execFileSync) {
  const bin = trustedGitPath()
  if (!bin) return null
  try {
    return String(
      run(bin, [...SAFE_GIT_FLAGS, ...args], {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        env: safeGitEnv(),
      }),
    ).trim()
  } catch {
    // absent-ok: git, gh or the state file being unavailable means no detection for this event
    return null
  }
}

export function repoNameFromRemote(url) {
  const tail = String(url ?? '')
    .trim()
    .replace(/[/\\]+$/, '')
    .split(/[/:\\]/)
    .pop()
  const name = (tail ?? '').replace(/\.git$/i, '').toLowerCase()
  return /^[a-z0-9][a-z0-9._-]{0,99}$/.test(name) ? name : null
}

export function readRepoName(cwd, run) {
  const fromRemote = repoNameFromRemote(git(cwd, ['config', '--get', 'remote.origin.url'], run))
  if (fromRemote) return fromRemote
  const top = git(cwd, ['rev-parse', '--show-toplevel'], run)
  return top ? repoNameFromRemote(basename(top)) : null
}

function ghPath() {
  if (process.platform === 'win32') return null
  return GH_DIRS.map((d) => join(d, 'gh')).find((p) => existsSync(p)) ?? null
}

export function readPrView(cwd, run = execFileSync) {
  const bin = ghPath()
  if (!bin) return null
  try {
    const out = run(bin, ['pr', 'view', '--json', 'headRefName,labels'], {
      cwd,
      timeout: GH_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const j = JSON.parse(String(out))
    return {
      head: typeof j.headRefName === 'string' ? j.headRefName.slice(0, 200) : null,
      labels: (Array.isArray(j.labels) ? j.labels : []).map((l) => (typeof l?.name === 'string' ? l.name : null)).filter(Boolean).slice(0, 20),
    }
  } catch {
    // absent-ok: git, gh or the state file being unavailable means no detection for this event
    return null
  }
}

const NO_GIT = Object.freeze({ branch: null, repo: null, fingerprint: null, prHead: null, labels: [] })

export function readGitFacts({ cwd, command, repoCache, prCache, run, runGh }) {
  if (!cwd || !trustedGitPath()) return null
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], run)
  if (branch == null) return null
  if (!(cwd in repoCache)) repoCache[cwd] = readRepoName(cwd, run)
  const fpKey = `fp:${cwd}`
  if (!(fpKey in repoCache)) repoCache[fpKey] = readRepoFingerprint(cwd, run)
  const facts = { branch, repo: repoCache[cwd], fingerprint: repoCache[fpKey], prHead: null, labels: [] }
  if (!DEFAULT_BRANCHES.has(branch)) {
    if (!(branch in prCache)) prCache[branch] = readPrView(cwd, runGh) ?? { head: null, labels: [] }
    facts.prHead = prCache[branch].head
    facts.labels = prCache[branch].labels
  }
  if (isCommitCommand(command)) {
    const log = git(cwd, ['log', '-1', '--format=%H%x00%s'], run)
    const [sha, subject] = (log ?? '').split('\u0000')
    if (sha) {
      const names = git(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD'], run)
      facts.commit = { sha, subject: subject ?? '', files: names ? names.split('\n').filter(Boolean) : [] }
    }
  }
  return facts
}

const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 30_000
const LOCK_POLL_MS = 40
const RELEASE_WAIT_MS = 2_000

// why(invariant): each hook event runs in its own detached child, so the read, step, post and save cycle of one session is serialised through a lock directory. The holder writes its own token inside and removes the lock only while the token is still its own; a stale lock is renamed away first, so of two cleaners only one takes it.
function lockOwner(lock) {
  try {
    return readFileSync(join(lock, 'owner'), 'utf8')
  } catch {
    // absent-ok: no owner file means no holder to compare against, so nothing of ours to remove
    return null
  }
}

function takeStaleLock(lock, staleMs) {
  try {
    if (Date.now() - statSync(lock).mtimeMs <= staleMs) return
    const aside = `${lock}.stale.${process.pid}.${randomBytes(6).toString('hex')}`
    renameSync(lock, aside)
    rmSync(aside, { recursive: true, force: true })
  } catch {
    // absent-ok: the holder released it, or another cleaner took it first
  }
}

export async function withSessionLock(dir, sessionId, fn, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const lock = `${statePath(dir, sessionId)}.lock`
  const token = `${process.pid}.${randomBytes(12).toString('hex')}`
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      mkdirSync(join(dir, DIR), { recursive: true, mode: 0o700 })
      mkdirSync(lock, { mode: 0o700 })
      writeFileSync(join(lock, 'owner'), token, { mode: 0o600 })
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') return { sent: false, reason: 'no-state' }
      takeStaleLock(lock, staleMs)
      if (Date.now() > deadline) return { sent: false, reason: 'busy' }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS))
    }
  }
  try {
    return await fn()
  } finally {
    if (lockOwner(lock) === token) rmSync(lock, { recursive: true, force: true })
  }
}


export async function handleToolEvent(args) {
  if (!SESSION_ID.test(String(args?.sessionId ?? ''))) return { sent: false, reason: 'no-session-id' }
  if (!detectionEffective(args.dir, args.tool, args.now ?? Date.now())) return { sent: false, reason: 'detection-off' }
  return withSessionLock(args.dir, args.sessionId, () => handleToolEventLocked(args))
}

// why(invariant): a stretch the server refused for good (bad body, unknown session, too late) is dropped, never retried; anything else (down, busy, a lapsed credential) stays in the outbox with its original `from`.
const PERMANENT_STATUS = new Set([400, 404, 409, 422])

export function resolveFromMs(requested, now, lastFrom = 0) {
  let ms = typeof requested === 'string' ? Date.parse(requested) : Number.NaN
  if (!Number.isFinite(ms) || ms > now) ms = now
  return ms < lastFrom ? lastFrom : ms
}

function accountEvent(sess, { kind, command }, fromIso, rules) {
  const s = { ...sess }
  if (!s.firstFrom) s.firstFrom = fromIso
  if (kind === 'read' || (kind === 'command' && isReadOnlyCommand(command, rules))) s.reads += 1
  else if (kind === 'command') s.commands += 1
  else s.other = true
  return s
}

function persist(dir, sessionId, e, now) {
  return saveState(dir, sessionId, {
    engine: e.engine,
    repo: e.repo,
    pr: e.pr,
    holdUntil: e.holdUntil,
    offSince: e.engine.stop === 'off' ? now : 0,
    outbox: e.outbox,
    sess: e.sess,
    sentKey: e.sentKey,
    lastFrom: e.lastFrom,
    tool: typeof e.tool === 'string' ? e.tool : null,
    instance: typeof e.instance === 'string' ? e.instance : null,
    cursor: e.cursor,
  })
}

function queueStretch(e, stretch, fromMs, fingerprint) {
  const key = e.engine.key ?? ''
  // why(invariant): the server is idempotent on (session, from), so a new stretch never reuses the last one's instant: two activities from one assistant message are 1 ms apart, and only a true retry (the same stored entry) repeats a from.
  const ms = e.lastFrom > 0 && fromMs <= e.lastFrom ? e.lastFrom + 1 : fromMs
  const entry = { from: new Date(ms).toISOString(), ...stretch, key }
  if (fingerprint) entry.repo = fingerprint
  e.outbox = [...e.outbox, entry].slice(-OUTBOX_MAX)
  e.lastFrom = ms
  e.sess = { ...e.sess, sent: true }
}

// why(invariant): the outbox goes out oldest first, one request per stretch and each stretch once; the first failure that may heal stops the run so order is kept, and a reply that stops detection (overruled, off) empties it, because the server stored nothing.
const FLUSH_BUDGET_MS = 10_000
const POST_TIMEOUT_MS = 3_000

// why(perf): a long outbox (it keeps up to 200) is sent within a few seconds per turn, each request cut to the time left, so the session's lock is never held near the point where another process would take it as stale; what is left waits, in order, for the next turn.
async function flushOutbox(e, { tool, dir, env, sessionId, fetchImpl, now, force = false, deadline = Date.now() + FLUSH_BUDGET_MS }) {
  if (!e.outbox.length) return { sent: false, reason: null }
  if (!force && e.holdUntil && now < e.holdUntil) return { sent: false, reason: 'holding' }
  const cred = resolveCredential({ tool, dir, env })
  // why(security): stretches queued under one device instance are never sent with another's credential.
  if (cred.ok && e.instance && cred.instanceId !== e.instance) return { sent: false, reason: 'other-instance' }
  let sent = false
  let reason = null
  let result = null
  while (e.outbox.length) {
    const left = deadline - Date.now()
    if (left <= 0) {
      reason = reason ?? 'out-of-time'
      break
    }
    const { key, ...body } = e.outbox[0]
    const posted = await postWork({ cred, body: { session_id: sessionId, ...body }, fetchImpl, timeoutMs: Math.min(POST_TIMEOUT_MS, left) })
    if (posted.ok) {
      sent = true
      result = posted.result
      e.outbox = e.outbox.slice(1)
      if (posted.result.applied) {
        e.sentKey = key
        e.holdUntil = 0
        reason = null
        continue
      }
      e.engine = applyReply(e.engine, posted.result, e.sentKey)
      e.outbox = []
      return { sent, reason: posted.result.reason ?? null, result }
    }
    reason = posted.reason
    if (PERMANENT_STATUS.has(posted.status)) {
      e.outbox = e.outbox.slice(1)
      continue
    }
    if (posted.reason === 'fetch-failed' || /^http-(?:5|429)/.test(posted.reason)) e.holdUntil = now + RETRY_AFTER_MS
    break
  }
  return { sent, reason, result }
}

// why(security): when the device was enrolled again since this session queued its stretches, those stretches belong to the old instance and are dropped before anything new is queued; what the session queues from now on belongs to the new one.
function rebindInstance(e, { tool, dir, env }) {
  const now = resolveCredential({ tool, dir, env })
  if (!now.ok || !e.instance || now.instanceId === e.instance) return
  e.outbox = []
  e.instance = now.instanceId
}

async function finishEvent(e, ctx, stretch, idleReason) {
  e.tool = ctx.tool
  // why(security): a session's stretches are only ever sent with the credential of the device instance that wrote them, so a device enrolled again elsewhere never sends an old session's labels under its new identity.
  if (!e.instance) e.instance = resolveCredential({ tool: ctx.tool, dir: ctx.dir, env: ctx.env }).instanceId ?? null
  const flushed = await flushOutbox(e, ctx)
  persist(ctx.dir, ctx.sessionId, e, ctx.now)
  if (flushed.sent) return { sent: true, ...(stretch ? { stretch } : {}), result: flushed.result }
  return { sent: false, reason: flushed.reason ?? idleReason }
}

async function handleToolEventLocked({
  tool,
  sessionId,
  cwd,
  kind,
  command = null,
  failed = false,
  toolName = null,
  path = null,
  from,
  dir,
  env = {},
  fetchImpl,
  now = Date.now(),
  run,
  runGh,
  rules = WORK_RULES,
  orgRules,
  deadline,
}) {
  if (!SESSION_ID.test(String(sessionId ?? ''))) return { sent: false, reason: 'no-session-id' }
  if (!detectionEffective(dir, tool, now)) return { sent: false, reason: 'detection-off' }
  const saved = loadState(dir, sessionId)
  // why(invariant): an off stop ends once the settings were checked after it and still say detection is on, so a release that could not take the lock is never lost.
  const settledOn = saved.engine.stop === 'off' && (readSettingsCache(dir, tool)?.checkedAt ?? 0) > saved.offSince
  const before = settledOn ? releaseOffStop(saved.engine) : saved.engine
  if (before.stop) return { sent: false, reason: `stopped-${before.stop}` }
  const fromMs = resolveFromMs(from, now, saved.lastFrom)
  const e = { ...saved, engine: before, sess: accountEvent(saved.sess, { kind, command }, new Date(fromMs).toISOString(), rules) }
  const ctx = { tool, dir, env, sessionId, fetchImpl, now, ...(deadline ? { deadline } : {}) }
  rebindInstance(e, ctx)
  const org = orgRules ?? readCachedRules(dir, tool)
  // why(invariant): a read or a read-only command only accounts for the session and never opens a stretch by the defaults, so a session of reading can still end as Review; an organisation rule on its tool, command or path still classifies it, as the organisation's rules come first.
  const readish =
    kind === 'read' ||
    (kind === 'command' && isReadOnlyCommand(command, rules) && !defaultLabelsIt(command, rules))
  // why(invariant): an organisation rule on a branch sees the branch here too; it is read only when such a rule exists, so a plain read costs no git call.
  const branchFor = () =>
    org.some((r) => r?.field === 'branch') && cwd && trustedGitPath() ? git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], run) : null
  // why(invariant): rules and the engine see a path relative to the session folder; one outside it starts with .. (or stays absolute with no folder), which no relative rule matches and the engine reads as outside.
  const inside = !path ? null : isAbsolute(path) ? (cwd ? relative(cwd, path) : null) : normalize(path)
  const relPath = inside ?? path
  const orgHit = (commit = null) => evaluateRules(org, { tool: toolName, commands: command ? commandSegments(command, { keepQuoted: true }) : [], path: insideCheckout(relPath) ? relPath : null, branch: branchFor(), commit })
  if (readish && !orgHit()) {
    // why(invariant): a recognised review (gh pr diff, reading review comments) opens no stretch but is still remembered against its work item, so the commit that follows on that item is Rework, as it would be had the review opened one.
    if (kind === 'command' && !failed && classifyCommand(command, rules)?.activity === ACTIVITY.review) {
      const facts = readGitFacts({ cwd, command, repoCache: e.repo, prCache: e.pr, run, runGh }) ?? NO_GIT
      const { state: next } = step(before, { kind, tool: toolName, path: relPath, command, failed, git: facts }, rules, [])
      e.engine = { ...before, reviewed: next.reviewed }
    }
    return finishEvent(e, ctx, null, 'not-a-stretch')
  }
  // why(invariant): outside a git checkout the work still has an activity, so rules that need no git (a command, a tool, a path) still classify it and waiting stretches still go; it only carries no work item and no repo.
  const facts = readGitFacts({ cwd, command, repoCache: e.repo, prCache: e.pr, run, runGh }) ?? NO_GIT
  const { state: next, stretch } = step(before, { kind, tool: toolName, path: relPath, command, failed, git: facts }, rules, org)
  // why(invariant): a test run inside a session that has only read so far is part of the review, so it opens no Testing stretch and does not count against the end-of-session Review; the first edit, other tool or sent stretch ends that, and a test run after it is Testing. An organisation rule on the command is the organisation's own label, so it is always sent.
  const reading = () => !e.sess.sent && !e.sess.other && e.sess.commands <= 1 && e.sess.reads > 0
  if (stretch?.activity === ACTIVITY.testing && classifyCommand(command, rules)?.activity === ACTIVITY.testing && reading() && !orgHit(facts.commit?.subject ?? null)) {
    e.engine = { ...next, activity: before.activity, item: before.item, useCase: before.useCase, key: before.key }
    e.sess = { ...e.sess, commands: Math.max(0, e.sess.commands - 1) }
    return finishEvent(e, ctx, null, 'part-of-review')
  }
  e.engine = next
  if (stretch) queueStretch(e, stretch, fromMs, facts.fingerprint)
  return finishEvent(e, ctx, stretch, 'unchanged')
}

// why(invariant): Claude Code's calls come from its transcript, from a cursor kept in the session's state, all in one hold of the session's lock and in the order they were issued: reads, searches and tools with no hook are seen as on Copilot, a call is fed once even when the session is resumed, and a hook that fires while another is feeding waits rather than interleaving. The call the hook fired for is fed from the hook when the transcript does not show it yet, with the hook's failure flag.
export async function handleClaudeCalls(args) {
  if (!SESSION_ID.test(String(args?.sessionId ?? ''))) return { sent: false, reason: 'no-session-id' }
  if (!detectionEffective(args.dir, args.tool, args.now ?? Date.now())) return { sent: false, reason: 'detection-off' }
  return withSessionLock(args.dir, args.sessionId, () => handleClaudeCallsLocked(args))
}

const BATCH_BUDGET_MS = 10_000
const MAX_WINDOWS = 64

async function handleClaudeCallsLocked({ transcriptPath, current = null, readCalls, final = false, ...shared }) {
  const { dir, sessionId } = shared
  const start = loadState(dir, sessionId).cursor
  const seen = new Set(start.ids)
  // why(perf): one deadline for the whole batch, sends included, so the session's lock is never held near the point where another process would take it as stale; what is left is read again next time from where this stopped.
  const deadline = Date.now() + BATCH_BUDGET_MS
  // why(invariant): each call's id is saved before it is fed, with the start of its line as the place to read from, so a child that dies part way reads again only that line and never feeds a call twice (at worst the one call it was feeding is lost).
  const keep = (offset) => {
    const cur = loadState(dir, sessionId)
    saveState(dir, sessionId, { ...cur, cursor: { offset, ids: [...seen].slice(-CURSOR_IDS) } })
  }
  let offset = start.offset
  let last = { sent: false, reason: 'nothing-to-send' }
  let sent = false
  let stopped = false
  let currentSeen = !current?.id || seen.has(current.id)
  let fed = 0
  let pending = false
  const feed = async (c) => {
    const { id, kind, toolName, command, path, from, failed } = c
    seen.add(id)
    keep(Number.isSafeInteger(c.line) ? c.line : offset)
    fed += 1
    const r = await handleToolEventLocked({ ...shared, kind, toolName, command, path, from, failed, deadline })
    if (r?.sent) sent = true
    last = r
  }
  for (let w = 0; w < MAX_WINDOWS && !stopped; w += 1) {
    const read = readCalls(transcriptPath, offset)
    if (!read) break
    pending = !!read.full
    let next = read.offset
    for (const c of read.calls) {
      if (seen.has(c.id)) continue
      const isCurrent = c.id === current?.id
      if (isCurrent) {
        Object.assign(c, current, { from: current.from ?? c.from, failed: c.failed || !!current.failed })
        currentSeen = true
      }
      // why(invariant): a window cut at its size limit may hold the result beyond it, so a call with none that does not start the window is read again as the start of the next one; one that starts its window and still has none is fed as it stands rather than waiting for ever.
      if (read.full && c.done === false && !isCurrent && c.line > offset) {
        next = c.line
        stopped = !final
        break
      }
      // why(invariant): a call still running has no outcome yet (a deploy that will fail must not open Release), so it and everything after it wait for its result, or its own hook, from where its line starts; at the end of the session every result is in.
      const waits = !final && c.done === false && !isCurrent && !read.full
      // why(invariant): every batch feeds at least one call before its deadline counts, so a slow read can never leave the end going round without progress.
      if (waits || (fed > 0 && Date.now() >= deadline)) {
        next = Math.min(next, c.line)
        stopped = true
        break
      }
      // why(invariant): a call fed without its result (the session ended, or the result lies past a cut window) is taken as failed, so an interrupted deploy never opens Release; the hooked call carries its own outcome.
      if (c.done === false && !isCurrent) c.failed = true
      await feed(c)
    }
    offset = next
    if (!final || !read.full) break
  }
  if (!stopped && !currentSeen && current) await feed(current)
  keep(offset)
  // why(invariant): a batch that stopped at its deadline, rather than at a call still running, has more to read; the caller at the end of a session goes on in a fresh hold of the lock.
  const more = (stopped && Date.now() >= deadline) || (final && !stopped && pending)
  return { ...(sent ? { ...last, sent: true } : last), more, fed }
}

export async function handleSessionEnd(args) {
  if (!SESSION_ID.test(String(args?.sessionId ?? ''))) return { sent: false, reason: 'no-session-id' }
  if (!detectionEffective(args.dir, args.tool, args.now ?? Date.now())) return { sent: false, reason: 'detection-off' }
  if (!existsSync(statePath(args.dir, args.sessionId))) return { sent: false, reason: 'no-state' }
  return withSessionLock(args.dir, args.sessionId, () => handleSessionEndLocked(args))
}

// why(invariant): a session that read files and ran searches, with no edit, no other tool and no stretch sent, is one Review stretch from its first tool call. That is only known at the end, so ordinary work that starts by reading is never labelled Review; a session that is killed never reaches here and stays unclassified.
async function handleSessionEndLocked({ tool, sessionId, cwd, dir, env = {}, fetchImpl, now = Date.now(), run, runGh }) {
  const saved = loadState(dir, sessionId)
  if (saved.engine.stop) return { sent: false, reason: `stopped-${saved.engine.stop}` }
  const e = { ...saved, outbox: [...saved.outbox] }
  rebindInstance(e, { tool, dir, env })
  // why(invariant): every call reaches the session's count once (Claude Code's from its transcript, with a cursor), so the count is the session's own.
  const s = e.sess
  let stretch = null
  // why(invariant): a command that matched no rule says nothing about the work, so reading stays Review through an odd one; an edit, another tool or any classified stretch ends it, and commands outnumbering reads mean the session was not reading.
  if (!s.sent && !s.other && s.reads > 0 && s.commands <= s.reads && s.firstFrom) {
    const facts = readGitFacts({ cwd, command: null, repoCache: e.repo, prCache: e.pr, run, runGh })
    const item = facts ? (workItemFromBranch(facts.branch, facts.repo) ?? workItemFromBranch(facts.prHead, facts.repo)) : null
    const fromMs = resolveFromMs(s.firstFrom, now, saved.lastFrom)
    stretch = { activity: ACTIVITY.review, source: SOURCE, ...(item ? { work_item: item } : {}) }
    e.engine = { ...e.engine, key: [ACTIVITY.review, item ?? '', ''].join('\u0000') }
    queueStretch(e, stretch, fromMs, facts?.fingerprint ?? readRepoFingerprint(cwd, run))
  }
  return finishEvent(e, { tool, dir, env, sessionId, fetchImpl, now, force: true }, stretch, 'nothing-to-send')
}

const COPILOT_QUIET = new Set(WORK_RULES.quietTools)
const COPILOT_READ = new Set(WORK_RULES.readTools)

export function newCopilotContext() {
  return { issued: new Map(), last: null }
}

export function noteCopilotMessage(event, ctx) {
  const at = typeof event?.timestamp === 'string' ? event.timestamp : null
  if (at) ctx.last = at
  const reqs = Array.isArray(event?.data?.toolRequests) ? event.data.toolRequests : []
  for (const r of reqs) {
    if (at && typeof r?.toolCallId === 'string') ctx.issued.set(r.toolCallId, at)
  }
  for (const k of ctx.issued.keys()) {
    if (ctx.issued.size <= 200) break
    ctx.issued.delete(k)
  }
}

export function mapCopilotToolEvent(event, pending, ctx = newCopilotContext()) {
  const d = event?.data
  if (!d || typeof d !== 'object') return null
  const id = typeof d.toolCallId === 'string' ? d.toolCallId : null
  if (event.type === 'tool.execution_start') {
    if (!id || typeof d.toolName !== 'string') return null
    if (COPILOT_QUIET.has(d.toolName)) return null
    const args = d.arguments && typeof d.arguments === 'object' ? d.arguments : null
    const command = typeof args?.command === 'string' ? args.command.slice(0, WORK_RULES.limits.commandChars) : null
    let kind = 'other'
    if (command != null) kind = 'command'
    else if (WORK_RULES.editTools.includes(d.toolName)) kind = 'edit'
    else if (COPILOT_READ.has(d.toolName)) kind = 'read'
    const rawPath = typeof args?.path === 'string' ? args.path : typeof args?.file_path === 'string' ? args.file_path : null
    // why(security): a path stays on this machine: it is matched against the organisation's path rules here and never sent.
    const path = (kind === 'edit' || kind === 'read') && rawPath ? rawPath.slice(0, 300) : null
    const from = ctx.issued.get(id) ?? ctx.last ?? (typeof event.timestamp === 'string' ? event.timestamp : null)
    pending.set(id, { kind, command, toolName: d.toolName.slice(0, 60), path, from })
    for (const k of pending.keys()) {
      if (pending.size <= 50) break
      pending.delete(k)
    }
    return null
  }
  if (event.type === 'tool.execution_complete') {
    const start = id ? pending.get(id) : null
    if (!start) return null
    pending.delete(id)
    return { ...start, failed: d.success === false }
  }
  return null
}

export function createToolEventFeed({
  tool,
  dir,
  getSessionId,
  getCwd,
  log = () => {},
  fetchImpl,
  handler = handleToolEvent,
  ender = handleSessionEnd,
  refresh = refreshSettingsCache,
  now = Date.now,
} = {}) {
  const pending = new Map()
  const ctx = newCopilotContext()
  // why(invariant): parallel calls complete in any order, but the work moved in the order they were issued, so a finished call waits for every call issued before it; a call that runs on (a dev server), falls out of pending or never finishes stops holding finished calls after HOLD_MS, or when the session ends; one that holds nothing yet keeps its place.
  const HOLD_MS = 60_000
  const issued = []
  const startedAt = new Map()
  const done = new Map()
  let chain = Promise.resolve()
  let queued = 0
  let ended = false

  function enqueue(mapped) {
    // why(invariant): the cap bounds memory, above the most a flush can release at once (the 50 calls issued holds), so a held backlog is never cut short.
    if (queued >= 60) return
    queued += 1
    chain = chain
      .then(() => handler({ tool, sessionId: getSessionId(), cwd: getCwd(), dir, env: {}, fetchImpl, ...mapped }))
      .catch((err) => log(`work detection: ${err?.message ?? String(err)}`))
      .finally(() => {
        queued -= 1
      })
  }

  function flush(all = false) {
    while (issued.length) {
      const head = issued[0]
      if (done.has(head)) {
        issued.shift()
        startedAt.delete(head)
        const mapped = done.get(head)
        done.delete(head)
        if (mapped) enqueue(mapped)
      } else if (all || !pending.has(head) || issued.length > 50 || (done.size > 0 && now() - (startedAt.get(head) ?? 0) > HOLD_MS)) {
        // why(invariant): a call released unfinished is forgotten, so its late completion is never fed after newer work.
        issued.shift()
        startedAt.delete(head)
        pending.delete(head)
      } else break
    }
  }

  function onEvent(event) {
    if (!event) return
    if (event.type === 'assistant.message') {
      noteCopilotMessage(event, ctx)
      return
    }
    if (event.type === 'session.shutdown') {
      end()
      return
    }
    if (event.type !== 'tool.execution_start' && event.type !== 'tool.execution_complete') return
    const id = typeof event.data?.toolCallId === 'string' ? event.data.toolCallId : null
    const tracked = id !== null && pending.has(id)
    const mapped = mapCopilotToolEvent(event, pending, ctx)
    if (event.type === 'tool.execution_start') {
      if (id !== null && pending.has(id) && !issued.includes(id)) {
        issued.push(id)
        startedAt.set(id, now())
      }
    } else if (tracked && issued.includes(id)) done.set(id, mapped)
    else if (mapped) enqueue(mapped)
    flush()
  }

  // why(invariant): the session's end runs once, after every queued tool event, from whichever of session.shutdown or the process's own exit comes first.
  function end() {
    if (ended) return chain
    ended = true
    flush(true)
    chain = chain
      .then(() => ender({ tool, sessionId: getSessionId(), cwd: getCwd(), dir, env: {}, fetchImpl }))
      .catch((err) => log(`work detection end: ${err?.message ?? String(err)}`))
    return chain
  }

  async function start() {
    try {
      await releaseOffStopForSession(dir, getSessionId())
      const cred = resolveCredential({ tool, dir })
      if (cred.ok) await refresh({ tool, dir, cred, fetchImpl })
      if (detectionEffective(dir, tool)) await deliverStrandedStretches({ tool, dir, fetchImpl, skipSessionId: getSessionId() })
    } catch (err) {
      log(`work settings: ${err?.message ?? String(err)}`)
    }
    return readSettingsCache(dir, tool)
  }

  return { onEvent, start, end, idle: () => chain }
}
