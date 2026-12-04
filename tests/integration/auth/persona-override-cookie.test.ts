import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  setPersonaOverrideCookie,
  readPersonaOverrideCookie,
  clearPersonaOverrideCookie,
  PERSONA_OVERRIDE_COOKIE_NAME,
  PERSONA_OVERRIDE_MAX_AGE_SECONDS,
  personaOverrideIsFresh,
  type PersonaOverridePayload,
} from '../../../server/utils/persona-override-cookie'

const VALID: PersonaOverridePayload = {
  targetTeammateId: '00000000-0000-0000-0000-000000000001',
  issuedAt: new Date().toISOString(),
  impersonatorOid: 'oid-real-admin',
  impersonatorEmail: 'admin@example.com',
}

beforeAll(() => {
  process.env.NUXT_SESSION_SECRET = 'test-secret-padded-to-thirty-two-chars-or-more'
})

function makeEvent() {
  const cookies = new Map<string, string>()
  return {
    cookies,
    node: {
      req: {
        get headers() {
          return { cookie: Array.from(cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ') }
        },
        get socket() { return undefined },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        getHeader(name: string) { return this._headers[name.toLowerCase()] },
        setHeader(name: string, value: string | string[]) {
          this._headers[name.toLowerCase()] = value
          if (name.toLowerCase() === 'set-cookie') {
            const items = Array.isArray(value) ? value : [value]
            for (const item of items) {
              const [pair] = item.split(';')
              const eq = pair!.indexOf('=')
              const k = pair!.slice(0, eq)
              const v = pair!.slice(eq + 1)
              if (v === '' && item.includes('Max-Age=0')) cookies.delete(k)
              else cookies.set(k, v)
            }
          }
        },
        removeHeader(name: string) { this._headers[name.toLowerCase()] = '' },
        appendHeader(name: string, value: string | string[]) {
          const incoming = Array.isArray(value) ? value : [value]
          if (name.toLowerCase() === 'set-cookie') {
            for (const item of incoming) {
              const [pair] = item.split(';')
              const eq = pair!.indexOf('=')
              const k = pair!.slice(0, eq)
              const v = pair!.slice(eq + 1)
              if (v === '' && item.includes('Max-Age=0')) cookies.delete(k)
              else cookies.set(k, v)
            }
          }
          const existing = this._headers[name.toLowerCase()]
          this._headers[name.toLowerCase()] = existing
            ? (Array.isArray(existing) ? existing : [existing]).concat(incoming)
            : incoming
        },
        get headersSent() { return false },
      },
    },
  }
}

describe('persona-override sidecar cookie encode/decode', () => {
  it('roundtrips a valid payload', () => {
    const event = makeEvent()
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], VALID)
    const got = readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])
    expect(got).toEqual(VALID)
  })

  it('roundtrips a dev-mode payload (no impersonator fields)', () => {
    const event = makeEvent()
    const devOnly: PersonaOverridePayload = {
      targetTeammateId: '00000000-0000-0000-0000-000000000002',
      issuedAt: new Date().toISOString(),
    }
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], devOnly)
    const got = readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])
    expect(got).toEqual(devOnly)
  })

  it('clears the cookie', () => {
    const event = makeEvent()
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], VALID)
    expect(readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])).not.toBeNull()
    clearPersonaOverrideCookie(event as unknown as Parameters<typeof clearPersonaOverrideCookie>[0])
    expect(readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])).toBeNull()
  })

  it('rejects a tampered payload', () => {
    const event = makeEvent()
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], VALID)
    const cookieJar = event.cookies
    const raw = cookieJar.get('ts_persona_override')!
    const dot = raw.indexOf('.')
    const payload = raw.slice(0, dot)
    const sig = raw.slice(dot + 1)
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    decoded.targetTeammateId = '99999999-9999-9999-9999-999999999999'
    const tampered = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url')
    cookieJar.set('ts_persona_override', `${tampered}.${sig}`)

    const got = readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])
    expect(got).toBeNull()
  })
})

describe('persona-override sidecar cookie age', () => {
  it('refuses a validly signed cookie whose issuedAt is older than its maximum age', () => {
    const event = makeEvent()
    const old = new Date(Date.now() - (PERSONA_OVERRIDE_MAX_AGE_SECONDS + 60) * 1000).toISOString()
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], { ...VALID, issuedAt: old })
    expect(readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])).toBeNull()
  })

  it('refuses a cookie issued in the future, and one with no usable issuedAt', () => {
    const future = new Date(Date.now() + 3_600_000).toISOString()
    for (const issuedAt of [future, 'not-a-date', '']) {
      const event = makeEvent()
      setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], { ...VALID, issuedAt })
      expect(readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])).toBeNull()
    }
  })

  it('treats a recent issuedAt as fresh', () => {
    expect(personaOverrideIsFresh(new Date().toISOString())).toBe(true)
    expect(personaOverrideIsFresh(new Date(Date.now() - 3_600_000).toISOString())).toBe(true)
  })
})

describe('persona-override sidecar cookie — NUXT_SESSION_SECRET strength floor', () => {
  const ORIGINAL = process.env.NUXT_SESSION_SECRET

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NUXT_SESSION_SECRET
    else process.env.NUXT_SESSION_SECRET = ORIGINAL
  })

  function mintRaw(secret: string, payload: PersonaOverridePayload): string {
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const sig = createHmac('sha256', secret).update(body).digest('hex')
    return `${body}.${sig}`
  }

  it("a 32-char LOW-ENTROPY secret ('a'.repeat(32)) is REJECTED — decode() fails closed (returns null), never throws", () => {
    const weakSecret = 'a'.repeat(32)
    process.env.NUXT_SESSION_SECRET = weakSecret
    const event = makeEvent()
    event.cookies.set(PERSONA_OVERRIDE_COOKIE_NAME, mintRaw(weakSecret, VALID))

    expect(() =>
      readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0]),
    ).not.toThrow()
    expect(
      readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0]),
    ).toBeNull()
  })

  it('a random base64 secret (>= 3.5 bits/byte) is ACCEPTED — round-trips normally', () => {
    process.env.NUXT_SESSION_SECRET = 'xK9mQ2vN8pL4wR7tY1zA5bC3dE6fG0hJiUoPsXcVnBmLkJhGfDsA=='
    const event = makeEvent()
    setPersonaOverrideCookie(event as unknown as Parameters<typeof setPersonaOverrideCookie>[0], VALID)
    const got = readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0])
    expect(got).toEqual(VALID)
  })

  it('still throws (unchanged, pre-existing behaviour) for a missing/too-short secret — only the entropy arm fails closed', () => {
    const shortSecret = 'too-short'
    process.env.NUXT_SESSION_SECRET = shortSecret
    const event = makeEvent()
    event.cookies.set(PERSONA_OVERRIDE_COOKIE_NAME, mintRaw(shortSecret, VALID))
    expect(() =>
      readPersonaOverrideCookie(event as unknown as Parameters<typeof readPersonaOverrideCookie>[0]),
    ).toThrow(/missing or too short/)
  })
})
