// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { handOffWorkDetect, runWorkDetectHook, toolEventFrom } from '../../../plugin/hooks/work-detect-hook.mjs'
import { BEARER, OFF, ON, SESSION, bodies, gitRunner, makeDir, noGh, okFetch, writeCredential, writeSettings } from './helpers/work-harness'

const ROOT = process.cwd()
const hooks = JSON.parse(readFileSync(join(ROOT, 'plugin/hooks/hooks.json'), 'utf8'))

const stdinOf = (obj: unknown) => {
  const s = Readable.from([JSON.stringify(obj)]) as Readable & { isTTY?: boolean }
  s.isTTY = false
  return s
}

describe('hooks.json', () => {
  it('keeps SessionStart first and adds the work hooks after it', () => {
    expect(Object.keys(hooks.hooks)[0]).toBe('SessionStart')
    expect(hooks.hooks.SessionStart[0].hooks[0].command).toContain('hooks/session-start.mjs')
    for (const event of ['PostToolUse', 'PostToolUseFailure']) {
      const h = hooks.hooks[event][0]
      expect(h.hooks[0].command).toContain('hooks/work-detect-hook.mjs')
      expect(h.hooks[0].command).toBe(hooks.hooks.SessionStart[0].hooks[0].command.replaceAll('session-start', 'work-detect-hook'))
      expect(h.hooks[0].timeout).toBeLessThanOrEqual(10)
    }
    expect(hooks.hooks.PostToolUse[0].matcher).toMatch(/^Bash\|Edit\|Write/)
    expect(hooks.hooks.PostToolUseFailure[0].matcher).toBe('Bash')
    expect(hooks.hooks.PostToolUse[0].matcher.split('|')).not.toEqual(expect.arrayContaining(['Read']))
    const end = hooks.hooks.SessionEnd[0].hooks[0]
    expect(end.command).toBe(hooks.hooks.SessionStart[0].hooks[0].command.replaceAll('session-start', 'work-end-hook'))
    expect(end.timeout).toBeLessThanOrEqual(10)
  })
})

describe('toolEventFrom', () => {
  it('reads a shell command and an edit, and nothing else', () => {
    expect(toolEventFrom({ tool_name: 'Bash', tool_input: { command: 'npm test' } })).toEqual({ kind: 'command', toolName: 'Bash', command: 'npm test', failed: false })
    expect(toolEventFrom({ tool_name: 'Bash', hook_event_name: 'PostToolUseFailure', tool_input: { command: 'npm test' } })).toMatchObject({ failed: true })
    expect(toolEventFrom({ tool_name: 'Edit', tool_input: { file_path: '/a', new_string: 'secret body' } })).toEqual({ kind: 'edit', toolName: 'Edit', command: null, path: '/a', failed: false })
    expect(toolEventFrom({ tool_name: 'Read', tool_input: { file_path: '/a' } })).toEqual({ kind: 'read', toolName: 'Read', command: null, failed: false })
    expect(toolEventFrom({ tool_name: 'WebFetch', tool_input: { url: 'x' } })).toBeNull()
    expect(toolEventFrom({ tool_name: 'Bash', tool_input: {} })).toBeNull()
    expect(toolEventFrom(null)).toBeNull()
  })
})

describe('runWorkDetectHook', () => {
  const input = { session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'x' }, cwd: '/work/widgets' }

  it('posts a detection stretch when detection is on', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const r = await runWorkDetectHook({ dir, env: { TOKENSCOPE_BEARER_ENDPOINT: BEARER }, stdin: stdinOf(input), fetchImpl, run: git.run, runGh: noGh })
    expect(r).toMatchObject({ ran: true, sent: true })
    expect(bodies(calls)[0]).toMatchObject({ activity: 'Testing', work_item: 'widgets#1566', source: 'detection' })
  })

  it('exits at once when detection is off: no stdin read, no git, no request', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', OFF)
    let read = false
    const stdin = Object.assign(new Readable({ read() { read = true } }), { isTTY: false })
    const { fetchImpl, calls } = okFetch()
    const git = gitRunner({ branch: 'feat/1566-x' })
    const t0 = Date.now()
    const r = await runWorkDetectHook({ dir, env: { TOKENSCOPE_BEARER_ENDPOINT: BEARER }, stdin, fetchImpl, run: git.run })
    expect(r).toEqual({ ran: false, reason: 'detection-off' })
    expect(Date.now() - t0).toBeLessThan(500)
    expect(read).toBe(false)
    expect(calls).toHaveLength(0)
    expect(git.calls).toHaveLength(0)
  })

  it('fails open when the server is down', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const fetchImpl = (async () => {
      throw new Error('down')
    }) as unknown as typeof fetch
    const git = gitRunner({ branch: 'feat/1566-x' })
    await expect(
      runWorkDetectHook({ dir, env: { TOKENSCOPE_BEARER_ENDPOINT: BEARER }, stdin: stdinOf(input), fetchImpl, run: git.run, runGh: noGh }),
    ).resolves.toMatchObject({ ran: true, sent: false, reason: 'fetch-failed' })
  })

  it('ignores a tool it does not read', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const { fetchImpl, calls } = okFetch()
    const r = await runWorkDetectHook({ dir, env: {}, stdin: stdinOf({ session_id: SESSION, tool_name: 'WebFetch' }), fetchImpl })
    expect(r.ran).toBe(false)
    expect(calls).toHaveLength(0)
  })
})

describe('handOffWorkDetect', () => {
  const input = { session_id: SESSION, tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: '/work/widgets' }
  const fakeSpawn = () => {
    const spawned: { file: string; args: string[]; opts: Record<string, unknown>; written: string; unref: boolean }[] = []
    const spawnImpl = (file: string, args: string[], opts: Record<string, unknown>) => {
      const rec = { file, args, opts, written: '', unref: false }
      spawned.push(rec)
      const stdin = new EventEmitter() as EventEmitter & { end: (data: string, cb: () => void) => void }
      stdin.end = (data: string, cb: () => void) => {
        rec.written = data
        cb()
      }
      return Object.assign(new EventEmitter(), { stdin, unref: () => { rec.unref = true } })
    }
    return { spawned, spawnImpl }
  }

  it('hands a work tool to a detached child with only the fields the rules read, and makes no request itself', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const { spawned, spawnImpl } = fakeSpawn()
    const full = { ...input, hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: '/w/a.ts', content: 'SECRET body' }, tool_response: { filePath: 'SECRET out' }, transcript_path: '/t/s.jsonl', tool_use_id: 'toolu_01' }
    const r = await handOffWorkDetect({ dir, stdin: stdinOf(full), spawnImpl: spawnImpl as never, execPath: '/node', script: '/hook.mjs' })
    expect(r).toEqual({ handed: true })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]).toMatchObject({ file: '/node', args: ['/hook.mjs', '--feed'], unref: true })
    expect(spawned[0]!.opts).toMatchObject({ detached: true, windowsHide: true })
    expect(spawned[0]!.written).not.toContain('SECRET')
    expect(JSON.parse(spawned[0]!.written)).toEqual({ hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: '/w/a.ts' }, session_id: SESSION, cwd: '/work/widgets', transcript_path: '/t/s.jsonl', tool_use_id: 'toolu_01' })
  })

  it('passes a shell command on, and starts no child when detection is off or the tool is not read', async () => {
    const dir = makeDir()
    writeCredential(dir)
    writeSettings(dir, 'claude-code', ON)
    const on = fakeSpawn()
    await handOffWorkDetect({ dir, stdin: stdinOf(input), spawnImpl: on.spawnImpl as never })
    expect(JSON.parse(on.spawned[0]!.written).tool_input).toEqual({ command: 'npm test' })
    const other = fakeSpawn()
    expect(await handOffWorkDetect({ dir, stdin: stdinOf({ session_id: SESSION, tool_name: 'WebFetch' }), spawnImpl: other.spawnImpl as never })).toEqual({ handed: false, reason: 'not-a-work-tool' })
    expect(other.spawned).toHaveLength(0)
    const offDir = makeDir()
    writeSettings(offDir, 'claude-code', OFF)
    const off = fakeSpawn()
    expect(await handOffWorkDetect({ dir: offDir, stdin: stdinOf(input), spawnImpl: off.spawnImpl as never })).toEqual({ handed: false, reason: 'detection-off' })
    expect(off.spawned).toHaveLength(0)
  })
})

describe('the hook script', () => {
  it('always exits 0 whatever fails, and never prints', () => {
    const src = readFileSync(join(ROOT, 'plugin/hooks/work-detect-hook.mjs'), 'utf8')
    expect(src).toContain('process.exit(0)')
    expect(src).toMatch(/catch \{\s*\/\/ why\(invariant\): fail open/)
    expect(src).not.toMatch(/console\.|stdout\.write/)
  })
})
