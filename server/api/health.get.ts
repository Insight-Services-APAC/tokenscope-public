import { defineEventHandler, getQuery, setResponseStatus } from 'h3'
import { useRuntimeConfig } from 'nitropack/runtime'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'

export default defineEventHandler(async (event) => {
  if (getQuery(event).probe === 'live') {
    return { status: 'ok', version: String(useRuntimeConfig().public.appVersion || 'unknown') }
  }
  try {
    const { getDb } = await import('../db')
    const db = getDb()
    await db.execute(sql`SELECT 1`)
    return {
      status: 'ok',
      checks: { db: 'up' },
      version: String(useRuntimeConfig().public.appVersion || 'unknown'),
    }
  } catch (err) {
    consola.error('[health] db ping failed', err instanceof Error ? err.message : err)
    setResponseStatus(event, 503)
    return {
      status: 'degraded',
      checks: { db: 'down' },
      error: 'db unreachable',
    }
  }
})
