import { createHmac, timingSafeEqual } from 'node:crypto'
import { deleteCookie, getCookie, setCookie, type H3Event } from 'h3'
import { checkEnvKeyStrength } from '../auth/key-strength'

export const PERSONA_OVERRIDE_COOKIE_NAME = 'ts_persona_override'

export interface PersonaOverridePayload {
  targetTeammateId: string
  issuedAt: string
  impersonatorOid?: string
  impersonatorEmail?: string
}

export const PERSONA_OVERRIDE_MAX_AGE_SECONDS = 8 * 60 * 60
const FUTURE_SKEW_MS = 5 * 60_000

const COOKIE_OPTIONS = {
  maxAge: PERSONA_OVERRIDE_MAX_AGE_SECONDS,
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/',
  secure: process.env.NODE_ENV === 'production',
}

// why(security): low-entropy secret fails closed (null = no override), never a 500.
function getSecret(): string | null {
  const secret = process.env.NUXT_SESSION_SECRET
  if (!secret || secret.length < 32) {
    throw new Error('NUXT_SESSION_SECRET is missing or too short (need >= 32 chars)')
  }
  const result = checkEnvKeyStrength('NUXT_SESSION_SECRET')
  if (!result.ok) return null
  return secret
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

function verify(payload: string, signature: string, secret: string): boolean {
  const expected = sign(payload, secret)
  try {
    const a = Buffer.from(signature, 'hex')
    const b = Buffer.from(expected, 'hex')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function encode(payload: PersonaOverridePayload): string {
  const secret = getSecret()
  if (!secret) {
    throw new Error(
      'NUXT_SESSION_SECRET has insufficient entropy (need >= 3.5 bits/byte). ' +
        'Generate via: openssl rand -base64 48',
    )
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${body}.${sign(body, secret)}`
}

// why(security): the server refuses an old cookie itself; maxAge only asks the browser to drop it.
export function personaOverrideIsFresh(issuedAt: unknown, nowMs: number = Date.now()): boolean {
  if (typeof issuedAt !== 'string') return false
  const at = Date.parse(issuedAt)
  if (!Number.isFinite(at)) return false
  return at <= nowMs + FUTURE_SKEW_MS && nowMs - at <= PERSONA_OVERRIDE_MAX_AGE_SECONDS * 1000
}

function decode(raw: string): PersonaOverridePayload | null {
  const secret = getSecret()
  if (!secret) return null
  const dot = raw.indexOf('.')
  if (dot < 1 || dot === raw.length - 1) return null
  const body = raw.slice(0, dot)
  const signature = raw.slice(dot + 1)
  if (!verify(body, signature, secret)) return null
  try {
    const json = Buffer.from(body, 'base64url').toString('utf8')
    const payload = JSON.parse(json) as PersonaOverridePayload
    return personaOverrideIsFresh(payload.issuedAt) ? payload : null
  } catch {
    return null
  }
}

export function setPersonaOverrideCookie(
  event: H3Event,
  payload: PersonaOverridePayload,
): void {
  setCookie(event, PERSONA_OVERRIDE_COOKIE_NAME, encode(payload), COOKIE_OPTIONS)
}

export function readPersonaOverrideCookie(event: H3Event): PersonaOverridePayload | null {
  const raw = getCookie(event, PERSONA_OVERRIDE_COOKIE_NAME)
  if (!raw) return null
  return decode(raw)
}

export function clearPersonaOverrideCookie(event: H3Event): void {
  deleteCookie(event, PERSONA_OVERRIDE_COOKIE_NAME, { path: '/' })
}
