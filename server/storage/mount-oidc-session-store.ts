import { randomUUID } from 'node:crypto'
import type { Storage } from 'unstorage'
import { consola } from 'consola'
import pgKvDriver, { PG_KV_DRIVER_NAME } from './pg-kv-driver'

// why(provider): nuxt-oidc-auth hardcodes useStorage('oidc'), so this key is fixed by the dependency.
export const OIDC_STORAGE_MOUNT = 'oidc'

export function mountOidcSessionStore(storage: Storage): void {
  storage.mount(OIDC_STORAGE_MOUNT, pgKvDriver({ mount: OIDC_STORAGE_MOUNT }))

  const resolved = storage.getMount(`${OIDC_STORAGE_MOUNT}:probe`).driver.name
  if (resolved !== PG_KV_DRIVER_NAME) {
    throw new Error(
      `[oidc-session-store] refusing to start: '${OIDC_STORAGE_MOUNT}' resolved to driver ` +
        `'${resolved}', expected '${PG_KV_DRIVER_NAME}'. Sessions would be per-replica and ` +
        `in-memory, which signs every user out on deploy and loops them at /login whenever ` +
        `more than one replica serves traffic.`,
    )
  }
}

export const OIDC_STORE_PROBE_PREFIX = '__tokenscope__:boot-probe'

const PROBE_TTL_SECONDS = 600

export interface OidcStoreProbeResult {
  ok: boolean
  error?: unknown
}

export async function probeOidcSessionStore(storage: Storage): Promise<OidcStoreProbeResult> {
  const key = `${OIDC_STORAGE_MOUNT}:${OIDC_STORE_PROBE_PREFIX}:${randomUUID()}`
  const stamp = `booted:${new Date().toISOString()}:pid=${process.pid}`
  try {
    await storage.setItem(key, stamp, { ttl: PROBE_TTL_SECONDS })
    return { ok: (await storage.getItem(key)) === stamp }
  } catch (error) {
    return { ok: false, error }
  }
}

export interface OidcStoreLogger {
  info: (message: string) => void
  error: (message: string, detail?: unknown) => void
}

// why(provider): nitropack neither awaits a plugin's promise nor sees a rejection, so the mount must stay synchronous.
export function installOidcSessionStore(
  storage: Storage,
  log: OidcStoreLogger = consola,
): Promise<void> {
  mountOidcSessionStore(storage)

  return probeOidcSessionStore(storage).then(({ ok, error }) => {
    if (ok) {
      log.info(
        `[oidc-session-store] durable session store live: '${OIDC_STORAGE_MOUNT}' → Postgres (kv_store)`,
      )
      return
    }
    log.error(
      `[oidc-session-store] MOUNTED BUT UNREACHABLE: '${OIDC_STORAGE_MOUNT}' is bound to the ` +
        `Postgres driver, but a write/read round-trip against kv_store failed. Sessions will ` +
        `error rather than silently go in-memory; check DATABASE_URL and that migration 0097 ran.`,
      error,
    )
  })
}
