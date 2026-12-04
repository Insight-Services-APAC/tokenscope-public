import { describe, it, expect } from 'vitest'
import { inspect } from 'node:util'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertSafeEndpoint,
  unsafeEndpointError,
} from '../../../plugin/scripts/endpoint-guard.mjs'

describe('assertSafeEndpoint — table', () => {
  const cases: Array<{ name: string; url: string; allowLoopback?: boolean; ok: boolean }> = [
    {
      name: 'https-offhost: a real https URL',
      url: 'https://tokenscope.example.com/api/v1/instances/x/bearer',
      ok: true,
    },
    {
      name: 'https-offhost with allowLoopback true still passes',
      url: 'https://tokenscope.example.com/x',
      allowLoopback: true,
      ok: true,
    },
    {
      name: 'http-offhost: plaintext to a real host is REJECTED',
      url: 'http://tokenscope.example.com/x',
      ok: false,
    },
    {
      name: 'http-offhost even WITH allowLoopback (off-box is still off-box)',
      url: 'http://evil.example.com/x',
      allowLoopback: true,
      ok: false,
    },
    {
      name: 'http-loopback (127.0.0.1) with allowLoopback → PASSES',
      url: 'http://127.0.0.1:3450/api/v1/x',
      allowLoopback: true,
      ok: true,
    },
    {
      name: 'http-loopback (localhost) with allowLoopback → PASSES',
      url: 'http://localhost:3450/x',
      allowLoopback: true,
      ok: true,
    },
    {
      name: 'http-loopback (::1) with allowLoopback → PASSES',
      url: 'http://[::1]:3450/x',
      allowLoopback: true,
      ok: true,
    },
    {
      name: 'http-loopback WITHOUT allowLoopback (default false) → REJECTED',
      url: 'http://127.0.0.1:3450/x',
      ok: false,
    },
    {
      name: 'leading-dash: rejected regardless of allowLoopback',
      url: '-K/tmp/x',
      allowLoopback: true,
      ok: false,
    },
    {
      name: 'leading-dash on an otherwise-valid-looking value',
      url: '-https://example.com',
      ok: false,
    },
    { name: 'non-URL: plain garbage string', url: 'not a url at all', ok: false },
    { name: 'non-URL: empty string', url: '', ok: false },
    { name: 'non-URL: whitespace only', url: '   ', ok: false },
    {
      name: 'non-https scheme other than http (e.g. ftp) off-box',
      url: 'ftp://example.com/x',
      ok: false,
    },
  ]

  for (const c of cases) {
    it(c.name, () => {
      if (c.ok) {
        expect(() => assertSafeEndpoint(c.url, { allowLoopback: c.allowLoopback })).not.toThrow()
      } else {
        expect(() => assertSafeEndpoint(c.url, { allowLoopback: c.allowLoopback })).toThrow()
      }
    })
  }

  it('returns the parsed URL on success', () => {
    const parsed = assertSafeEndpoint('https://tokenscope.example.com/api/v1/x')
    expect(parsed).toBeInstanceOf(URL)
    expect(parsed.hostname).toBe('tokenscope.example.com')
  })

  it('rejects non-string input', () => {
    expect(() => assertSafeEndpoint(null as unknown as string)).toThrow()
    expect(() => assertSafeEndpoint(undefined as unknown as string)).toThrow()
  })
})

describe('endpoint errors carry a VALUE-FREE reason code (CodeQL: clear-text logging)', () => {
  const cases: Array<[string, string]> = [
    ['', 'empty'],
    ['-K/tmp/payload', 'leading-dash'],
    ['not a url at all', 'not-a-url'],
    ['http://attacker.example.com/bearer', 'insecure-scheme'],
  ]
  for (const [input, reason] of cases) {
    it(`${JSON.stringify(input)} → reason '${reason}'`, () => {
      try {
        assertSafeEndpoint(input)
        throw new Error('should have thrown')
      } catch (e: unknown) {
        expect((e as { reason?: string }).reason).toBe(reason)
      }
    })
  }

  it('a reason code never contains the rejected value', () => {
    const secretish = 'http://attacker.example.com/steal?t=SUPER_SECRET_VALUE'
    try {
      assertSafeEndpoint(secretish)
    } catch (e: unknown) {
      const reason = (e as { reason?: string }).reason ?? ''
      expect(reason).not.toContain('SUPER_SECRET_VALUE')
      expect(reason).not.toContain('attacker.example.com')
      expect(reason).toBe('insecure-scheme')
    }
  })
})

describe('unsafeEndpointError — no untrusted byte survives into any printable field', () => {
  const MARKER = 'super-secret-host-abc123.evil.example.com'

  function rejected(url: string): unknown {
    try {
      assertSafeEndpoint(url)
      throw new Error('expected assertSafeEndpoint to reject')
    } catch (err) {
      return err
    }
  }

  const vectors: Array<{ name: string; url: string; reason: string }> = [
    {
      name: 'insecure-scheme (value appears in the raw message)',
      url: `http://${MARKER}/x`,
      reason: 'insecure-scheme',
    },
    { name: 'not-a-url', url: `not a url ${MARKER}`, reason: 'not-a-url' },
    { name: 'leading-dash', url: `-${MARKER}`, reason: 'leading-dash' },
    { name: 'empty', url: '', reason: 'empty' },
  ]

  for (const v of vectors) {
    it(`${v.name}: redacted error leaks nothing under util.inspect`, () => {
      const raw = rejected(v.url)
      const redacted = unsafeEndpointError('Test bundle field', raw)

      if (v.reason !== 'empty') {
        expect(inspect(raw, { depth: null })).toContain(MARKER)
      }

      expect(redacted.message).not.toContain(MARKER)
      expect(inspect(redacted, { depth: null })).not.toContain(MARKER)
      expect((redacted as { cause?: unknown }).cause).toBeUndefined()
      expect(redacted.message).toContain('Test bundle field')
      expect((redacted as { reason?: string }).reason).toBe(v.reason)
    })
  }

  it('falls back to a stable reason when handed a non-endpoint-guard error', () => {
    const out = unsafeEndpointError('Some field', new Error(`boom ${MARKER}`))
    expect(inspect(out, { depth: null })).not.toContain(MARKER)
    expect((out as { reason?: string }).reason).toBe('invalid')
  })
})

describe('endpoint-guard call sites', () => {
  const SCRIPTS = join(process.cwd(), 'plugin', 'scripts')

  const CONSUMERS = readdirSync(SCRIPTS)
    .filter((f) => f.endsWith('.mjs'))
    .filter((f) => readFileSync(join(SCRIPTS, f), 'utf8').includes('assertSafeEndpoint('))
    .filter((f) => f !== 'endpoint-guard.mjs')
    .sort()

  it('discovers the guard consumers (vacuity guard for the pin below)', () => {
    expect(CONSUMERS.length).toBeGreaterThanOrEqual(3)
    expect(CONSUMERS).toEqual(
      expect.arrayContaining(['claude-redeem.mjs', 'copilot-redeem.mjs', 'copilot-emit.mjs']),
    )
  })

  function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  }

  function blocks(code: string): Array<[number, number]> {
    const stack: number[] = []
    const found: Array<[number, number]> = []
    let i = 0
    while (i < code.length) {
      const c = code[i]
      if (c === '"' || c === "'" || c === '`') {
        const quote = c
        i++
        while (i < code.length) {
          if (code[i] === '\\') {
            i += 2
            continue
          }
          if (code[i] === quote) break
          i++
        }
        i++
        continue
      }
      if (c === '{') stack.push(i)
      else if (c === '}') {
        const open = stack.pop()
        if (open !== undefined) found.push([open, i])
      }
      i++
    }
    return found
  }

  function guardOffsets(code: string): number[] {
    const out: number[] = []
    for (
      let i = code.indexOf('assertSafeEndpoint(');
      i !== -1;
      i = code.indexOf('assertSafeEndpoint(', i + 1)
    ) {
      if (code.slice(0, i).endsWith('import { ')) continue
      out.push(i)
    }
    return out
  }

  function stripCalls(code: string, name: string): string {
    let out = ''
    let i = 0
    while (i < code.length) {
      const at = code.indexOf(`${name}(`, i)
      if (at === -1) {
        out += code.slice(i)
        break
      }
      out += code.slice(i, at)
      let depth = 0
      let j = at + name.length
      for (; j < code.length; j++) {
        if (code[j] === '(') depth++
        else if (code[j] === ')') {
          depth--
          if (depth === 0) {
            j++
            break
          }
        }
      }
      i = j
    }
    return out
  }

  function enclosingTry(code: string, all: Array<[number, number]>, at: number) {
    return all
      .filter(([open, close]) => open < at && close > at)
      .filter(([open]) => /try\s*$/.test(code.slice(Math.max(0, open - 8), open)))
      .sort((a, b) => b[0] - a[0])[0]
  }

  for (const name of CONSUMERS) {
    it(`${name} never lets a rejected endpoint escape its catch`, () => {
      const src = readFileSync(join(SCRIPTS, name), 'utf8')
      expect(src).toContain('assertSafeEndpoint')

      const code = stripComments(src)
      const all = blocks(code)
      const offsets = guardOffsets(code)
      expect(offsets.length).toBeGreaterThan(0)

      for (const at of offsets) {
        const tryBlock = enclosingTry(code, all, at)
        expect(tryBlock, `${name}: assertSafeEndpoint at ${at} is not inside a try`).toBeTruthy()

        const header = code.slice(tryBlock![1] + 1, tryBlock![1] + 40)
        const bound = /^\s*catch\s*\(/.test(header)
        if (!bound) {
          expect(header, `${name}: guard at ${at} has no catch`).toMatch(/^\s*catch\s*\{/)
          continue
        }

        const bodyOpen = code.indexOf('{', tryBlock![1] + 1)
        const body = all.find(([open]) => open === bodyOpen)
        expect(body, `${name}: could not resolve the catch body at ${at}`).toBeTruthy()
        const catchBody = code.slice(body![0], body![1])

        expect(
          catchBody,
          `${name}: catch for the guard at ${at} binds the error but never redacts it via unsafeEndpointError`,
        ).toContain('unsafeEndpointError(')
        expect(catchBody, `${name}: catch at ${at} re-attaches a cause`).not.toMatch(/cause:\s*err/)
        expect(catchBody, `${name}: catch at ${at} interpolates err.message`).not.toMatch(
          /\$\{[^}]*err(or)?\.message/,
        )

        const boundName = /^\s*catch\s*\(\s*([A-Za-z_$][\w$]*)/.exec(header)?.[1]
        expect(boundName, `${name}: could not read the bound error name at ${at}`).toBeTruthy()
        const withoutRedactions = stripCalls(catchBody, 'unsafeEndpointError')
        expect(
          withoutRedactions,
          `${name}: catch at ${at} still uses '${boundName}' outside unsafeEndpointError, so the rejected endpoint can escape`,
        ).not.toMatch(new RegExp(`\\b${boundName}\\b`))
      }
    })
  }

})
