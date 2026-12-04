import { createError, getHeader, type H3Event } from 'h3'
import { getPublicRequestURL } from '../utils/public-url'

export type OriginPolicyResult =
  | { ok: true }
  | { ok: false; presented: string; expected: string }

export function checkOriginPolicy(opts: {
  method: string
  expectedOrigin: string
  origin?: string | null
  referer?: string | null
}): OriginPolicyResult {
  const method = opts.method.toUpperCase()
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true }
  }

  let presented: string | null = null
  if (opts.origin) {
    presented = opts.origin
  } else if (opts.referer) {
    try {
      presented = new URL(opts.referer).origin
    } catch {
      presented = null
    }
  }

  // why(security): both headers absent is allowed; non-browser callers do not ride a stolen session cookie.
  if (presented !== null && presented !== opts.expectedOrigin) {
    return { ok: false, presented, expected: opts.expectedOrigin }
  }
  return { ok: true }
}

export function assertSameOrigin(event: H3Event): void {
  const result = checkOriginPolicy({
    method: event.method,
    expectedOrigin: getPublicRequestURL(event).origin,
    origin: getHeader(event, 'origin'),
    referer: getHeader(event, 'referer'),
  })
  if (!result.ok) {
    throw createError({
      statusCode: 403,
      statusMessage: 'Cross-origin request rejected',
      data: {
        type: 'https://tokenscope.example.com/errors/csrf',
        title: 'Cross-origin request rejected',
        status: 403,
        detail:
          'State-changing request from a different origin was rejected. ' +
          `Expected ${result.expected}, got ${result.presented}.`,
      },
    })
  }
}
