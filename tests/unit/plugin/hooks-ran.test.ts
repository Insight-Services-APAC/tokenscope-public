// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NOT_RAN_MESSAGE, detectionRan, helperReport, withDetectionRan } from '../../../plugin/scripts/hooks-ran.mjs'
import { buildHelperCommand } from '../../../plugin/scripts/env-builder.mjs'
import { statePath } from '../../../plugin/scripts/work-feed.mjs'
import { workSourcesReport } from '../../../plugin/scripts/work-status.mjs'
import { OFF, ON, SESSION } from './helpers/work-harness'

const root = resolve(__dirname, '../../..')
const NOW = Date.parse('2026-12-22T12:00:00Z')
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString()

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ts-hooks-ran-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const call = (id: string, name: string, secondsAgo: number, done = true, endedSecondsAgo = secondsAgo) => [
  { type: 'assistant', timestamp: at(secondsAgo), message: { content: [{ type: 'tool_use', id, name, input: { command: 'ls', file_path: '/a' } }] } },
  ...(done ? [{ type: 'user', timestamp: at(endedSecondsAgo), message: { content: [{ type: 'tool_result', tool_use_id: id }] } }] : []),
]

function transcript(lines: unknown[]): void {
  mkdirSync(join(dir, 'projects', 'repo'), { recursive: true })
  writeFileSync(join(dir, 'projects', 'repo', `${SESSION}.jsonl`), lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
}
const ran = (sessionId: string | null = SESSION) => detectionRan({ configDir: dir, stateDir: dir, sessionId, now: NOW })

describe('whether detection ran in this session', () => {
  it('yes, once the hook has left its state', () => {
    transcript(call('t1', 'Bash', 600))
    mkdirSync(resolve(statePath(dir, SESSION), '..'), { recursive: true })
    writeFileSync(statePath(dir, SESSION), '{}')
    expect(ran()).toBe(true)
  })

  it.each(['Bash', 'Edit', 'Write'])('no, when a %s call finished over a minute ago and left nothing', (tool) => {
    transcript(call('t1', tool, 61))
    expect(ran()).toBe(false)
  })

  it.each([
    ['the call is the status command itself, still running', () => transcript(call('t1', 'Bash', 90, false))],
    ['the call finished a moment ago', () => transcript(call('t1', 'Bash', 5))],
    ['a call that ran for ten minutes finished a moment ago', () => transcript(call('t1', 'Bash', 600, true, 5))],
    ['only tools the hook does not watch were used', () => transcript([...call('t1', 'Read', 600), ...call('t2', 'WebFetch', 600)])],
    ['there is no transcript', () => undefined],
  ])('not known while %s', (_what, arrange) => {
    arrange()
    expect(ran()).toBeNull()
  })

  it('not known without a session id', () => {
    expect(ran(null)).toBeNull()
  })

  it('watches the tools the plugin hooks, and no other', () => {
    const hooks = JSON.parse(readFileSync(join(root, 'plugin/hooks/hooks.json'), 'utf8')) as { hooks: { PostToolUse: { matcher: string }[] } }
    const source = readFileSync(join(root, 'plugin/scripts/hooks-ran.mjs'), 'utf8')
    const listed = /HOOKED = new Set\(\[([^\]]+)\]/.exec(source)![1]!.match(/\w+/g)
    expect(listed).toEqual(hooks.hooks.PostToolUse[0]!.matcher.split('|'))
  })
})

describe('what status says about it', () => {
  const on = workSourcesReport({ assistant: OFF, detection: ON })

  it('never says a plain "on" when it is known not to have run', () => {
    expect(withDetectionRan(on, false).detection).toMatchObject({ effective: true, ran_this_session: false, message: NOT_RAN_MESSAGE })
  })

  it('keeps the message when it ran, or when that is not known', () => {
    expect(withDetectionRan(on, true).detection).toMatchObject({ ran_this_session: true, message: 'Detection: on.' })
    expect(withDetectionRan(on, null)).toBe(on)
  })

  it('says nothing about hooks when detection is off, or TokenScope could not be asked', () => {
    const off = workSourcesReport({ assistant: OFF, detection: OFF })
    expect(withDetectionRan(off, false)).toBe(off)
    const unknown = workSourcesReport(null)
    expect(withDetectionRan(unknown, false)).toBe(unknown)
    expect(withDetectionRan(null, false)).toBeNull()
  })

  it('points to a section the README has', () => {
    const title = /see "([^"]+)"/.exec(NOT_RAN_MESSAGE)![1]
    expect(readFileSync(join(root, 'plugin/README.md'), 'utf8')).toContain(`### ${title}\n`)
  })
})

describe('the program that signs usage', () => {
  const install = (version: string) => {
    const scripts = join(dir, 'cache', 'tokenscope', version, 'scripts')
    mkdirSync(scripts, { recursive: true })
    for (const file of ['otel-headers-helper.sh', 'otel-headers-helper.ps1']) writeFileSync(join(scripts, file), '')
    return scripts
  }
  // why(invariant): the command as setup writes it on the system the test runs on; Windows gets a PowerShell one.
  const command = (scriptsDir: string) => buildHelperCommand({ tool: 'claude-code', platform: process.platform }, { scriptsDir })

  it('is fine in the running version, and in a newer one', () => {
    const [old, now] = [install('0.1.60'), install('0.1.67')]
    expect(helperReport(command(now), now)).toBeNull()
    expect(helperReport(command(now), old)).toBeNull()
  })

  it('is reported in an older version, compared as numbers', () => {
    const [old, now] = [install('0.1.9'), install('0.1.67')]
    const r = helperReport(command(old), now)
    expect(r?.ok).toBe(false)
    expect(r?.message).toContain('0.1.9')
    expect(r?.message).toContain('/tokenscope:setup')
  })

  it('is reported when its file is gone', () => {
    const now = install('0.1.67')
    expect(helperReport(command(join(dir, 'cache', 'tokenscope', '0.1.60', 'scripts')), now)?.message).toContain('missing')
  })

  it('says nothing about a helper that is not ours, or a copy run from another place', () => {
    const now = install('0.1.67')
    expect(helperReport('/opt/other/helper.sh', now)).toBeNull()
    expect(helperReport(null, now)).toBeNull()
    const checkout = join(dir, 'src', 'plugin', 'scripts')
    mkdirSync(checkout, { recursive: true })
    expect(helperReport(command(now), checkout)).toBeNull()
  })
})
