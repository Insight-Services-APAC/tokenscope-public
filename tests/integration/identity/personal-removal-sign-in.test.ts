// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import { personalRemovalStatus, runPersonalFieldRemoval } from '../../../server/identity/personal-removal'
import { resolveOrCreateTeammate } from '../../../server/auth/jit-teammate'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'

let t: TestDb
let regionId = ''
let unitId = ''
let previousKey: string | undefined

const OLD_JOIN = '2024-01-15T00:00:00Z'

let seq = 0
async function gonePerson(opts: { placeholder?: boolean } = {}): Promise<{ id: string; oid: string; email: string }> {
  seq += 1
  const n = String(seq).padStart(12, '0')
  const id = `9a1e0000-0000-4000-8000-${n}`
  const oid = opts.placeholder ? `bill:${id}` : `oid-signin-${n}`
  const email = `signin-${n}@gone.test`
  await t.client`
    INSERT INTO teammate (id, entra_oid, email, display_name, region_id, org_unit_id, source, joined_at, signed_in_at)
    VALUES (${id}::uuid, ${oid}, ${email}, 'Gone Person', ${regionId}::uuid, ${unitId}::uuid, 'directory', ${OLD_JOIN}::timestamptz, NULL)`
  await t.client`DELETE FROM directory_roster_read`
  await t.client`INSERT INTO directory_roster_read (singleton, read_at, users) VALUES (true, now() - interval '1 hour', 1)`
  const status = await personalRemovalStatus(t.db, { enabled: true, retentionMonths: 13 })
  const res = await runPersonalFieldRemoval(t.db, { enabled: true, retentionMonths: 13 })
  expect(res.removed, JSON.stringify(status.kept)).toBeGreaterThanOrEqual(1)
  return { id, oid, email }
}

async function signInThroughAuth(claims: { oid: string; email: string; name: string }) {
  vi.doMock('nuxt-oidc-auth/runtime/server/utils/session.js', () => ({
    getUserSession: async () => ({ provider: 'entra', loggedInAt: Math.trunc(Date.now() / 1000), claims }),
  }))
  vi.resetModules()
  const headers: Record<string, string | string[]> = {}
  const ev = {
    context: {} as Record<string, unknown>,
    node: {
      req: { method: 'GET', url: '/api/v1/auth/me', headers: { host: 'localhost:3450' } },
      res: {
        statusCode: 200,
        getHeader: (n: string) => headers[n.toLowerCase()],
        setHeader: (n: string, v: string | string[]) => { headers[n.toLowerCase()] = v },
        removeHeader: (n: string) => { headers[n.toLowerCase()] = '' },
        appendHeader: (n: string, v: string | string[]) => { headers[n.toLowerCase()] = v },
        get headersSent() { return false },
      },
    },
  }
  try {
    const { tryAuth } = await import('../../../server/utils/auth')
    return { session: await tryAuth(ev as never), cookies: ([] as string[]).concat(headers['set-cookie'] ?? []) }
  } finally {
    vi.doUnmock('nuxt-oidc-auth/runtime/server/utils/session.js')
    vi.resetModules()
  }
}

async function count(): Promise<number> {
  return Number((await t.client<{ n: string }[]>`SELECT count(*)::text AS n FROM teammate`)[0]!.n)
}

beforeAll(async () => {
  previousKey = process.env.NUXT_HMAC_SESSION_KEY
  process.env.NUXT_HMAC_SESSION_KEY = randomBytes(48).toString('base64')
  resetHmacKeyForTests()
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET ??= 'personal-removal-sign-in-secret-32-chars!!'
  await t.client`INSERT INTO region (code, display_name) VALUES ('si', 'Sign-in Region')`
  ;[{ id: regionId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM region WHERE code='si'`
  await t.client`INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
    VALUES (${regionId}::uuid, 'si.a'::ltree, 'si-a', 'Unit SI', 'practice', true)`
  ;[{ id: unitId }] = await t.client<{ id: string }[]>`SELECT id::text AS id FROM org_unit WHERE code='si-a'`
}, 180_000)

afterAll(async () => {
  if (previousKey === undefined) delete process.env.NUXT_HMAC_SESSION_KEY
  else process.env.NUXT_HMAC_SESSION_KEY = previousKey
  resetHmacKeyForTests()
  await stopTestDb(t)
}, 30_000)

describe('a removed person signs in again', () => {
  it('takes back a removed placeholder by email when the directory confirms the email is theirs', async () => {
    const p = await gonePerson({ placeholder: true })
    const oid = `oid-placeholder-${seq}`
    const resolved = await resolveOrCreateTeammate(t.db, { oid, email: p.email, name: 'Placeholder Back' }, {}, async () => ({ oid }) as never)
    expect(resolved.teammateId).toBe(p.id)
    expect(resolved.created).toBe(false)
    const [r] = await t.client<{ removed: boolean; entra_oid: string }[]>`
      SELECT personal_removed_at IS NOT NULL AS removed, entra_oid FROM teammate WHERE id = ${p.id}::uuid`
    expect(r).toEqual({ removed: false, entra_oid: oid })
  })

  it('leaves a removed placeholder removed when the directory says the email belongs to someone else', async () => {
    const p = await gonePerson({ placeholder: true })
    const oid = `oid-placeholder-${seq}`
    const resolved = await resolveOrCreateTeammate(t.db, { oid, email: p.email, name: 'Not Them' }, {}, async () => ({ oid: 'oid-the-real-owner' }) as never)
    expect(resolved.teammateId).not.toBe(p.id)
    const [r] = await t.client<{ removed: boolean; entra_oid: string }[]>`
      SELECT personal_removed_at IS NOT NULL AS removed, entra_oid FROM teammate WHERE id = ${p.id}::uuid`
    expect(r).toEqual({ removed: true, entra_oid: p.oid })
  })

  it('lands on the same row with their email and name restored, and no second row', async () => {
    const p = await gonePerson()
    const before = await count()
    const resolved = await resolveOrCreateTeammate(t.db, { oid: p.oid, email: p.email.toUpperCase(), name: 'Back Again' })
    expect(resolved.teammateId).toBe(p.id)
    expect(resolved.created).toBe(false)
    expect(resolved.email).toBe(p.email)
    expect(resolved.displayName).toBe('Back Again')
    expect(await count()).toBe(before)
    const [r] = await t.client<{ email_key: string | null; removed: boolean }[]>`
      SELECT email_key, personal_removed_at IS NOT NULL AS removed FROM teammate WHERE id = ${p.id}::uuid`
    expect(r).toEqual({ email_key: null, removed: false })
  })

  it('fails with a collision, signs nobody in and leaves the row removed when a live person holds the email', async () => {
    const p = await gonePerson()
    await t.client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, source)
      VALUES ('oid-signin-live-holder', ${p.email}, 'Live Holder', ${regionId}::uuid, ${unitId}::uuid, 'directory')`
    await expect(resolveOrCreateTeammate(t.db, { oid: p.oid, email: p.email, name: 'Back Again' })).rejects.toMatchObject({
      statusCode: 409,
    })
    const [r] = await t.client<{ removed: boolean; signed_in: boolean }[]>`
      SELECT personal_removed_at IS NOT NULL AS removed, signed_in_at IS NOT NULL AS signed_in FROM teammate WHERE id = ${p.id}::uuid`
    expect(r).toEqual({ removed: true, signed_in: false })
  })

  it('tells the person on the sign-in page why, instead of a bare refusal, when a live person holds the email', async () => {
    const p = await gonePerson()
    await t.client`
      INSERT INTO teammate (entra_oid, email, display_name, region_id, org_unit_id, source)
      VALUES ('oid-signin-live-holder-2', ${p.email}, 'Live Holder', ${regionId}::uuid, ${unitId}::uuid, 'directory')`
    const { session, cookies } = await signInThroughAuth({ oid: p.oid, email: p.email, name: 'Back Again' })
    expect(session).toBeNull()
    const jit = cookies.find((c) => c.startsWith('auth-jit-error='))
    expect(jit, cookies.join(' | ')).toBeDefined()
    expect(decodeURIComponent(jit!.split(';')[0]!.slice('auth-jit-error='.length))).toContain('Another account already holds this email address')
  })
})
