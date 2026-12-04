// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import {
  locateOrCreateInstance,
  issueInstanceEmitCredentialTx,
  requireEmitTool,
  EMIT_TOOLS,
  type ProvisioningTeammate,
} from '../../../server/auth/emit-provision'
import { hashSessionToken } from '../../../server/auth/hmac'

let t: TestDb
let tm: ProvisioningTeammate

const DEV = 'dev'

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_HMAC_SESSION_KEY = 'cross-tool-guard-test-hmac-key-padded-beyond-32'

  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'ct', displayName: 'CT Region' })
    .returning()
  const regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'ct.svc',
      code: 'ct-svc',
      displayName: 'CT Svc',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  const ouId = ou!.id
  const [teammate] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'ct-oid-1',
      email: 'ct-user@example.com',
      displayName: 'CT User',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  tm = {
    teammateId: teammate!.id,
    principalOid: 'ct-oid-1',
    email: 'ct-user@example.com',
    regionId,
    orgUnitId: ouId,
  }
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

async function storedTool(instanceId: string): Promise<string | null> {
  const rows = await t.client<{ tool: string | null }[]>`
    SELECT tool FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
  return rows[0]?.tool ?? null
}

describe('cross-tool device-reuse guard', () => {
  it('mint stamps the requested tool', async () => {
    const a = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    const b = await locateOrCreateInstance(t.db as never, tm, undefined, 'copilot-cli', DEV)
    expect(await storedTool(a.instanceId)).toBe('claude-code')
    expect(await storedTool(b.instanceId)).toBe('copilot-cli')
  })

  it('same-tool reuse still returns the existing instance', async () => {
    const first = await locateOrCreateInstance(t.db as never, tm, undefined, 'copilot-cli', DEV)
    const again = await locateOrCreateInstance(
      t.db as never,
      tm,
      first.instanceId,
      'copilot-cli',
      DEV,
    )
    expect(again.reused).toBe(true)
    expect(again.instanceId).toBe(first.instanceId)
  })

  it('provisioning a claude-code instance as copilot-cli is REJECTED (409), not reused', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )
    const before = await t.client<
      { n: string }[]
    >`SELECT COUNT(*)::text AS n FROM instance_attestation`

    await expect(
      locateOrCreateInstance(t.db as never, tm, instanceId, 'copilot-cli', DEV),
    ).rejects.toMatchObject({
      statusCode: 409,
      statusMessage: expect.stringContaining('already provisioned for'),
    })

    const after = await t.client<
      { n: string }[]
    >`SELECT COUNT(*)::text AS n FROM instance_attestation`
    expect(Number(after[0]!.n)).toBe(Number(before[0]!.n))
    expect(await storedTool(instanceId)).toBe('claude-code')
  })

  it('the reverse direction is rejected too (copilot-cli instance provisioned as claude-code)', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'copilot-cli',
      DEV,
    )
    await expect(
      locateOrCreateInstance(t.db as never, tm, instanceId, 'claude-code', DEV),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(await storedTool(instanceId)).toBe('copilot-cli')
  })

  it('a degenerate BLANK tool fails CLOSED — refused, never adopted', async () => {
    //
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )
    await t.client`DROP TRIGGER instance_attestation_tool_nonblank ON instance_attestation`
    try {
      await t.client`UPDATE instance_attestation SET tool = '   ' WHERE instance_id = ${instanceId}::uuid`

      await expect(
        locateOrCreateInstance(t.db as never, tm, instanceId, 'copilot-cli', DEV),
      ).rejects.toMatchObject({ statusCode: 409 })

      expect((await storedTool(instanceId))?.trim()).toBe('')
    } finally {
      await t.client`UPDATE instance_attestation SET tool = 'claude-code' WHERE instance_id = ${instanceId}::uuid`
      await t.client`
        CREATE TRIGGER instance_attestation_tool_nonblank
          BEFORE INSERT OR UPDATE OF tool ON instance_attestation
          FOR EACH ROW EXECUTE FUNCTION instance_attestation_tool_nonblank()`
    }
  })

  it('migration 0099 forbids a blank tool at the database level', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )
    await expect(
      t.client`UPDATE instance_attestation SET tool = '' WHERE instance_id = ${instanceId}::uuid`,
    ).rejects.toThrow(/tool must be non-blank/)
  })

  it('a legacy blank row can still be ENDED and maintained (why a trigger, not a CHECK)', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )
    await t.client`DROP TRIGGER instance_attestation_tool_nonblank ON instance_attestation`
    try {
      await t.client`UPDATE instance_attestation SET tool = '' WHERE instance_id = ${instanceId}::uuid`
    } finally {
      await t.client`
        CREATE TRIGGER instance_attestation_tool_nonblank
          BEFORE INSERT OR UPDATE OF tool ON instance_attestation
          FOR EACH ROW EXECUTE FUNCTION instance_attestation_tool_nonblank()`
    }

    await t.client`UPDATE instance_attestation SET ts_actual_end = NOW() WHERE instance_id = ${instanceId}::uuid`
    const [ended] = await t.client<{ ts_actual_end: Date | null }[]>`
      SELECT ts_actual_end FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
    expect(ended?.ts_actual_end).not.toBeNull()

    await t.client`UPDATE instance_attestation SET raw_project_code = 'maintained' WHERE instance_id = ${instanceId}::uuid`

    const [row] = await t.client<{ tool: string }[]>`
      SELECT tool FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
    expect(row?.tool).toBe('')

    await expect(
      t.client`UPDATE instance_attestation SET tool = '' WHERE instance_id = ${instanceId}::uuid`,
    ).rejects.toThrow(/tool must be non-blank/)
  })

  it('the claude-code emit credential survives a REJECTED copilot-cli provision', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )

    const clientId = randomUUID()
    await t.client`
      INSERT INTO oauth_client (client_id, client_secret_hash, client_name, redirect_uris)
      VALUES (${clientId}::uuid, 'test-secret-hash', 'test-cli', ARRAY['http://127.0.0.1/cb'])
    `
    const refreshToken = `rt-${randomUUID()}`
    await t.db.transaction(async (tx) => {
      await issueInstanceEmitCredentialTx(tx as never, tm.teammateId, instanceId, async (db) => {
        await (db as unknown as typeof tx).execute(sql`
          INSERT INTO oauth_token
            (access_token_hash, refresh_token_hash, client_id, teammate_id, scope,
             access_expires_at, refresh_expires_at)
          VALUES (${hashSessionToken(`at-${refreshToken}`)}, ${hashSessionToken(refreshToken)},
                  ${clientId}::uuid, ${tm.teammateId}::uuid, 'tokenscope.emit',
                  now() + interval '1 hour', now() + interval '90 days')
        `)
        return { clientId, tokens: { refresh_token: refreshToken } }
      })
    })

    const live = async () => {
      const rows = await t.client<{ revoked_at: Date | null }[]>`
        SELECT revoked_at FROM oauth_token WHERE refresh_token_hash = ${hashSessionToken(refreshToken)}
      `
      expect(rows.length).toBe(1)
      return rows[0]!.revoked_at === null
    }
    expect(await live()).toBe(true)

    await expect(
      locateOrCreateInstance(t.db as never, tm, instanceId, 'copilot-cli', DEV),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(await live()).toBe(true)
  })
})

describe('closed tool set', () => {
  it('the trigger refuses an unknown tool on INSERT', async () => {
    const id = randomUUID()
    await expect(
      t.client`
        INSERT INTO instance_attestation (instance_id, teammate_id, tool, deployment_env)
        VALUES (${id}::uuid, ${tm.teammateId}::uuid, 'vim', ${DEV})
      `,
    ).rejects.toThrow(/must be one of claude-code, copilot-cli/)

    const rows = await t.client<
      { n: string }[]
    >`SELECT COUNT(*)::text AS n FROM instance_attestation WHERE instance_id = ${id}::uuid`
    expect(Number(rows[0]!.n)).toBe(0)
  })

  it('the trigger refuses an unknown tool on UPDATE of an existing good row', async () => {
    const { instanceId } = await locateOrCreateInstance(
      t.db as never,
      tm,
      undefined,
      'claude-code',
      DEV,
    )
    await expect(
      t.client`UPDATE instance_attestation SET tool = 'emacs' WHERE instance_id = ${instanceId}::uuid`,
    ).rejects.toThrow(/must be one of claude-code, copilot-cli/)
    expect(await storedTool(instanceId)).toBe('claude-code')
  })

  it('the trigger still permits both known tools (anti-vacuity control)', async () => {
    const a = await locateOrCreateInstance(t.db as never, tm, undefined, 'claude-code', DEV)
    const b = await locateOrCreateInstance(t.db as never, tm, undefined, 'copilot-cli', DEV)
    expect(await storedTool(a.instanceId)).toBe('claude-code')
    expect(await storedTool(b.instanceId)).toBe('copilot-cli')
  })

  it('requireEmitTool refuses an unknown stored tool rather than serving a Claude bundle', () => {
    expect(() => requireEmitTool('vim')).toThrowError(expect.objectContaining({ statusCode: 409 }))
    const served = ((): string | null => {
      try {
        return requireEmitTool('vim')
      } catch {
        return null
      }
    })()
    expect(served).toBeNull()
  })

  it('the DB trigger accepts exactly EMIT_TOOLS, no more and no less', () => {
    const migration = readFileSync(
      join(process.cwd(), 'drizzle', 'migrations', '0100_instance_tool_known.sql'),
      'utf8',
    )
    const inClause = /NEW\.tool NOT IN \(([^)]*)\)/.exec(migration)
    expect(inClause, 'the closed-set check is gone from the migration').not.toBeNull()
    const sqlTools = [...inClause![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1])
    expect(sqlTools.length).toBeGreaterThan(0)
    expect([...sqlTools].sort()).toEqual([...EMIT_TOOLS].sort())
  })

  it('requireEmitTool reads NULL as claude-code and passes both known tools through', () => {
    expect(requireEmitTool(null)).toBe('claude-code')
    expect(requireEmitTool(undefined)).toBe('claude-code')
    expect(requireEmitTool('claude-code')).toBe('claude-code')
    expect(requireEmitTool('copilot-cli')).toBe('copilot-cli')
  })
})
