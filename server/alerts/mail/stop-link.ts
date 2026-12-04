import { createHmac, timingSafeEqual } from 'node:crypto'
import { isAtOnceKey, type StopWhat } from '../../../shared/alerts/mail'

export const STOP_LINK_DAYS = 60
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// why(security): the link is the credential (HMAC over its payload) and can only turn that one setting off.
function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

export function stopToken(secret: string, teammateId: string, what: StopWhat, since: Date, now: Date): string {
  const payload = Buffer.from(
    JSON.stringify({ t: teammateId, w: what, s: since.getTime(), e: Math.floor(now.getTime() / 1000) + STOP_LINK_DAYS * 86_400 }),
  ).toString('base64url')
  return `${payload}.${sign(payload, secret)}`
}

export function stopUrl(origin: string, token: string): string {
  return `${origin}/mail/stop?t=${encodeURIComponent(token)}`
}

export function stopApiUrl(origin: string, token: string): string {
  return `${origin}/api/v1/mail/stop?t=${encodeURIComponent(token)}`
}

export type StopCheck = { ok: true; teammateId: string; what: StopWhat; since: Date } | { ok: false; reason: 'invalid' | 'expired' }

export function verifyStopToken(secret: string, token: string | undefined, now: Date): StopCheck {
  if (!token || token.length > 512) return { ok: false, reason: 'invalid' }
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { ok: false, reason: 'invalid' }
  const payload = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1), 'base64url')
  const want = Buffer.from(sign(payload, secret), 'base64url')
  if (given.length !== want.length || !timingSafeEqual(given, want)) return { ok: false, reason: 'invalid' }
  let p: { t?: unknown; w?: unknown; s?: unknown; e?: unknown }
  try {
    p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'invalid' }
  }
  if (typeof p.t !== 'string' || !UUID.test(p.t)) return { ok: false, reason: 'invalid' }
  if (typeof p.w !== 'string' || (p.w !== 'summary' && !isAtOnceKey(p.w))) return { ok: false, reason: 'invalid' }
  if (typeof p.s !== 'number' || !Number.isFinite(p.s)) return { ok: false, reason: 'invalid' }
  if (typeof p.e !== 'number' || !Number.isFinite(p.e)) return { ok: false, reason: 'invalid' }
  if (p.e * 1000 <= now.getTime()) return { ok: false, reason: 'expired' }
  return { ok: true, teammateId: p.t, what: p.w as StopWhat, since: new Date(p.s) }
}
