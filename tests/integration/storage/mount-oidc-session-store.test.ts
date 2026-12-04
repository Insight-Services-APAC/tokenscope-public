// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createStorage } from 'unstorage'
import memoryDriver from 'unstorage/drivers/memory'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { PG_KV_DRIVER_NAME } from '../../../server/storage/pg-kv-driver'
import {
  mountOidcSessionStore,
  probeOidcSessionStore,
  installOidcSessionStore,
  OIDC_STORAGE_MOUNT,
  OIDC_STORE_PROBE_PREFIX,
  type OidcStoreLogger,
} from '../../../server/storage/mount-oidc-session-store'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

beforeEach(async () => {
  await t.client`DELETE FROM kv_store`
})

const nitroLikeStorage = () => createStorage({ driver: memoryDriver() })

const countRows = async (): Promise<number> => {
  const [row] = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM kv_store`
  return Number(row!.n)
}

describe('mountOidcSessionStore', () => {
  it('routes the exact key nuxt-oidc-auth writes into Postgres, not memory', async () => {
    const storage = nitroLikeStorage()
    mountOidcSessionStore(storage)

    const sessionId = '3f1c6d8e-0f5a-4a1e-9b2c-7d4e5f6a8b90'
    const session = { userName: 'a@b.com', exp: 1900000000, refreshToken: 'ciphertext' }
    await storage.setItem(`${OIDC_STORAGE_MOUNT}:${sessionId}`, session)

    const rows = await t.client<{ mount: string; key: string }[]>`
      SELECT mount, key FROM kv_store`
    expect(rows).toEqual([{ mount: OIDC_STORAGE_MOUNT, key: sessionId }])
    expect(await storage.getItem(`${OIDC_STORAGE_MOUNT}:${sessionId}`)).toEqual(session)
  })

  it('leaves storage OUTSIDE the oidc mount on the in-memory default', async () => {
    const storage = nitroLikeStorage()
    mountOidcSessionStore(storage)

    await storage.setItem('cache:some-key', { v: 1 })

    expect(await countRows()).toBe(0)
    expect(await storage.getItem('cache:some-key')).toEqual({ v: 1 })
  })

  it("covers nuxt-oidc-auth's 'oidc:dev' keypair store, which sits below the mount", async () => {
    const storage = nitroLikeStorage()
    mountOidcSessionStore(storage)

    await storage.setItem(`${OIDC_STORAGE_MOUNT}:dev:keypair`, { privateKey: 'x' })

    const [row] = await t.client<{ mount: string; key: string }[]>`
      SELECT mount, key FROM kv_store`
    expect(row).toEqual({ mount: OIDC_STORAGE_MOUNT, key: 'dev:keypair' })
  })

  it('binds the mount to the pg driver, so a silent memory fallback is detectable', () => {
    const storage = nitroLikeStorage()
    expect(storage.getMount(`${OIDC_STORAGE_MOUNT}:anything`).driver.name).not.toBe(
      PG_KV_DRIVER_NAME,
    )

    mountOidcSessionStore(storage)

    expect(storage.getMount(`${OIDC_STORAGE_MOUNT}:anything`).driver.name).toBe(PG_KV_DRIVER_NAME)
  })

  it('a session written by one replica is readable by another, through the mount', async () => {
    const replicaA = nitroLikeStorage()
    const replicaB = nitroLikeStorage()
    mountOidcSessionStore(replicaA)
    mountOidcSessionStore(replicaB)

    await replicaA.setItem(`${OIDC_STORAGE_MOUNT}:shared-session`, { userName: 'a@b.com' })

    expect(await replicaB.getItem(`${OIDC_STORAGE_MOUNT}:shared-session`)).toEqual({
      userName: 'a@b.com',
    })
  })
})

describe('probeOidcSessionStore', () => {
  it('round-trips through Postgres and leaves the evidence row behind', async () => {
    const storage = nitroLikeStorage()
    mountOidcSessionStore(storage)

    expect(await probeOidcSessionStore(storage)).toEqual({ ok: true })

    const [row] = await t.client<{ key: string; live: boolean; bounded: boolean }[]>`
      SELECT key,
             expires_at > now()                        AS live,
             expires_at <= now() + interval '1 hour'   AS bounded
        FROM kv_store WHERE mount = ${OIDC_STORAGE_MOUNT}`
    expect(row!.key).toContain(OIDC_STORE_PROBE_PREFIX)
    expect(row!.live).toBe(true)
    expect(row!.bounded).toBe(true)
  })

  it('two replicas probing CONCURRENTLY both succeed and do not clobber each other', async () => {
    const replicaA = nitroLikeStorage()
    const replicaB = nitroLikeStorage()
    mountOidcSessionStore(replicaA)
    mountOidcSessionStore(replicaB)

    const [a, b] = await Promise.all([
      probeOidcSessionStore(replicaA),
      probeOidcSessionStore(replicaB),
    ])

    expect(a).toEqual({ ok: true })
    expect(b).toEqual({ ok: true })
    expect(await countRows()).toBe(2)
  })

  it('reports failure with a reason instead of throwing when Postgres is unreachable', async () => {
    const storage = nitroLikeStorage()
    mountOidcSessionStore(storage)
    const good = process.env.DATABASE_URL

    await t.client`DROP TABLE kv_store`
    try {
      const result = await probeOidcSessionStore(storage)
      expect(result.ok).toBe(false)
      expect(result.error).toBeDefined()
    } finally {
      process.env.DATABASE_URL = good
      await t.client`
        CREATE TABLE kv_store (
          mount TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
          expires_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          CONSTRAINT kv_store_pkey PRIMARY KEY (mount, key))`
    }
  })
})

describe('installOidcSessionStore — what the Nitro plugin actually runs', () => {
  const recorder = () => {
    const infos: string[] = []
    const errors: string[] = []
    const details: unknown[] = []
    const log: OidcStoreLogger = {
      info: (m) => infos.push(m),
      error: (m, detail) => {
        errors.push(m)
        details.push(detail)
      },
    }
    return { log, infos, errors, details }
  }

  it('mounts, probes, and announces the store as live', async () => {
    const storage = nitroLikeStorage()
    const { log, infos, errors } = recorder()

    await installOidcSessionStore(storage, log)

    expect(storage.getMount(`${OIDC_STORAGE_MOUNT}:x`).driver.name).toBe(PG_KV_DRIVER_NAME)
    expect(await countRows()).toBe(1)
    expect(errors).toEqual([])
    expect(infos.join()).toContain('durable session store live')
  })

  it('mounts SYNCHRONOUSLY, so the throw can abort Nitro startup', async () => {
    const storage = nitroLikeStorage()

    const settled = installOidcSessionStore(storage, recorder().log)

    expect(storage.getMount(`${OIDC_STORAGE_MOUNT}:x`).driver.name).toBe(PG_KV_DRIVER_NAME)

    await settled
  })

  it('reports a loud error instead of rejecting when the store is unreachable', async () => {
    const storage = nitroLikeStorage()
    const { log, infos, errors, details } = recorder()
    await t.client`DROP TABLE kv_store`
    try {
      await expect(installOidcSessionStore(storage, log)).resolves.toBeUndefined()

      expect(infos).toEqual([])
      expect(errors.join()).toContain('MOUNTED BUT UNREACHABLE')
      const detail = details[0] as Error & { cause?: { code?: string } }
      expect(detail).toBeInstanceOf(Error)
      expect(detail.cause?.code).toBe('42P01')
      expect(String(detail)).toContain('kv_store')
    } finally {
      await t.client`
        CREATE TABLE kv_store (
          mount TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
          expires_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          CONSTRAINT kv_store_pkey PRIMARY KEY (mount, key))`
    }
  })
})
