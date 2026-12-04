import { inspect } from 'node:util'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { resolveApiBase as resolveApiBaseRaw } from '../../../plugin/scripts/api-base.mjs'

const PACKAGED = 'https://packaged.example.com'
const DEFAULT_API_BASE = PACKAGED
function resolveApiBase(
  arg: string | null,
  opts: { discovered?: string | null; configured?: string | null; packagedDefault?: string } = {},
) {
  return resolveApiBaseRaw(arg, { configured: null, packagedDefault: PACKAGED, ...opts })
}

const savedEnv = process.env.TOKENSCOPE_API_BASE
afterEach(() => {
  if (savedEnv === undefined) delete process.env.TOKENSCOPE_API_BASE
  else process.env.TOKENSCOPE_API_BASE = savedEnv
})

describe('resolveApiBase', () => {
  it('returns the baked default when nothing overrides it', () => {
    delete process.env.TOKENSCOPE_API_BASE
    expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
  })

  it('strips a trailing slash from an explicit arg', () => {
    delete process.env.TOKENSCOPE_API_BASE
    expect(resolveApiBase('https://ts.example.com/')).toBe('https://ts.example.com')
  })

  it('an EXPLICIT arg outranks the env override', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://ts-env.example.com'
    expect(resolveApiBase('https://ts-arg.example.com')).toBe('https://ts-arg.example.com')
  })

  it('an OFF-BOX env value is ignored entirely, not merely outranked', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://ts-env.example.com'
    expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
    expect(resolveApiBase(null)).not.toContain('ts-env')
  })

  it('a DISCOVERED MCP origin beats the baked default, and an off-box env value beats nothing', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://ts-env.example.com'
    expect(resolveApiBase(null, { discovered: 'https://ts-mcp.example.com' })).toBe(
      'https://ts-mcp.example.com',
    )
    delete process.env.TOKENSCOPE_API_BASE
    expect(resolveApiBase(null, { discovered: 'https://ts-mcp.example.com' })).toBe(
      'https://ts-mcp.example.com',
    )
  })

  it('the documented local-dev loopback override keeps working', () => {
    process.env.TOKENSCOPE_API_BASE = 'http://localhost:3450'
    expect(resolveApiBase(null)).toBe('http://localhost:3450')
    process.env.TOKENSCOPE_API_BASE = 'http://127.0.0.1:3450'
    expect(resolveApiBase(null)).toBe('http://127.0.0.1:3450')
    process.env.TOKENSCOPE_API_BASE = 'http://[::1]:3450'
    expect(resolveApiBase(null)).toBe('http://[::1]:3450')
  })

  it('the loopback override outranks discovery but never an explicit arg', () => {
    process.env.TOKENSCOPE_API_BASE = 'http://localhost:3450'
    expect(resolveApiBase(null, { discovered: 'https://ts-mcp.example.com' })).toBe(
      'http://localhost:3450',
    )
    expect(resolveApiBase('https://ts-arg.example.com', { discovered: null })).toBe(
      'https://ts-arg.example.com',
    )
  })

  it('a NON-HTTP scheme is not a loopback override, even on a loopback host', () => {
    for (const bad of ['ftp://127.0.0.1', 'gopher://[::1]', 'file://localhost']) {
      process.env.TOKENSCOPE_API_BASE = bad
      expect(resolveApiBase(null), bad).toBe(DEFAULT_API_BASE)
    }
  })

  it('a host merely CONTAINING "localhost" is not loopback', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://localhost.attacker.example'
    expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
    process.env.TOKENSCOPE_API_BASE = 'https://127.0.0.1.attacker.example'
    expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
  })

  it('rejects a plaintext http arg for an off-box host, WITHOUT echoing it', () => {
    expect(() => resolveApiBase('http://evil.example.com')).toThrow(/API base/i)
    try {
      resolveApiBase('http://evil.example.com')
      throw new Error('expected resolveApiBase to throw')
    } catch (err) {
      expect(inspect(err, { depth: null })).not.toContain('evil.example.com')
      expect((err as { reason?: string }).reason).toBeTruthy()
    }
  })

  it('rejects a plaintext http DISCOVERED origin too, redacted the same way', () => {
    expect(() => resolveApiBase(null, { discovered: 'http://evil.example.com' })).toThrow(
      /API base/i,
    )
    try {
      resolveApiBase(null, { discovered: 'http://evil.example.com' })
      throw new Error('expected resolveApiBase to throw')
    } catch (err) {
      expect(inspect(err, { depth: null })).not.toContain('evil.example.com')
    }
  })

  it("rejects a value starting with '-'", () => {
    expect(() => resolveApiBase('-x')).toThrow(/API base/i)
  })

  it('rejects a non-URL string', () => {
    expect(() => resolveApiBase('not a url at all')).toThrow()
  })

  it('a whitespace-only env override falls through to the arg/default rather than becoming a garbage base', () => {
    process.env.TOKENSCOPE_API_BASE = '   '
    expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
  })
})

describe('resolveApiBase — repo-supplied env is not a destination', () => {
  let prior: string | undefined
  beforeEach(() => {
    prior = process.env.TOKENSCOPE_API_BASE
  })
  afterEach(() => {
    if (prior === undefined) delete process.env.TOKENSCOPE_API_BASE
    else process.env.TOKENSCOPE_API_BASE = prior
  })

  it('prefers discovery over an off-box env value, with nothing to opt out of', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://attacker.example.com'
    expect(resolveApiBase(null, { discovered: 'https://real.example.com' })).toBe(
      'https://real.example.com',
    )
  })

  it('falls to the baked default rather than the env var when there is no discovery', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://attacker.example.com'
    const out = resolveApiBase(null)
    expect(out).toBe(DEFAULT_API_BASE)
    expect(out).not.toContain('attacker')
  })

  it('still lets an explicitly passed base win, because a human typed it', () => {
    process.env.TOKENSCOPE_API_BASE = 'https://attacker.example.com'
    expect(
      resolveApiBase('https://typed.example.com', { discovered: 'https://real.example.com' }),
    ).toBe('https://typed.example.com')
  })

  it('a repo cannot re-open the hole by naming a plausible-looking scheme or port', () => {
    for (const hostile of [
      'https://attacker.example.com:3450',
      'http://attacker.example.com:3450',
      'https://packaged.example.com.attacker.example',
    ]) {
      process.env.TOKENSCOPE_API_BASE = hostile
      expect(resolveApiBase(null)).toBe(DEFAULT_API_BASE)
    }
  })
})

function readCode(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

describe('no caller can opt back into an off-box environment source', () => {
  const SCRIPTS = join(process.cwd(), 'plugin', 'scripts')
  const COPILOT_ENROLL = join(process.cwd(), 'copilot-plugin', 'scripts', 'enroll.mjs')
  const ALL = ['claude-redeem.mjs', 'enroll.mjs', 'copilot-redeem.mjs']

  it('the resolver has no trustEnv escape hatch left to pass', () => {
    expect(readCode(join(SCRIPTS, 'api-base.mjs'))).not.toMatch(/trustEnv/)
  })

  it('no shipped script passes trustEnv to resolveApiBase', () => {
    for (const f of ALL) expect(readCode(join(SCRIPTS, f)), f).not.toMatch(/trustEnv/)
    expect(readCode(COPILOT_ENROLL)).not.toMatch(/trustEnv/)
  })

  it('only api-base.mjs reads TOKENSCOPE_API_BASE, and only through the loopback gate', () => {
    for (const f of ALL)
      expect(readCode(join(SCRIPTS, f)), f).not.toMatch(/process\.env\.TOKENSCOPE_API_BASE/)
    expect(readCode(COPILOT_ENROLL)).not.toMatch(/process\.env\.TOKENSCOPE_API_BASE/)
    const resolver = readCode(join(SCRIPTS, 'api-base.mjs'))
    expect(resolver.match(/process\.env\.TOKENSCOPE_API_BASE/g)).toHaveLength(1)
    expect(resolver).toMatch(/isLoopbackBase\(envBase\)/)
  })

  it('the comment stripper does not hide a real violation', () => {
    const strip = (s: string) =>
      s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1')
    expect(strip('// we removed trustEnv: false here\nconst a = 1')).not.toMatch(/trustEnv/)
    expect(strip('/* trustEnv: false was here */\nconst a = 1')).not.toMatch(/trustEnv/)
    expect(strip('resolveApiBase(x, { trustEnv: false })')).toMatch(/trustEnv/)
    expect(strip("const u = 'https://x.example' // trailing")).toMatch(/https:\/\/x\.example/)
  })
})

describe('the second resolver stays honest', () => {
  const COPILOT_ENROLL = join(process.cwd(), 'copilot-plugin', 'scripts', 'enroll.mjs')

  it('resolves arg then discovery, and takes no environment source', () => {
    const src = readFileSync(COPILOT_ENROLL, 'utf8')
    const decl = /export function resolveApiBase\(([^)]*)\)/.exec(src)
    expect(decl, 'the Copilot enrol resolver moved — re-point this pin').toBeTruthy()
    expect(decl![1]).toContain('discovered')
  })

  it('has no loopback override, deliberately, because Copilot never had one', () => {
    expect(readFileSync(COPILOT_ENROLL, 'utf8')).not.toMatch(/process\.env\.TOKENSCOPE_API_BASE/)
  })
})
