import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { consola } from 'consola'
import { getDb } from '../db'
import { OIDC_STORAGE_MOUNT, OIDC_STORE_PROBE_PREFIX } from '../storage/mount-oidc-session-store'
import { PG_KV_DRIVER_NAME } from '../storage/pg-kv-driver'
import { classifyProbeError } from './redact-probe-error'

export interface SessionStoreHealth {
  driver: string
  durable: boolean
  reachable: boolean
  error: string | null
  correlationId: string | null
  sessions: number
  probes: number
  newestSessionAt: string | null
}

export interface StorageLike {
  getMount: (key: string) => { driver: { name?: string } }
  setItem: (key: string, value: string, opts?: { ttl?: number }) => Promise<void>
  getItem: (key: string) => Promise<unknown>
  removeItem: (key: string) => Promise<void>
}

const HEALTH_PROBE_TTL_SECONDS = 60

const UNKNOWN: SessionStoreHealth = {
  driver: 'unknown',
  durable: false,
  reachable: false,
  error: null,
  correlationId: null,
  sessions: 0,
  probes: 0,
  newestSessionAt: null,
}

export async function getSessionStoreHealth(
  storage: StorageLike | null,
): Promise<SessionStoreHealth> {
  if (!storage) return { ...UNKNOWN, error: 'storage unavailable in this context' }

  let driver: string
  try {
    driver = storage.getMount(`${OIDC_STORAGE_MOUNT}:health`).driver.name ?? 'unknown'
  } catch (e) {
    const { reason, correlationId } = classifyProbeError(e, 'session-store-health:mount')
    return { ...UNKNOWN, error: reason, correlationId }
  }
  const durable = driver === PG_KV_DRIVER_NAME

  const key = `${OIDC_STORAGE_MOUNT}:${OIDC_STORE_PROBE_PREFIX}:health:${randomUUID()}`
  const stamp = `health:${Date.now()}`
  let reachable = false
  let error: string | null = null
  let correlationId: string | null = null
  try {
    await storage.setItem(key, stamp, { ttl: HEALTH_PROBE_TTL_SECONDS })
    reachable = (await storage.getItem(key)) === stamp
    if (!reachable) {
      error = 'roundtrip-mismatch'
      correlationId = randomUUID()
      consola.warn(`[probe-error:session-store-health:roundtrip] ${correlationId} write succeeded but the read-back did not match`)
    }
  } catch (e) {
    const classified = classifyProbeError(e, 'session-store-health:roundtrip')
    error = classified.reason
    correlationId = classified.correlationId
  } finally {
    await storage.removeItem(key).catch(() => {})
  }

  let counts: { sessions: string; probes: string; newest_session_at: string | null } | undefined
  try {
    ;[counts] = await getDb().execute<{
      sessions: string
      probes: string
      newest_session_at: string | null
    }>(sql`
    SELECT
      COUNT(*) FILTER (WHERE NOT starts_with(key, ${OIDC_STORE_PROBE_PREFIX}))::text AS sessions,
      COUNT(*) FILTER (WHERE starts_with(key, ${OIDC_STORE_PROBE_PREFIX}))::text AS probes,
      MAX(updated_at) FILTER (WHERE NOT starts_with(key, ${OIDC_STORE_PROBE_PREFIX}))::text
        AS newest_session_at
    FROM kv_store
    WHERE mount = ${OIDC_STORAGE_MOUNT}
      AND (expires_at IS NULL OR expires_at > now())
  `)
  } catch (e) {
    const classified = error === null ? classifyProbeError(e, 'session-store-health:counts') : null
    return {
      driver,
      durable,
      reachable,
      error: error ?? classified!.reason,
      correlationId: correlationId ?? classified!.correlationId,
      sessions: 0,
      probes: 0,
      newestSessionAt: null,
    }
  }

  return {
    driver,
    durable,
    reachable,
    error,
    correlationId,
    sessions: Number(counts?.sessions ?? 0),
    probes: Number(counts?.probes ?? 0),
    newestSessionAt: counts?.newest_session_at ?? null,
  }
}
