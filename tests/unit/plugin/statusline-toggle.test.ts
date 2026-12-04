import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const POSIX_ONLY = process.platform === 'win32'

const SCRIPT = resolve(__dirname, '../../../plugin/scripts/statusline-toggle.mjs')

let home: string
let claudeDir: string
let settingsPath: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ts-sl-toggle-'))
  claudeDir = join(home, '.claude')
  mkdirSync(claudeDir, { recursive: true })
  settingsPath = join(claudeDir, 'settings.json')
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function runToggle(arg: string) {
  return spawnSync(process.execPath, [SCRIPT, arg], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  })
}

const ENROLLED = {
  otelHeadersHelper: '/opt/plugin/scripts/otel-headers-helper.sh',
  env: {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    TOKENSCOPE_OAUTH_REFRESH_TOKEN: 'rt_durable_secret',
    OTEL_RESOURCE_ATTRIBUTES: 'tokenscope.instance_id=abc,tool=claude-code',
  },
  permissions: { allow: ['Bash(ls:*)'] },
}

describe.skipIf(POSIX_ONLY)('statusline-toggle — corrupt settings.json (PLG-1)', () => {
  const CORRUPT = '{ "env": { "TOKENSCOPE_OAUTH_REFRESH_TOKEN": "rt_secret", '

  it.each(['on', 'off', ''])('arg %j: exits non-zero and leaves the file byte-identical', (arg) => {
    writeFileSync(settingsPath, CORRUPT)
    const r = runToggle(arg)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/not valid JSON|refusing/i)
    expect(readFileSync(settingsPath, 'utf8')).toBe(CORRUPT)
  })

  it('does not leave a temp file behind on refusal', () => {
    writeFileSync(settingsPath, CORRUPT)
    runToggle('on')
    expect(readdirSync(claudeDir)).toEqual(['settings.json'])
  })
})

describe.skipIf(POSIX_ONLY)('statusline-toggle — happy path preserves enrolment', () => {
  it("'on' installs the status line WITHOUT dropping env/permissions/otelHeadersHelper", () => {
    writeFileSync(settingsPath, JSON.stringify(ENROLLED, null, 2) + '\n')
    const r = runToggle('on')
    expect(r.status).toBe(0)
    const next = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(next.statusLine?.command).toContain('statusline.mjs')
    expect(next.env).toEqual(ENROLLED.env)
    expect(next.permissions).toEqual(ENROLLED.permissions)
    expect(next.otelHeadersHelper).toBe(ENROLLED.otelHeadersHelper)
    expect(readdirSync(claudeDir)).toEqual(['settings.json'])
  })

  it("'off' removes only the TokenScope status line and keeps everything else", () => {
    writeFileSync(settingsPath, JSON.stringify(ENROLLED, null, 2) + '\n')
    expect(runToggle('on').status).toBe(0)
    const r = runToggle('off')
    expect(r.status).toBe(0)
    const next = JSON.parse(readFileSync(settingsPath, 'utf8'))
    expect(next.statusLine).toBeUndefined()
    expect(next.env).toEqual(ENROLLED.env)
  })
})
