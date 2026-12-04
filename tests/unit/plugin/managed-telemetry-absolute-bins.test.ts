import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const BUNDLES = [
  ['claude lane', resolve(__dirname, '../../../plugin/scripts/managed-telemetry.mjs')],
  ['copilot lane', resolve(__dirname, '../../../copilot-plugin/scripts/managed-telemetry.mjs')],
] as const

describe.each(BUNDLES)('%s — native MDM probes spawn absolute paths', (_label, path) => {
  const src = readFileSync(path, 'utf8')

  it('never spawns a bare `reg`', () => {
    expect(src, 'bare `reg` is resolved from CWD before PATH on Windows').not.toMatch(
      /exec\(\s*['"]reg['"]/,
    )
    expect(src).toMatch(/exec\(REG_EXE,/)
  })

  it('builds the reg.exe path from a LITERAL, never from the environment', () => {
    expect(src, 'reg.exe path is still environment-derived').not.toMatch(/REG_EXE\s*=.*process\.env/)
    expect(src).toMatch(/const REG_EXE = 'C:\\\\Windows\\\\System32\\\\reg\.exe'/)
  })

  it('never spawns a bare `defaults`', () => {
    expect(src).not.toMatch(/exec\(\s*['"]defaults['"]/)
    expect(src).toMatch(/const DEFAULTS_BIN = '\/usr\/bin\/defaults'/)
    expect(src).toMatch(/exec\(DEFAULTS_BIN,/)
  })

  it('reads NO environment variable to decide which binary to execute', () => {
    const spawnRegion = src.slice(src.indexOf('const REG_EXE'), src.indexOf('function readMacosNativeMdm'))
    expect(spawnRegion, 'an env read decides which binary runs').not.toContain('process.env')
  })
})
