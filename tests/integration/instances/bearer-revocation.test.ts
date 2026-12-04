// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { resetHmacKeyForTests } from '../../../server/auth/hmac'
import { issueEmitCredential } from '../../../server/auth/emit-credential'
import bearerHandler from '../../../server/api/v1/instances/[instanceId]/bearer.get'
import revokeHandler from '../../../server/api/v1/admin/users/[id]/revoke-sessions.post'
import { injectTestSession } from '../../helpers/auth'
import type { Session } from '../../../server/utils/auth'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'bearer-revocation-test-key-padded-well-beyond-32'
  process.env.NUXT_SESSION_SECRET = 'bearer-revocation-test-padded-to-thirty-two-chars'
  resetHmacKeyForTests()

  const [r] = await t.db.insert(schema.region).values({ code: 'e2-r', displayName: 'E2 R' }).returning()
  regionId = r!.id
  const [o] = await t.db.insert(schema.orgUnit).values({ regionId, path: 'e2.svc', code: 'e2-svc', displayName: 'Svc', unitType: 'bu' }).returning()
  ouId = o!.id
  const [tm] = await t.db.insert(schema.teammate).values({ entraOid: 'oid-e2', email: 'e2@x.test', role: 'developer', regionId, orgUnitId: ouId }).returning()
  teammateId = tm!.id
}, 60_000)

afterAll(async () => { await stopTestDb(t) }, 30_000)

async function enrolInstance(tsStart: Date): Promise<{ instanceId: string }> {
  const instanceId = randomUUID()
  await t.client.unsafe(`
    INSERT INTO instance_attestation (instance_id, principal_oid, principal_email, teammate_id, tool, ts_start, region_id, org_unit_id, attestation_state)
    VALUES ('${instanceId}','oid-e2','e2@x.test','${teammateId}','claude-code','${tsStart.toISOString()}','${regionId}','${ouId}','unassigned')`)
  return { instanceId }
}

async function emitAccessToken(): Promise<string> {
  const cred = await issueEmitCredential(t.db as never, teammateId)
  return cred.tokens.access_token
}

function bearerEvent(instanceId: string, token: string) {
  return {
    context: { params: { instanceId } },
    node: {
      req: { method: 'GET', url: '/x', headers: { authorization: `Bearer ${token}` } },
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
}

function revokeEvent(targetId: string, session: Session) {
  const headers: Record<string, string> = { host: 'localhost:3450', origin: 'http://localhost:3450', 'content-type': 'application/json' }
  const e = {
    method: 'POST', path: '/x',
    context: { params: { id: targetId } },
    node: {
      req: { method: 'POST', url: '/x', body: {}, get headers() { return headers } },
      res: { _h: {} as Record<string, unknown>, statusCode: 200, getHeader() {}, setHeader() {}, removeHeader() {}, appendHeader() {}, get headersSent() { return false } },
    },
  }
  injectTestSession(e as unknown as Parameters<typeof injectTestSession>[0], session)
  return e
}
const adminSession = (): Session => ({ teammateId, email: 'admin@x.test', displayName: 'A', role: 'platform-admin', regionId, orgPath: 'e2.svc' })

describe('E2 — /bearer revocation enforcement', () => {
  it('mints for an active (non-revoked) teammate', async () => {
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NULL, emit_revoked_at = NULL WHERE id = '${teammateId}'`)
    const { instanceId } = await enrolInstance(new Date())
    const access = await emitAccessToken()
    const out = (await bearerHandler(bearerEvent(instanceId, access) as never)) as { Authorization: string }
    expect(out.Authorization).toMatch(/^Bearer /)
  })

  it('401s when the teammate is revoked AFTER enrolment', async () => {
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NULL, emit_revoked_at = NULL WHERE id = '${teammateId}'`)
    const enrolledAt = new Date(Date.now() - 60_000)
    const { instanceId } = await enrolInstance(enrolledAt)
    const access = await emitAccessToken()
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NOW(), emit_revoked_at = NOW() WHERE id = '${teammateId}'`)
    await expect(bearerHandler(bearerEvent(instanceId, access) as never)).rejects.toMatchObject({ statusCode: 401 })
  })

  it('still mints for an instance enrolled AFTER the revocation (re-enrol)', async () => {
    const { instanceId } = await enrolInstance(new Date())
    const access = await emitAccessToken()
    const out = (await bearerHandler(bearerEvent(instanceId, access) as never)) as { Authorization: string }
    expect(out.Authorization).toMatch(/^Bearer /)
  })

  it("401s via /bearer's own instance gate ('Session revoked') for a token issued AFTER the revoke", async () => {
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NULL, emit_revoked_at = NULL WHERE id = '${teammateId}'`)
    const { instanceId } = await enrolInstance(new Date(Date.now() - 60_000))
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NOW(), emit_revoked_at = NOW() WHERE id = '${teammateId}'`)
    const access = await emitAccessToken()
    await expect(bearerHandler(bearerEvent(instanceId, access) as never)).rejects.toMatchObject({
      statusMessage: 'Session revoked',
    })
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NULL, emit_revoked_at = NULL WHERE id = '${teammateId}'`)
  })
})

describe('E2 — revoke cascades to instances', () => {
  it('revoke-sessions sets ts_actual_end on the teammate active instances', async () => {
    await t.client.unsafe(`UPDATE teammate SET revoked_at = NULL, emit_revoked_at = NULL WHERE id = '${teammateId}'`)
    const { instanceId } = await enrolInstance(new Date())
    await revokeHandler(revokeEvent(teammateId, adminSession()) as never)
    const rows = await t.client<{ ended: string | null }[]>`SELECT ts_actual_end::text AS ended FROM instance_attestation WHERE instance_id = ${instanceId}`
    expect(rows[0]!.ended).not.toBeNull()
  })
})
