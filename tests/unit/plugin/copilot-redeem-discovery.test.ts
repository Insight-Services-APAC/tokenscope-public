// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, cpSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SCRIPTS = join(process.cwd(), 'plugin', 'scripts')
const DISCOVERED = 'discovered-host.invalid'

let root: string
let script: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'ts-redeem-disc-'))
  mkdirSync(join(root, 'pkg'), { recursive: true })
  cpSync(SCRIPTS, join(root, 'pkg', 'scripts'), { recursive: true })
  script = join(root, 'pkg', 'scripts', 'copilot-redeem.mjs')
})

afterAll(() => {
  if (root && root.startsWith(tmpdir())) rmSync(root, { recursive: true, force: true })
})

function writeMcpJson(url: string): void {
  writeFileSync(
    join(root, 'pkg', '.mcp.json'),
    JSON.stringify({ mcpServers: { tokenscope: { url } } }),
  )
}

function clearMcpJson(): void {
  rmSync(join(root, 'pkg', '.mcp.json'), { force: true })
}

function run(env: Record<string, string | undefined>): string {
  try {
    return execFileSync(process.execPath, [script, '--handoff-code', 'fixture-code'], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, TOKENSCOPE_API_BASE: undefined, ...env },
      timeout: 30_000,
    })
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string }
    return `${err.stdout ?? ''}${err.stderr ?? ''}`
  }
}

describe('copilot-redeem api-base resolution', () => {
  it('discovers the api base from the plugin tree .mcp.json when no flag or env is given', () => {
    writeMcpJson(`https://${DISCOVERED}/api/v1/mcp`)
    const out = run({})
    expect(out).toContain(DISCOVERED)
    expect(out).not.toContain('Cannot resolve a safe redeem URL')
  })

  it('an EMPTY TOKENSCOPE_API_BASE does not suppress discovery', () => {
    writeMcpJson(`https://${DISCOVERED}/api/v1/mcp`)
    const out = run({ TOKENSCOPE_API_BASE: '' })
    expect(out).toContain(DISCOVERED)
    expect(out).not.toContain('Cannot resolve a safe redeem URL')
  })

  it('a whitespace-only TOKENSCOPE_API_BASE does not suppress discovery either', () => {
    writeMcpJson(`https://${DISCOVERED}/api/v1/mcp`)
    const out = run({ TOKENSCOPE_API_BASE: '   ' })
    expect(out).toContain(DISCOVERED)
  })

  it('TOKENSCOPE_API_BASE does NOT outrank discovery, because a repo can set it', () => {
    writeMcpJson(`https://${DISCOVERED}/api/v1/mcp`)
    const out = run({ TOKENSCOPE_API_BASE: 'https://explicit-host.invalid' })
    expect(out).not.toContain('explicit-host.invalid')
    expect(out).toContain(DISCOVERED)
  })

  it('fails with the actionable message when there is nothing to discover', () => {
    clearMcpJson()
    const out = run({})
    expect(out).toContain('Cannot resolve a safe redeem URL')
    expect(out).toContain('--api-base')
  })

  it('a plain-http .mcp.json url is refused, and the rejected value is NOT printed', () => {
    writeMcpJson(`http://${DISCOVERED}/api/v1/mcp`)
    const out = run({})
    expect(out).toContain('Cannot resolve a safe redeem URL')
    expect(out).not.toContain(DISCOVERED)
  })

  it('a malformed .mcp.json falls through to the actionable error rather than throwing', () => {
    writeFileSync(join(root, 'pkg', '.mcp.json'), '{ this is not json')
    const out = run({})
    expect(out).toContain('Cannot resolve a safe redeem URL')
    expect(out).not.toMatch(/SyntaxError|Unexpected token/)
  })
})
