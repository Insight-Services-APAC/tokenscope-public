// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { issueEmitCredential } from '../../../server/auth/emit-credential'
import bearerHandler from '../../../server/api/v1/instances/[instanceId]/bearer.get'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'bearer-deactivated-test-key-padded-beyond-32ch'
  process.env.NUXT_SESSION_SECRET = 'bearer-deactivated-test-padded-to-thirty-two-c'
  resetHmacKeyForTests()

  const [r] = await t.db.insert(schema.region).values({ code: 'da-r', displayName: 'DA R' }).returning()
  regionId = r!.id
  const [o] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'da.svc', code: 'da-svc', displayName: 'Svc', unitType: 'bu' })
    .returning()
  ouId = o!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'oid-da', email: 'da@x.test', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  teammateId = tm!.id
}, 60_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function enrolInstance(): Promise<string> {
  const instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','oid-da','da@x.test','${teammateId}','claude-code',NOW(),'${regionId}','${ouId}','unassigned')`)
  return instanceId
}

function bearerEvent(instanceId: string, token: string) {
  return {
    context: { params: { instanceId } },
    node: {
      req: { method: 'GET', url: '/x', headers: { authorization: `Bearer ${token}` } },
      res: {
        _headers: {} as Record<string, string | string[]>,
        statusCode: 200,
        getHeader(n: string) {
          return this._headers[n.toLowerCase()]
        },
        setHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        removeHeader(n: string) {
          this._headers[n.toLowerCase()] = ''
        },
        appendHeader(n: string, v: string | string[]) {
          this._headers[n.toLowerCase()] = v
        },
        get headersSent() {
          return false
        },
      },
    },
  }
}

async function openHealthSignals(instanceId: string): Promise<number> {
  const rows = await t.client.unsafe(`
    SELECT count(*)::int AS n FROM instance_attestation_health
     WHERE instance_id = '${instanceId}' AND resolved_at IS NULL`)
  return (rows as unknown as { n: number }[])[0]!.n
}

const setActive = (v: boolean) =>
  t.client.unsafe(`UPDATE teammate SET is_active = ${v} WHERE id = '${teammateId}'`)

describe('/bearer and a deactivated teammate', () => {
  it('mints normally while the teammate is active (the control case)', async () => {
    await setActive(true)
    const instanceId = await enrolInstance()
    const { tokens } = await issueEmitCredential(t.db as never, teammateId)
    const out = (await bearerHandler(
      bearerEvent(instanceId, tokens.access_token) as never,
    )) as { Authorization: string }
    expect(out.Authorization).toMatch(/^Bearer /)
    expect(await openHealthSignals(instanceId)).toBe(0)
  })

  it('401s once the teammate is deactivated', async () => {
    await setActive(true)
    const instanceId = await enrolInstance()
    const { tokens } = await issueEmitCredential(t.db as never, teammateId)
    await setActive(false)

    await expect(
      bearerHandler(bearerEvent(instanceId, tokens.access_token) as never),
    ).rejects.toMatchObject({ statusCode: 401 })
  })

  it('does NOT raise a bearer-auth-failed health signal for that 401', async () => {
    await setActive(true)
    const instanceId = await enrolInstance()
    const { tokens } = await issueEmitCredential(t.db as never, teammateId)
    await setActive(false)

    await expect(
      bearerHandler(bearerEvent(instanceId, tokens.access_token) as never),
    ).rejects.toMatchObject({ statusCode: 401 })

    expect(await openHealthSignals(instanceId)).toBe(0)
  })

  it('STILL raises the signal for a genuine credential failure (the alarm is not just muted)', async () => {
    await setActive(true)
    const instanceId = await enrolInstance()
    const { tokens } = await issueEmitCredential(t.db as never, teammateId)
    await t.client.unsafe(`UPDATE oauth_token SET revoked_at = NOW() WHERE teammate_id = '${teammateId}'`)

    await expect(
      bearerHandler(bearerEvent(instanceId, tokens.access_token) as never),
    ).rejects.toMatchObject({ statusCode: 401 })

    expect(await openHealthSignals(instanceId)).toBe(1)
  })
})

describe('issueTokens refuses to mint for a deactivated teammate', () => {
  it('raises invalid_grant and writes NO oauth_token row', async () => {
    await setActive(false)
    const before = await t.client.unsafe(
      `SELECT count(*)::int AS n FROM oauth_token WHERE teammate_id = '${teammateId}'`,
    )
    await expect(issueEmitCredential(t.db as never, teammateId)).rejects.toMatchObject({
      code: 'invalid_grant',
    })
    const after = await t.client.unsafe(
      `SELECT count(*)::int AS n FROM oauth_token WHERE teammate_id = '${teammateId}'`,
    )
    expect((after as unknown as { n: number }[])[0]!.n).toBe(
      (before as unknown as { n: number }[])[0]!.n,
    )
    await setActive(true)
  })
})
