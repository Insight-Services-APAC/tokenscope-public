import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import registerHandler from '../../../server/api/v1/oauth/register.post'
import {
  MAX_OAUTH_CLIENTS,
  HARD_MAX_OAUTH_CLIENTS,
  SOURCE_REGISTRATION_LIMIT,
} from '../../../server/auth/oauth'

const FDID = '9a1e0000-0000-4000-8000-000000000001'
const REDIRECT_URI = 'http://127.0.0.1:43117/callback'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'register-ceiling-padded-to-thirty-two!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'register-ceiling-hmac-key-padded-well-beyond-32-chars'
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

afterEach(() => {
  delete process.env.AZURE_FRONT_DOOR_ID
})

function ev(headers: Record<string, string>, clientName: string, peer = '10.0.0.4') {
  const all: Record<string, string> = { host: 'localhost:3450', 'content-type': 'application/json', ...headers }
  const res = {
    _headers: {} as Record<string, string | string[]>,
    _ended: false,
    statusCode: 200,
    getHeader(n: string) { return this._headers[n.toLowerCase()] },
    setHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
    removeHeader(n: string) { this._headers[n.toLowerCase()] = '' },
    appendHeader(n: string, v: string | string[]) { this._headers[n.toLowerCase()] = v },
    write() { return true },
    end() { this._ended = true; return this },
    get headersSent() { return this._ended },
  }
  return {
    method: 'POST',
    path: '/api/v1/oauth/register',
    context: { params: {} },
    node: {
      req: {
        method: 'POST',
        url: '/api/v1/oauth/register',
        body: { client_name: clientName, redirect_uris: [REDIRECT_URI] },
        socket: { remoteAddress: peer },
        headers: all,
      },
      res,
    },
  }
}

async function register(headers: Record<string, string>, clientName = 'Ceiling Test', peer?: string) {
  const e = ev(headers, clientName, peer)
  const body = await (registerHandler as unknown as (e: unknown) => Promise<{ client_id?: string; error?: string }>)(e)
  return { status: e.node.res.statusCode, body }
}

async function clientCount(): Promise<number> {
  const rows = [...(await t.db.execute<{ count: string }>(sql`SELECT COUNT(*)::text AS count FROM oauth_client`))]
  return Number(rows[0]!.count)
}

async function fillTo(target: number): Promise<void> {
  const needed = target - (await clientCount())
  if (needed <= 0) return
  await t.db.execute(sql`
    INSERT INTO oauth_client (client_id, client_secret_hash, client_name, redirect_uris, internal, created_at)
    SELECT gen_random_uuid(), 'synthetic-hash-' || gen_random_uuid(), 'Synthetic Flood Client',
           ARRAY['http://127.0.0.1/cb'], false, now()
    FROM generate_series(1, ${needed})
  `)
}

describe('DCR per-source keying', () => {
  it('Front Door configured: keys on X-Azure-SocketIP, so rotating X-Forwarded-For and X-Azure-ClientIP is still denied', async () => {
    process.env.AZURE_FRONT_DOOR_ID = FDID
    await fillTo(MAX_OAUTH_CLIENTS)

    const flooder = '203.0.113.10'
    for (let i = 0; i < SOURCE_REGISTRATION_LIMIT; i++) {
      const spoofed = `198.18.0.${i + 1}`
      const r = await register(
        { 'x-azure-socketip': flooder, 'x-azure-clientip': spoofed, 'x-forwarded-for': spoofed },
        `Flood ${i}`,
      )
      expect(r.status).toBe(201)
    }
    const denied = await register({ 'x-azure-socketip': flooder, 'x-azure-clientip': '198.18.1.1', 'x-forwarded-for': '198.18.1.1' })
    expect(denied.status).toBe(429)
    expect(denied.body.error).toBe('temporarily_unavailable')

    const fresh = await register({ 'x-azure-socketip': '203.0.113.11', 'x-forwarded-for': '198.18.1.2' })
    expect(fresh.status).toBe(201)
    expect(fresh.body.client_id).toBeTruthy()
  })

  it('IPv6: addresses in one /64 are one source', async () => {
    for (let i = 0; i < SOURCE_REGISTRATION_LIMIT; i++) {
      const r = await register({}, `V6 ${i}`, `2001:db8:5:6::${(i + 1).toString(16)}`)
      expect(r.status).toBe(201)
    }
    expect((await register({}, 'V6 more', '2001:db8:5:6:ffff::1')).status).toBe(429)
    expect((await register({}, 'V6 next door', '2001:db8:5:7::1')).status).toBe(201)
  })

  it('no Front Door: X-Azure-SocketIP and X-Azure-SocketIP and left-hand X-Forwarded-For entries are caller-supplied and ignored; the last forwarded-for entry is the key', async () => {
    const peer = '203.0.113.20'
    for (let i = 0; i < SOURCE_REGISTRATION_LIMIT; i++) {
      const r = await register({ 'x-forwarded-for': `198.18.2.${i + 1}, ${peer}`, 'x-azure-socketip': `198.18.4.${i + 1}` }, `Dev ${i}`, peer)
      expect(r.status).toBe(201)
    }
    const denied = await register({ 'x-forwarded-for': `198.18.3.1, ${peer}`, 'x-azure-socketip': '198.18.3.2' }, 'Over', peer)
    expect(denied.status).toBe(429)
  })

  it('the per-source throttle applies well below the global ceiling', async () => {
    await t.db.execute(sql`DELETE FROM oauth_client`)
    expect(await clientCount()).toBe(0)
    const peer = '203.0.113.21'
    for (let i = 0; i < SOURCE_REGISTRATION_LIMIT; i++) {
      expect((await register({}, `Low ${i}`, peer)).status).toBe(201)
    }
    expect((await register({}, 'Low over', peer)).status).toBe(429)
    expect((await register({}, 'Low other', '203.0.113.22')).status).toBe(201)
  })

  it('writes no audit row for an anonymous registration', async () => {
    const before = [...(await t.db.execute<{ count: string }>(sql`SELECT COUNT(*)::text AS count FROM audit_event WHERE event_type = 'oauth_client_register'`))][0]!.count
    expect((await register({}, 'No Audit', '203.0.113.23')).status).toBe(201)
    const after = [...(await t.db.execute<{ count: string }>(sql`SELECT COUNT(*)::text AS count FROM audit_event WHERE event_type = 'oauth_client_register'`))][0]!.count
    expect(after).toBe(before)
  })
})

describe('DCR per-source ceiling under concurrency', () => {
  it('concurrent registrations from one source admit exactly the per-source limit', async () => {
    await fillTo(MAX_OAUTH_CLIENTS)
    const results = await Promise.all(
      Array.from({ length: SOURCE_REGISTRATION_LIMIT + 5 }, (_, i) =>
        register({}, `Same Source ${i}`, '203.0.113.40'),
      ),
    )
    expect(results.filter((r) => r.status === 201)).toHaveLength(SOURCE_REGISTRATION_LIMIT)
    expect(results.filter((r) => r.status === 429)).toHaveLength(5)
  })
})

describe('DCR hard cap', () => {
  it('is well above the per-source + global ceiling', () => {
    expect(HARD_MAX_OAUTH_CLIENTS).toBe(10 * MAX_OAUTH_CLIENTS)
  })

  it('concurrent registrations one below the cap admit exactly one', async () => {
    await fillTo(HARD_MAX_OAUTH_CLIENTS - 1)
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => register({}, `Race ${i}`, `203.0.113.${150 + i}`)),
    )
    expect(results.filter((r) => r.status === 201)).toHaveLength(1)
    expect(results.filter((r) => r.status === 429)).toHaveLength(7)
    expect(await clientCount()).toBe(HARD_MAX_OAUTH_CLIENTS)
  })

  it('at HARD_MAX_OAUTH_CLIENTS a fresh, never-seen source is refused and no row is written', async () => {
    await fillTo(HARD_MAX_OAUTH_CLIENTS)
    const before = await clientCount()
    const r = await register({}, 'Fresh After Hard Cap', '203.0.113.99')
    expect(r.status).toBe(429)
    expect(r.body.error).toBe('temporarily_unavailable')
    expect(await clientCount()).toBe(before)
  })
})

describe('DCR reap at the ceiling', () => {
  it('reaps abandoned registrations at HARD_MAX so a new one succeeds; a client with an auth code survives', async () => {
    await fillTo(HARD_MAX_OAUTH_CLIENTS)
    await t.db.execute(sql`UPDATE oauth_client SET created_at = now() - INTERVAL '2 hours'`)

    const [kept] = [...(await t.db.execute<{ client_id: string }>(sql`SELECT client_id::text AS client_id FROM oauth_client LIMIT 1`))]
    const [region] = [...(await t.db.execute<{ id: string }>(sql`
      INSERT INTO region (code, display_name) VALUES ('rc', 'Reap Ceiling') RETURNING id::text AS id`))]
    const [ou] = [...(await t.db.execute<{ id: string }>(sql`
      INSERT INTO org_unit (region_id, path, code, display_name, unit_type, is_cost_owning_unit)
      VALUES (${region!.id}::uuid, 'rc.bu', 'rc-bu', 'RC BU', 'bu', true) RETURNING id::text AS id`))]
    const [tm] = [...(await t.db.execute<{ id: string }>(sql`
      INSERT INTO teammate (entra_oid, email, display_name, role, region_id, org_unit_id)
      VALUES ('rc-oid', 'rc@example.com', 'RC', 'developer', ${region!.id}::uuid, ${ou!.id}::uuid)
      RETURNING id::text AS id`))]
    await t.db.execute(sql`
      INSERT INTO oauth_auth_code (code_hash, client_id, teammate_id, redirect_uri, code_challenge, code_challenge_method, scope, expires_at)
      VALUES ('reap-ceiling-code', ${kept!.client_id}::uuid, ${tm!.id}::uuid, ${REDIRECT_URI}, 'x', 'S256', 'tokenscope.read', now() + INTERVAL '5 minutes')`)

    const r = await register({}, 'After Reap', '203.0.113.200')
    expect(r.status).toBe(201)
    expect(await clientCount()).toBe(2)
    const survivors = [...(await t.db.execute<{ client_id: string }>(sql`
      SELECT client_id::text AS client_id FROM oauth_client WHERE client_id = ${kept!.client_id}::uuid`))]
    expect(survivors).toHaveLength(1)
  })
})
