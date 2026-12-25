import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, existsSync, rmSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const dir = mkdtempSync(join(tmpdir(), 'ts-fwd-life-'))
const pidFile = join(dir, 'copilot-forwarder.pid')
const offsetFile = join(dir, 'forwarder-offset')
process.env.TOKENSCOPE_FWD_PID_FILE = pidFile
process.env.TOKENSCOPE_FWD_OFFSET_FILE = offsetFile
process.env.TOKENSCOPE_FORWARD_INTERVAL_MS = '1000'
const copilotHome = join(dir, 'copilot-home')
for (const id of ['c', 'sess-a', 'sess-b']) mkdirSync(join(copilotHome, 'session-state', id), { recursive: true })
process.env.COPILOT_HOME = copilotHome

const {
  isAlreadyRunning, claimSingleton, writeHeartbeat, readPidRecord,
  readNewSpans, readAndForward, postWithRetry, _resetStateForTest,
  resolveProjectCodeHash, extractCodeHash,
} = await import('../../../plugin/scripts/copilot-forwarder.mjs')
const { markCaptured, isCaptured } = await import('../../../plugin/scripts/copilot-capture-marker.mjs')

const chatLine = (spanId: string) =>
  JSON.stringify({
    type: 'span', name: 'chat m', spanId, endTime: [1780825137, 0],
    attributes: {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'm',
      'gen_ai.conversation.id': 'c', 'gen_ai.usage.input_tokens': 10,
    },
  }) + '\n'

beforeEach(() => {
  _resetStateForTest()
  for (const f of [pidFile, offsetFile]) if (existsSync(f)) rmSync(f)
})
afterEach(() => {
  for (const f of [pidFile, offsetFile]) if (existsSync(f)) rmSync(f)
})

describe('R3 — heartbeat-freshness singleton guard', () => {
  it('no PID file → not running', () => {
    expect(isAlreadyRunning()).toBe(false)
  })

  it('fresh heartbeat → running (yield) regardless of whether the pid exists here', () => {
    writeFileSync(pidFile, JSON.stringify({ pid: 999999, startedAt: Date.now(), heartbeatAt: Date.now() }))
    expect(isAlreadyRunning()).toBe(true)
  })

  it('STALE heartbeat (dead daemon) → not running + record reaped (cross-namespace safe)', () => {
    writeFileSync(pidFile, JSON.stringify({ pid: 999999, startedAt: 0, heartbeatAt: Date.now() - 200_000 }))
    expect(isAlreadyRunning()).toBe(false)
    expect(existsSync(pidFile)).toBe(false)
  })

  it('corrupt / legacy plain-pid record → treated as stale (reaped)', () => {
    writeFileSync(pidFile, '12345')
    expect(isAlreadyRunning()).toBe(false)
    expect(existsSync(pidFile)).toBe(false)
  })

  it('claimSingleton writes a fresh record; writeHeartbeat refreshes it (keeps startedAt)', () => {
    const startedAt = claimSingleton()
    const rec1 = readPidRecord()
    expect(rec1.pid).toBe(process.pid)
    expect(rec1.startedAt).toBe(startedAt)
    expect(isAlreadyRunning()).toBe(true)
    const before = readPidRecord().heartbeatAt
    writeHeartbeat(startedAt)
    const after = readPidRecord()
    expect(after.startedAt).toBe(startedAt)
    expect(after.heartbeatAt).toBeGreaterThanOrEqual(before)
  })
})

describe('R4 — readAndForward rolls back the offset on forward failure', () => {
  it('forward FAILURE → offset rolls back so the SAME spans re-read next pass', async () => {
    const spanFile = join(dir, 'spans.ndjson')
    writeFileSync(spanFile, chatLine('s1') + chatLine('s2'))
    _resetStateForTest()

    let calls = 0
    const failing = async () => { calls++; throw new Error('HTTP 503') }
    expect(await readAndForward(spanFile, 'test', failing)).toBe(0)
    expect(calls).toBe(1)

    expect(readNewSpans(spanFile)).toHaveLength(2)
  })

  it('forward SUCCESS → offset commits so spans are NOT re-read', async () => {
    const spanFile = join(dir, 'spans2.ndjson')
    writeFileSync(spanFile, chatLine('s1') + chatLine('s2'))
    _resetStateForTest()

    const ok = async (spans: unknown[]) => spans.length
    expect(await readAndForward(spanFile, 'test', ok)).toBe(2)
    expect(readNewSpans(spanFile)).toHaveLength(0)
  })
})

describe('capture marker — the forwarder stands down only for sessions the extension really sends', () => {
  const chatFor = (spanId: string, session: string) =>
    JSON.stringify({
      type: 'span', name: 'chat m', spanId, endTime: [1780825137, 0],
      attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'm', 'gen_ai.conversation.id': session, 'gen_ai.usage.input_tokens': 10 },
    }) + '\n'

  it('settings on, no marker for the session: the spans are forwarded', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ts-fwd-marker-'))
    try {
      const spanFile = join(dir, 'marker-none.ndjson')
      writeFileSync(spanFile, chatFor('a1', 'sess-a') + chatFor('a2', 'sess-a'))
      _resetStateForTest()
      const seen: unknown[][] = []
      const n = await readAndForward(spanFile, 'test', async (spans: unknown[]) => (seen.push(spans), spans.length), { dir: state })
      expect(n).toBe(2)
      expect(seen[0]).toHaveLength(2)
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('a marker for the session: those spans are not forwarded and the offset still advances; another session is forwarded', async () => {
    const state = mkdtempSync(join(tmpdir(), 'ts-fwd-marker-'))
    try {
      expect(markCaptured('sess-a', { dir: state })).toBe(true)
      const spanFile = join(dir, 'marker-some.ndjson')
      writeFileSync(spanFile, chatFor('b1', 'sess-a') + chatFor('b2', 'sess-b') + chatFor('b3', 'sess-a'))
      _resetStateForTest()
      const seen: { spanId: string }[][] = []
      const n = await readAndForward(spanFile, 'test', async (spans: unknown[]) => (seen.push(spans as { spanId: string }[]), spans.length), { dir: state })
      expect(n).toBe(1)
      expect(seen[0].map((x) => x.spanId)).toEqual(['b2'])
      expect(readNewSpans(spanFile)).toHaveLength(0)

      writeFileSync(spanFile, chatFor('b1', 'sess-a') + chatFor('b2', 'sess-b') + chatFor('b3', 'sess-a') + chatFor('b4', 'sess-a'))
      let called = 0
      expect(await readAndForward(spanFile, 'test', async () => (called++, 1), { dir: state })).toBe(0)
      expect(called).toBe(0)
      expect(readNewSpans(spanFile)).toHaveLength(0)
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('markers are per session id, refuse unsafe ids, and old ones are pruned', () => {
    const state = mkdtempSync(join(tmpdir(), 'ts-fwd-marker-'))
    try {
      expect(isCaptured('sess-x', { dir: state })).toBe(false)
      expect(markCaptured('../escape', { dir: state })).toBe(false)
      expect(markCaptured('', { dir: state })).toBe(false)
      expect(markCaptured('sess-x', { dir: state })).toBe(true)
      expect(isCaptured('sess-x', { dir: state })).toBe(true)
      expect(isCaptured('sess-y', { dir: state })).toBe(false)
      expect(isCaptured('../sess-x', { dir: state })).toBe(false)
      expect(markCaptured('sess-new', { dir: state, now: () => Date.now() + 30 * 24 * 3600 * 1000 })).toBe(true)
      expect(isCaptured('sess-x', { dir: state })).toBe(false)
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })
})

describe('postWithRetry — re-mints the bearer once on 401/403', () => {
  it('2xx first try → single post, no force-remint', async () => {
    const auths: string[] = []
    const mint = (force: boolean) => (force ? 'FRESH' : 'STALE')
    const post = async (_u: string, h: { authorization: string }) => {
      auths.push(h.authorization)
      return { status: 204, body: '' }
    }
    const res = await postWithRetry('https://x', Buffer.from('p'), mint, post)
    expect(res.status).toBe(204)
    expect(auths).toEqual(['STALE'])
  })

  it('401 then 204 → retries with a FORCE-minted bearer', async () => {
    const auths: string[] = []
    const mintArgs: boolean[] = []
    const mint = (force: boolean) => { mintArgs.push(force); return force ? 'FRESH' : 'STALE' }
    let call = 0
    const post = async (_u: string, h: { authorization: string }) => {
      auths.push(h.authorization)
      return { status: call++ === 0 ? 401 : 204, body: '' }
    }
    const res = await postWithRetry('https://x', Buffer.from('p'), mint, post)
    expect(res.status).toBe(204)
    expect(auths).toEqual(['STALE', 'FRESH'])
    expect(mintArgs).toEqual([false, true])
  })

  it('401 twice → returns the second response, retries exactly once (no loop)', async () => {
    const mint = (force: boolean) => (force ? 'FRESH' : 'STALE')
    let call = 0
    const post = async () => { call++; return { status: 401, body: 'denied' } }
    const res = await postWithRetry('https://x', Buffer.from('p'), mint, post)
    expect(res.status).toBe(401)
    expect(call).toBe(2)
  })
})

describe('extractCodeHash — legacy OTEL_RESOURCE_ATTRIBUTES CSV parser', () => {
  it('parses the hash and tolerates junk', () => {
    expect(extractCodeHash('a=1,project.code_hash=abc123,tool=copilot-cli')).toBe('abc123')
    expect(extractCodeHash('no hash here')).toBeNull()
    expect(extractCodeHash('')).toBeNull()
    expect(extractCodeHash(null)).toBeNull()
  })

  it('resolveProjectCodeHash NO LONGER reads cfg.otel_resource_attributes', () => {
    const cfg = {
      otel_resource_attributes:
        'tokenscope.instance_id=21d0,project.code_hash=fa9f0ef4dee046725cca9bffcfa34eb3eeabbdf769c0fc1f90931606cb2851c8,tool=copilot-cli',
    }
    const orphan = mkdtempSync(join(tmpdir(), 'ts-fwd-orphan-'))
    expect(resolveProjectCodeHash(cfg, { cwd: orphan })).toBeNull()
    rmSync(orphan, { recursive: true, force: true })
  })
})

describe('unprovisioned host → graceful no-op exit 0 (Stop hook must not fail)', () => {
  const scriptPath = join(process.cwd(), 'plugin/scripts/copilot-forwarder.mjs')

  function runWithoutConfig(mode: 'start' | 'stop') {
    const stateDir = mkdtempSync(join(tmpdir(), 'ts-fwd-noconfig-'))
    try {
      const result = spawnSync(process.execPath, [scriptPath, mode], {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...process.env, TOKENSCOPE_STATE_DIR: stateDir },
      })
      return { result, stateDir }
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  }

  it('stop → exits 0 with a "not provisioned" notice (was exit 1)', () => {
    const { result: r, stateDir } = runWithoutConfig('stop')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('not provisioned')
    expect(r.stderr).toContain(join(stateDir, 'config.copilot-cli.json'))
  })

  it('start → exits 0 and does not hang (guard fires before claiming the singleton)', () => {
    const { result: r, stateDir } = runWithoutConfig('start')
    expect(r.status).toBe(0)
    expect(r.signal).toBeNull()
    expect(r.stderr).toContain('not provisioned')
    expect(r.stderr).toContain(join(stateDir, 'config.copilot-cli.json'))
  })
})

describe('lane: the forwarder decides by the span file, not the environment', () => {
  const FWD = join(__dirname, '../../../plugin/scripts/copilot-forwarder.mjs')
  function run(project: string, state: string, copilotHome = join(project, 'no-copilot-home')) {
    const env = { ...process.env, TOKENSCOPE_STATE_DIR: state, COPILOT_HOME: copilotHome }
    delete env.COPILOT_OTEL_FILE_EXPORTER_PATH
    delete env.TOKENSCOPE_FWD_PID_FILE
    delete env.TOKENSCOPE_FWD_OFFSET_FILE
    return spawnSync(process.execPath, [FWD, 'stop'], { cwd: project, env, encoding: 'utf8', timeout: 30_000 })
  }

  it('no span file in the project: idle, exit 0; a span file (no variable visible): past the idle gate', () => {
    const root = mkdtempSync(join(tmpdir(), 'ts-fwd-lane-'))
    try {
      const state = join(root, 'state')
      const project = join(root, 'project')
      mkdirSync(state)
      mkdirSync(project)
      writeFileSync(join(state, 'config.copilot-cli.json'), JSON.stringify({ instance_id: 'i', logs_endpoint: 'https://127.0.0.1:9/v1/logs' }))
      const idle = run(project, state)
      expect(idle.status).toBe(0)
      expect(idle.stderr).toMatch(/no span file in this project/)

      mkdirSync(join(project, '.tokenscope.local'))
      writeFileSync(join(project, '.tokenscope.local', 'copilot-otel.jsonl'), '')
      const legacy = run(project, state)
      expect(legacy.stderr).not.toMatch(/no span file in this project|forwarder idle/)

      const ch = join(root, 'copilot-home')
      mkdirSync(ch)
      mkdirSync(join(ch, 'session-state', 'sess-live'), { recursive: true })
      writeFileSync(join(ch, 'settings.json'), JSON.stringify({ enabledFeatureFlags: { EXTENSIONS: true } }))
      const span = JSON.stringify({ type: 'span', spanId: 's1', endTime: [1780825137, 0], attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.conversation.id': 'sess-live', 'gen_ai.usage.input_tokens': 1 } }) + '\n'
      writeFileSync(join(project, '.tokenscope.local', 'copilot-otel.jsonl'), span)
      const unmarked = run(project, state, ch)
      expect(unmarked.stderr).not.toMatch(/forwarder idle|extensions are enabled/)
      expect(unmarked.stderr).toMatch(/final-forward/)
      rmSync(join(project, '.tokenscope.local', 'forwarder-offset'), { force: true })
      mkdirSync(join(state, 'copilot-capture'))
      writeFileSync(join(state, 'copilot-capture', 'sess-live'), '1')
      const marked = run(project, state, ch)
      expect(marked.stderr).not.toMatch(/final-forward|error/)
      const saved = JSON.parse(readFileSync(join(project, '.tokenscope.local', 'forwarder-offset'), 'utf8'))
      expect(saved.offset).toBe(span.length)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
