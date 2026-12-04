// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'
import { BASE_ALLOWANCE_KEY, baseAllowanceUsd } from '../../../server/utils/base-allowance'
import allowancePut from '../../../server/api/v1/admin/base-allowance.put'
import allowanceDelete from '../../../server/api/v1/admin/base-allowance.delete'
import settingsGet from '../../../server/api/v1/admin/governance-settings/index.get'
import governancePut from '../../../server/api/v1/admin/governance-settings/index.put'

let t: TestDb
let regionId: string
let platformId: string
let adminId: string
const savedEnv = process.env.NUXT_BASE_ALLOWANCE_USD

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  const [r] = await t.db.insert(schema.region).values({ code: 'ba-r', displayName: 'BA R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'ba.svc', code: 'ba-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  const [p] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ba-plat', email: 'ba-plat@x.test', role: 'platform-admin', regionId, orgUnitId: o!.id })
    .returning()
  platformId = p!.id
  const [a] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-ba-admin', email: 'ba-admin@x.test', role: 'admin', regionId, orgUnitId: o!.id })
    .returning()
  adminId = a!.id
}, 120_000)

afterEach(async () => {
  await t.client`DELETE FROM governance_setting WHERE key = ${BASE_ALLOWANCE_KEY}`
  if (savedEnv === undefined) delete process.env.NUXT_BASE_ALLOWANCE_USD
  else process.env.NUXT_BASE_ALLOWANCE_USD = savedEnv
})

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function ev(opts: { method: string; body?: unknown; session: Session; url?: string }) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450' }
  const e = {
    method: opts.method,
    path: opts.url ?? '/x',
    context: { params: {} },
    node: {
      req: {
        method: opts.method,
        url: opts.url ?? '/x',
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) { return this._headers[n.toLowerCase()] },
        setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
        appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], opts.session)
  return e as unknown as Parameters<typeof allowancePut>[0]
}

const platform = (): Session => ({ teammateId: platformId, email: 'ba-plat@x.test', displayName: 'Plat', role: 'platform-admin', regionId, orgPath: 'ba.svc' })
const admin = (): Session => ({ teammateId: adminId, email: 'ba-admin@x.test', displayName: 'Admin', role: 'admin', regionId, orgPath: 'ba.svc' })

async function auditRows(type: string) {
  return t.client<{ payload: { key: string; before: number | null; after: number | null } }[]>`
    SELECT payload FROM audit_event WHERE event_type = ${type} AND payload->>'key' = ${BASE_ALLOWANCE_KEY} ORDER BY ts_recorded`
}

describe('the base allowance: saved in the app, the installation setting as default', () => {
  it('with nothing saved, the installation setting applies, so existing installs see no change', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '40'
    expect(await baseAllowanceUsd(t.db)).toBe(40)
    delete process.env.NUXT_BASE_ALLOWANCE_USD
    expect(await baseAllowanceUsd(t.db)).toBe(100)
    const res = await settingsGet(ev({ method: 'GET', session: platform() }))
    expect(res.base_allowance).toMatchObject({ value_usd: 100, default_usd: 100, from_setting: false, saved_at: null })
  })

  it('a save takes effect on the next read, with no restart, and is audited', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '40'
    const res = await allowancePut(ev({ method: 'PUT', body: { value_usd: 150.5 }, session: platform() }))
    expect(res.base_allowance).toMatchObject({ value_usd: 150.5, default_usd: 40, from_setting: true })
    expect(res.base_allowance.saved_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(await baseAllowanceUsd(t.db)).toBe(150.5)
    await allowancePut(ev({ method: 'PUT', body: { value_usd: 0 }, session: platform() }))
    expect(await baseAllowanceUsd(t.db)).toBe(0)
    const audit = await auditRows('governance-setting-changed')
    expect(audit.map((r) => [r.payload.before, r.payload.after])).toEqual([[null, 150.5], [150.5, 0]])
  })

  it('going back to the default removes the saved value and is audited; doing it twice is harmless', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '40'
    await allowancePut(ev({ method: 'PUT', body: { value_usd: 75 }, session: platform() }))
    const res = await allowanceDelete(ev({ method: 'DELETE', session: platform() }))
    expect(res.base_allowance).toMatchObject({ value_usd: 40, saved_at: null })
    expect(await baseAllowanceUsd(t.db)).toBe(40)
    await allowanceDelete(ev({ method: 'DELETE', session: platform() }))
    const cleared = await auditRows('governance-setting-cleared')
    expect(cleared.map((r) => r.payload.before)).toEqual([75])
  })

  it('refuses a region admin, on save and on reset', async () => {
    process.env.NUXT_BASE_ALLOWANCE_USD = '40'
    await expect(allowancePut(ev({ method: 'PUT', body: { value_usd: 10 }, session: admin() }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(allowanceDelete(ev({ method: 'DELETE', session: admin() }))).rejects.toMatchObject({ statusCode: 403 })
    expect(await baseAllowanceUsd(t.db)).toBe(40)
  })

  it('refuses a figure out of range or below a cent, and the generic settings route cannot write it', async () => {
    for (const value_usd of [-1, 100_001, 1.005]) {
      await expect(allowancePut(ev({ method: 'PUT', body: { value_usd }, session: platform() }))).rejects.toMatchObject({ statusCode: 400 })
    }
    await expect(
      governancePut(ev({ method: 'PUT', body: { key: BASE_ALLOWANCE_KEY, scope_type: 'platform', value: 5 }, session: platform() })),
    ).rejects.toMatchObject({ statusCode: 400 })
    const rows = await t.client`SELECT 1 FROM governance_setting WHERE key = ${BASE_ALLOWANCE_KEY}`
    expect(rows.length).toBe(0)
  })
})
