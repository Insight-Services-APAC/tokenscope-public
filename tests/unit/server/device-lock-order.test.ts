import { describe, it, expect } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { consumeEmitHandoff } from '../../../server/auth/emit-provision'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { revokeGrant } from '../../../server/utils/grant-revoke'
import {
  endLiveDevicesOf,
  lockLiveDevicesOf,
  rehomeLiveDevicesOf,
} from '../../../server/utils/device-lifecycle'

process.env.NUXT_HMAC_SESSION_KEY = 'device-lock-order-key-padded-well-beyond-32-chars'
resetHmacKeyForTests()

const TEAMMATE ='9a1e0000-0000-4000-8000-000000000001'
const INSTANCE = '9a1e0000-0000-4000-8000-000000000002'
const GRANT = '9a1e0000-0000-4000-8000-000000000003'
const dialect = new PgDialect()
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

function recorder(respond: (text: string) => Record<string, unknown>[] = () => []) {
  const log: string[] = []
  const db = {
    execute: async (q: SQL) => {
      const text = squash(dialect.sqlToQuery(q).sql)
      log.push(text)
      return respond(text)
    },
    update: (table: unknown) => {
      const label = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')])
      log.push(`UPDATE ${label}`)
      const chain = { set: () => chain, where: () => chain, returning: async () => [{ instanceId: INSTANCE }], then: undefined }
      return Object.assign(chain, {
        then: (ok: (v: unknown) => unknown) => Promise.resolve(undefined).then(ok),
      })
    },
  }
  return { db: db as never, log }
}

describe('device rows are locked before any row that points at the device', () => {
  it('several live devices are locked in instance_id order, before they are ended', async () => {
    const { db, log } = recorder()
    await endLiveDevicesOf(db, TEAMMATE)
    expect(log[0]).toMatch(/FROM instance_attestation .*ORDER BY instance_id FOR UPDATE$/)
    expect(log[1]).toMatch(/^UPDATE instance_attestation SET ts_actual_end/)
  })

  it('a multi-device lock is ordered by instance_id', async () => {
    const { db, log } = recorder()
    await lockLiveDevicesOf(db, TEAMMATE)
    expect(log).toHaveLength(1)
    expect(log[0]).toMatch(/ORDER BY instance_id FOR UPDATE/)
  })

  it('re-homing locks the devices in instance_id order before it moves them', async () => {
    const { db, log } = recorder(() => [])
    await rehomeLiveDevicesOf(db, TEAMMATE, { regionId: INSTANCE, orgUnitId: GRANT })
    expect(log[0]).toMatch(/ORDER BY instance_id FOR UPDATE/)
    expect(log[1]).toMatch(/^UPDATE instance_attestation SET region_id/)
  })

  it('redeeming a handoff locks the device row before it touches the handoff row', async () => {
    const { db, log } = recorder()
    await consumeEmitHandoff(db, 'raw-code')
    expect(log[0]).toMatch(/^SELECT 1 FROM instance_attestation .*FOR UPDATE$/)
    expect(log[1]).toMatch(/^UPDATE emit_handoff/)
  })

  it('revoking an emit grant bound to a device locks the device before the token row', async () => {
    const { db, log } = recorder((t) =>
      t.includes('FROM oauth_token')
        ? [{ revoked: false, teammate_id: TEAMMATE, instance_id: INSTANCE }]
        : [],
    )
    await revokeGrant(db, {
      id: GRANT, teammateId: TEAMMATE, scope: 'tokenscope.emit', revokedAt: null, instanceId: INSTANCE,
    })
    const device = log.findIndex((t) => /FROM instance_attestation .*FOR UPDATE$/.test(t))
    const token = log.findIndex((t) => /FROM oauth_token .*FOR UPDATE$/.test(t))
    expect(device).toBe(0)
    expect(token).toBeGreaterThan(device)
  })

  it('revoking an emit grant with no device locks every live device before the token row', async () => {
    const { db, log } = recorder((t) =>
      t.includes('FROM oauth_token')
        ? [{ revoked: false, teammate_id: TEAMMATE, instance_id: null }]
        : [],
    )
    await revokeGrant(db, {
      id: GRANT, teammateId: TEAMMATE, scope: 'tokenscope.emit', revokedAt: null, instanceId: null,
    })
    expect(log[0]).toMatch(/ORDER BY instance_id FOR UPDATE/)
    expect(log[1]).toMatch(/FROM oauth_token .*FOR UPDATE$/)
  })
})
