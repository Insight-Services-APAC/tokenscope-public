// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { locateOrCreateProvisionalInstance } from '../../../server/auth/enroll-provision'
import { issueInstanceEmitCredentialTx } from '../../../server/auth/emit-provision'
import { hashSessionToken } from '../../../server/auth/hmac'

let t: TestDb

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'cross-tool-enrol-test-hmac-key-padded-beyond-32'

  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'apac', displayName: 'APAC' })
    .returning()
  await t.db.insert(schema.orgUnit).values({
    regionId: r!.id,
    path: 'apac.unplaced',
    code: '__UNPLACED__',
    displayName: 'Unplaced',
    unitType: 'holding',
    isCostOwningUnit: false,
  })
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function toolOf(instanceId: string): Promise<string | null> {
  const rows = await t.client<
    { tool: string }[]
  >`SELECT tool FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
  return rows[0]?.tool ?? null
}

async function mintEmitCredential(teammateId: string, instanceId: string): Promise<string> {
  const clientId = randomUUID()
  await t.client`
    INSERT INTO oauth_client (client_id, client_secret_hash, client_name, redirect_uris)
    VALUES (${clientId}::uuid, 'test-secret-hash', 'test-cli', ARRAY['http://127.0.0.1/cb'])
  `
  const refreshToken = `rt-${randomUUID()}`
  await t.db.transaction(async (tx) => {
    await issueInstanceEmitCredentialTx(tx as never, teammateId, instanceId, async (db) => {
      await (db as unknown as typeof tx).execute(sql`
        INSERT INTO oauth_token
          (access_token_hash, refresh_token_hash, client_id, teammate_id, scope,
           access_expires_at, refresh_expires_at)
        VALUES (${hashSessionToken(`at-${refreshToken}`)}, ${hashSessionToken(refreshToken)},
                ${clientId}::uuid, ${teammateId}::uuid, 'tokenscope.emit',
                now() + interval '1 hour', now() + interval '90 days')
      `)
      return { clientId, tokens: { refresh_token: refreshToken } }
    })
  })
  return refreshToken
}

async function credentialIsLive(refreshToken: string): Promise<boolean> {
  const rows = await t.client<{ revoked_at: Date | null }[]>`
    SELECT revoked_at FROM oauth_token WHERE refresh_token_hash = ${hashSessionToken(refreshToken)}
  `
  expect(rows.length).toBe(1)
  return rows[0]!.revoked_at === null
}

describe('enrol path — cross-tool device reuse is partitioned, not shared', () => {
  it('a copilot-cli enrol does NOT reuse the claude-code instance for the same (email, device)', async () => {
    const email = 'enrol-tool-1@example.com'
    const device = 'device-enrol-1'

    const claude = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'claude-code',
    )
    if ('capExceeded' in claude) throw new Error('unexpected cap')
    const copilot = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'copilot-cli',
    )
    if ('capExceeded' in copilot) throw new Error('unexpected cap')

    expect(copilot.instanceId).not.toBe(claude.instanceId)
    expect(copilot.teammateId).not.toBe(claude.teammateId)
    const shadows = await t.client<{ email: string }[]>`
      SELECT email FROM teammate WHERE provisional = true AND lower(email) = ${email}
    `
    expect(shadows.length).toBe(2)
    expect(new Set(shadows.map((r) => r.email)).size).toBe(1)
    expect(await toolOf(claude.instanceId)).toBe('claude-code')
    expect(await toolOf(copilot.instanceId)).toBe('copilot-cli')
  })

  it('the claude-code emit credential is STILL LIVE after a copilot-cli enrol — the whole point', async () => {
    const email = 'enrol-tool-2@example.com'
    const device = 'device-enrol-2'

    const claude = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'claude-code',
    )
    if ('capExceeded' in claude) throw new Error('unexpected cap')
    const claudeRefresh = await mintEmitCredential(claude.teammateId, claude.instanceId)
    expect(await credentialIsLive(claudeRefresh)).toBe(true)

    const copilot = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'copilot-cli',
    )
    if ('capExceeded' in copilot) throw new Error('unexpected cap')
    await mintEmitCredential(copilot.teammateId, copilot.instanceId)

    expect(await credentialIsLive(claudeRefresh)).toBe(true)
  })

  it('re-enrolling the SAME tool mints a new instance and leaves the first credential live (TS-EDGE-01)', async () => {
    const email = 'enrol-tool-3@example.com'
    const device = 'device-enrol-3'

    const first = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'copilot-cli',
    )
    if ('capExceeded' in first) throw new Error('unexpected cap')
    const firstRefresh = await mintEmitCredential(first.teammateId, first.instanceId)

    const second = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'copilot-cli',
    )
    if ('capExceeded' in second) throw new Error('unexpected cap')
    await mintEmitCredential(second.teammateId, second.instanceId)

    expect(second.instanceId).not.toBe(first.instanceId)
    expect(await credentialIsLive(firstRefresh)).toBe(true)
  })

  it('rotation on one tool revokes only THAT tool — proving the partition is the thing protecting it', async () => {
    const email = 'enrol-tool-4@example.com'
    const device = 'device-enrol-4'

    const claude = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'claude-code',
    )
    if ('capExceeded' in claude) throw new Error('unexpected cap')
    const copilot = await locateOrCreateProvisionalInstance(
      t.db as never,
      email,
      device,
      'copilot-cli',
    )
    if ('capExceeded' in copilot) throw new Error('unexpected cap')

    const claudeRefresh = await mintEmitCredential(claude.teammateId, claude.instanceId)
    const copilotRefresh = await mintEmitCredential(copilot.teammateId, copilot.instanceId)

    await mintEmitCredential(copilot.teammateId, copilot.instanceId)

    expect(await credentialIsLive(copilotRefresh)).toBe(false)
    expect(await credentialIsLive(claudeRefresh)).toBe(true)
  })
})
