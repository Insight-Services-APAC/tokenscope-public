import { defineEventHandler } from 'h3'
import { enforceBodyLimit } from '../utils/body-limit'
import { enforceRequestRateLimit } from '../utils/request-rate-limit'

export function isRateLimitExempt(path: string): boolean {
  const q = path.indexOf('?')
  const pathname = q === -1 ? path : path.slice(0, q)
  // why(security): /api/health is probed by the platform with no caller identity; hashed assets are static and cheap.
  return pathname === '/api/health' || pathname.startsWith('/_nuxt/')
}

export default defineEventHandler(async (event) => {
  // why(security): the count comes first, so a caller over the limit cannot make the server read a body.
  if (!isRateLimitExempt(event.path)) enforceRequestRateLimit(event)
  await enforceBodyLimit(event)
})
