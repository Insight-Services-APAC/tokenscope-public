import { defineEventHandler } from 'h3'
import { enforceRequestRateLimit } from '../utils/request-rate-limit'

export function isRateLimitExempt(path: string): boolean {
  const q = path.indexOf('?')
  const pathname = q === -1 ? path : path.slice(0, q)
  // why(security): /api/health is probed by the platform with no caller identity; hashed assets are static and cheap.
  return pathname === '/api/health' || pathname.startsWith('/_nuxt/')
}

export default defineEventHandler((event) => {
  if (isRateLimitExempt(event.path)) return
  enforceRequestRateLimit(event)
})
