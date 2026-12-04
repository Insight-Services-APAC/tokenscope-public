import { z } from 'zod'
import type { RouteLocationRaw } from 'vue-router'

const OU_ID = z.string().uuid()

// why(rbac): the Region drill's own scope check decides what an old practice link shows; this only maps the id onto it.
export function practiceRedirectTarget(ouId: unknown): RouteLocationRaw {
  const id = Array.isArray(ouId) ? ouId[0] : ouId
  const query: Record<string, string> = { scope: 'region' }
  const parsed = OU_ID.safeParse(id)
  if (parsed.success) query.ou = parsed.data.toLowerCase()
  return { path: '/reporting', query }
}
