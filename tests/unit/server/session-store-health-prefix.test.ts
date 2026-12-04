import { describe, it, expect, vi } from 'vitest'
import { capturingTx } from './sql-capture'

const probe = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../server/db', () => ({ getDb: () => probe.db, schema: {} }))

const { getSessionStoreHealth } = await import('../../../server/utils/session-store-health')
const { OIDC_STORE_PROBE_PREFIX } = await import('../../../server/storage/mount-oidc-session-store')

const storage = {
  getMount: () => ({ driver: { name: 'pg-kv' } }),
  setItem: async () => undefined,
  getItem: async () => undefined,
  removeItem: async () => undefined,
}

describe('session store health counts', () => {
  it('classifies probes by a literal prefix test, never a LIKE pattern', async () => {
    expect(OIDC_STORE_PROBE_PREFIX).toContain('_')
    const { tx, issued } = capturingTx(() => [{ sessions: '1', probes: '0', newest_session_at: null }])
    probe.db = tx
    await getSessionStoreHealth(storage as never)
    const counts = issued.find((q) => q.text.includes('FROM kv_store'))!
    expect(counts.text).not.toMatch(/\bI?LIKE\b/i)
    expect(counts.text).toContain('starts_with(key,')
    expect(counts.params).toContain(OIDC_STORE_PROBE_PREFIX)
  })
})
