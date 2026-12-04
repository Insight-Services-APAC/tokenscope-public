// why(security): secrets are HMAC-hashed with a Key Vault key, not raw SHA-256, so a stolen DB cannot brute-force them.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { requireStrongEnvKey } from './key-strength'

let cachedKey: Buffer | null = null

export function getHmacKey(): Buffer {
  if (cachedKey) return cachedKey
  const raw = requireStrongEnvKey('NUXT_HMAC_SESSION_KEY')
  cachedKey = Buffer.from(raw, 'utf8')
  return cachedKey
}

export function resetHmacKeyForTests(): void {
  cachedKey = null
}

export function hashSessionToken(token: string): string {
  return createHmac('sha256', getHmacKey()).update(token).digest('hex')
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  } catch {
    return false
  }
}
