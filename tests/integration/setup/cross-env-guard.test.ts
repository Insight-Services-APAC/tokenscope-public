// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { locateOrCreateInstance, type ProvisioningTeammate } from '../../../server/auth/emit-provision'

let t: TestDb
let regionId: string
let ouId: string
let tm: ProvisioningTeammate

const DEV = 'dev'
const SANDBOX = 'sandbox'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url

  const [r] = await t.db.insert(schema.region).values({ code: 'cx', displayName: 'CX Region' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({ regionId, path: 'cx.svc', code: 'cx-svc', displayName: 'CX Svc', unitType: 'bu', isCostOwningUnit: true })
    .returning()
  ouId = ou!.id
  const [teammate] = await t.db
    .insert(schema.teammate)
    .values({ entraOid: 'cx-oid-1', email: 'cx-user@example.com', displayName: 'CX User', role: 'developer', regionId, orgUnitId: ouId })
    .returning()
  tm = {
    teammateId: teammate!.id,
    principalOid: 'cx-oid-1',
    email: 'cx-user@example.com',
    regionId,
    orgUnitId: ouId,
  }
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function storedEnv(instanceId: string): Promise<string | null> {
  const rows = await t.client<{ deployment_env: string | null }[]>`
    SELECT deployment_env FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
  return rows[0]?.deployment_env ?? null
}

describe('cross-environment device-reuse guard', () => {
  it('(a) MINT stamps deployment_env with the current deploy-env label', async () => {
    const { instanceId, reused } = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    expect(reused).toBe(false)
    expect(await storedEnv(instanceId)).toBe('dev')
  })

  it('(b) same-env reuse returns the EXISTING instance (no duplicate minted)', async () => {
    const first = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    const again = await locateOrCreateInstance(t.db as never, tm, first.instanceId, 'claude-code', DEV)
    expect(again.reused).toBe(true)
    expect(again.instanceId).toBe(first.instanceId)
    const n = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM instance_attestation WHERE instance_id = ${first.instanceId}::uuid`
    expect(Number(n[0]!.n)).toBe(1)
  })

  it('(c) a supplied id whose stored env DIFFERS is REJECTED (409) — not silently re-minted', async () => {
    const { instanceId } = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    const before = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM instance_attestation`

    await expect(
      locateOrCreateInstance(t.db as never, tm, instanceId, 'claude-code', SANDBOX),
    ).rejects.toMatchObject({
      statusCode: 409,
      statusMessage: expect.stringContaining('different TokenScope environment'),
    })

    const after = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM instance_attestation`
    expect(Number(after[0]!.n)).toBe(Number(before[0]!.n))
    expect(await storedEnv(instanceId)).toBe('dev')
  })

  it('(d) legacy NULL-env rows are tolerated as same-env AND back-filled on reuse', async () => {
    const { instanceId } = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    await t.client`UPDATE instance_attestation SET deployment_env = NULL WHERE instance_id = ${instanceId}::uuid`
    expect(await storedEnv(instanceId)).toBeNull()

    const reused = await locateOrCreateInstance(t.db as never, tm, instanceId, 'claude-code', SANDBOX)
    expect(reused.reused).toBe(true)
    expect(reused.instanceId).toBe(instanceId)
    expect(await storedEnv(instanceId)).toBe('sandbox')

    await expect(
      locateOrCreateInstance(t.db as never, tm, instanceId, 'claude-code', DEV),
    ).rejects.toMatchObject({ statusCode: 409 })
  })

  it('a supplied id NOT owned by this teammate still falls through to a fresh mint (no leak)', async () => {
    const { instanceId, reused } = await locateOrCreateInstance(t.db as never, tm, randomUUID(), 'claude-code', DEV)
    expect(reused).toBe(false)
    expect(await storedEnv(instanceId)).toBe('dev')
  })
})
