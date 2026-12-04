import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { trustFindings, trustCounts, trustFiles } from '../../../scripts/lib/trust-scan.mjs'

const ROOT = join(__dirname, '..', '..', '..')

type Finding = { line: number; kind: string; text: string }
const find = (code: string, file = 'x.mjs'): Finding[] => trustFindings(code, file)
const kinds = (code: string) => find(code).map((f) => f.kind)

describe('trust scan: what it flags', () => {
  it.each([
    ['process.env.HOME', 'home-env'],
    ['process.env.USERPROFILE', 'home-env'],
    ['env.HOME', 'home-env'],
    ["process.env['HOME']", 'home-env'],
    ['env["USERPROFILE"]', 'home-env'],
    ['env[`HOME`]', 'home-env'],
    ['process.env.SystemRoot', 'systemroot'],
    ["env['SystemRoot']", 'systemroot'],
    ['env.SYSTEMROOT', 'systemroot'],
    ['env.systemroot', 'systemroot'],
    ['const { HOME } = process.env', 'home-env'],
    ['const { HOME: h, SystemRoot } = process.env', 'home-env,systemroot'],
    ['const { ["HOME"]: h } = process.env', 'home-env'],
    ["const { 'SystemRoot': s } = process.env", 'systemroot'],
    ["import os from 'os'; os['homedir']()", 'homedir'],
    ["import * as os from 'os'; os[\"userInfo\"]()", 'userinfo'],
    ['const env = process.env; use(env.HOME)', 'home-env'],
    ["process['env'].HOME", 'home-env'],
    ["const e = process['env']; use(e.HOME)", 'home-env'],
    ['const e = process.env; const f = e; use(f.USERPROFILE)', 'home-env'],
    ["import { homedir } from 'os'; homedir()", 'homedir'],
    ["import { homedir as hd } from 'node:os'; hd()", 'homedir'],
    ["import os from 'node:os'; os.homedir()", 'homedir'],
    ["import * as os from 'os'; os.userInfo()", 'userinfo'],
    ["const os = require('os'); os.homedir(); os.userInfo()", 'homedir,userinfo'],
    ["const { homedir } = require('node:os'); homedir()", 'homedir'],
    ["import { userInfo } from 'os'; userInfo()", 'userinfo'],
  ])('%s', (code, expected) => {
    expect(kinds(code).join(',')).toBe(expected)
  })

  it('parses TypeScript sources', () => {
    expect(find('const h: string = process.env.HOME as string', 'x.ts')).toHaveLength(1)
  })

  it('ignores near misses, strings and comments', () => {
    for (const code of [
      'env.HOMEPAGE',
      'realHome()',
      'process.env.PATH',
      'const homedir = () => 1; homedir()',
      'const { PATH } = process.env',
      "const s = 'process.env.HOME'",
      'const s = `$HOME and ${x} SystemRoot`',
      '// uses process.env.HOME and homedir()',
      '/* env.SystemRoot */',
      'const other = {}; other.HOME',
      "const msg = 'set HOME to a real path'",
    ]) {
      expect(find(code), code).toEqual([])
    }
  })

  it('reports the line and the text of a finding', () => {
    const f = find('const a = 1\n  const h = process.env.HOME\n')
    expect(f).toEqual([{ line: 2, kind: 'home-env', text: 'const h = process.env.HOME' }])
  })
})

describe('trust scan: exemptions', () => {
  it('honours a note on the same line or the line above', () => {
    expect(find('const h = process.env.HOME // trust-ok: file Claude Code reads itself')).toEqual([])
    expect(find('// trust-ok: file Claude Code reads itself\nconst h = process.env.HOME')).toEqual([])
    expect(find('// homedir-ok: file Claude Code reads itself\nconst h = process.env.HOME')).toEqual([])
  })

  it('does not honour a note with no reason', () => {
    expect(find('const h = process.env.HOME // trust-ok:')).toHaveLength(1)
    expect(find('const h = process.env.HOME // homedir-ok:   ')).toHaveLength(1)
    expect(find('// trust-ok:\nconst h = process.env.HOME')).toHaveLength(1)
  })

  it('does not honour a note two lines up, or a note in a string', () => {
    expect(find('// trust-ok: reason\n\nconst h = process.env.HOME')).toHaveLength(1)
    expect(find("const note = 'trust-ok: reason'\nconst h = process.env.HOME")).toHaveLength(1)
    expect(find('const note = "// trust-ok: example"\nconst h = process.env.HOME')).toHaveLength(1)
    expect(find('const h = process.env.HOME + "// trust-ok: example"')).toHaveLength(1)
    expect(find('const note = `\n// trust-ok: example\n`\nconst h = process.env.HOME')).toHaveLength(1)
  })

  it('exempts only the annotated finding', () => {
    const f = find('const a = process.env.HOME // trust-ok: why\n\nconst b = process.env.USERPROFILE')
    expect(f.map((x) => x.line)).toEqual([3])
  })
})

describe('plugin trust-class lint', () => {
  it('sees the plugin files (the scan is live)', () => {
    const files: string[] = trustFiles(ROOT)
    expect(files.length).toBeGreaterThan(20)
    expect(files).toContain('plugin/scripts/real-home.mjs')
    expect(files).toContain('copilot-plugin/scripts/emit-helper-spawn.mjs')
    expect(typeof trustCounts(ROOT)).toBe('object')
    expect(find('const h = process.env.HOME')).toHaveLength(1)
  })
})
