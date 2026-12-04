// @vitest-environment node
import { describe, it, expect, beforeAll } from 'vitest'
import type { H3Event } from 'h3'
import {
  issueSystemToken,
  presentedToken,
  requireSystemClient,
  SYSTEM_TOKEN_PATTERN,
} from '../../../server/system-access/credential'
import { enforceRateLimit } from '../../../server/system-access/rate-limit'

beforeAll(() => {
  process.env.NUXT_HMAC_SESSION_KEY = 'system-access-unit-hmac-key-padded-beyond-32'
})

function ev(authorization?: string): H3Event {
  const headers: Record<string, string> = authorization ? { authorization } : {}
  const res: Record<string, unknown> = {}
  return {
    method: 'GET',
    path: '/x',
    context: {},
    node: {
      req: { method: 'GET', url: '/x', headers, socket: { remoteAddress: '127.0.0.1' } },
      res: {
        statusCode: 200,
        getHeader: (k: string) => res[k.toLowerCase()],
        setHeader: (k: string, v: unknown) => {
          res[k.toLowerCase()] = v
        },
        removeHeader() {},
        appendHeader() {},
        headersSent: false,
      },
    },
  } as unknown as H3Event
}

describe('issueSystemToken', () => {
  it('mints a tsk_ token of 32 random bytes, a 64 character hash and a four character hint', () => {
    const a = issueSystemToken()
    const b = issueSystemToken()
    expect(a.token).toMatch(SYSTEM_TOKEN_PATTERN)
    expect(a.token).not.toBe(b.token)
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.hash).not.toBe(b.hash)
    expect(a.hash).not.toContain(a.token)
    expect(a.hint).toBe(a.token.slice(-4))
  })
})

describe('presentedToken', () => {
  it('reads a Bearer header only', () => {
    expect(presentedToken(ev('Bearer abc'))).toBe('abc')
    expect(presentedToken(ev('bearer abc'))).toBe('abc')
    expect(presentedToken(ev('Basic abc'))).toBeNull()
    expect(presentedToken(ev('Bearer a b'))).toBeNull()
    expect(presentedToken(ev())).toBeNull()
  })
})

describe('requireSystemClient', () => {
  it('answers 401 with a WWW-Authenticate challenge before any lookup for a missing or malformed token', async () => {
    for (const header of [undefined, 'Bearer nope', `Bearer tsk_${'A'.repeat(42)}`, `Bearer tsk_${'A'.repeat(44)}`]) {
      const event = ev(header)
      const err = await requireSystemClient(event).catch((e: { statusCode?: number }) => e)
      expect((err as { statusCode?: number }).statusCode).toBe(401)
      expect(event.node.res.getHeader('www-authenticate')).toContain('Bearer')
    }
  })
})

describe('enforceRateLimit', () => {
  const tx = (calls: number[]) => {
    const sqlSeen: string[] = []
    let i = 0
    return {
      sqlSeen,
      execute: async (q: { queryChunks?: unknown[] }) => {
        sqlSeen.push(JSON.stringify(q.queryChunks ?? []))
        return i === 0 || sqlSeen.at(-1)!.includes('INSERT') ? [{ calls: calls[i++] ?? 1 }] : []
      },
    }
  }

  it('lets a call through up to the limit and refuses the next with the seconds left in the minute', async () => {
    const now = new Date('2026-06-10T12:00:45.000Z')
    const ok = await enforceRateLimit(tx([2]) as never, '9a1e0000-0000-4000-8000-000000000001', 2, now)
    expect(ok).toEqual({ ok: true, calls: 2 })
    const refused = await enforceRateLimit(tx([3]) as never, '9a1e0000-0000-4000-8000-000000000001', 2, now)
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 15 })
  })

  it('never reports less than one second', async () => {
    const now = new Date('2026-06-10T12:00:59.999Z')
    const refused = await enforceRateLimit(tx([9]) as never, '9a1e0000-0000-4000-8000-000000000001', 1, now)
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 1 })
  })
})
