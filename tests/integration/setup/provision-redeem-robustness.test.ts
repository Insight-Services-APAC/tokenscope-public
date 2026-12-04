// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'
import { connectDirect, type McpRpcClient } from '../../helpers/mcp-rpc'
import redeemHandler from '../../../server/api/v1/setup/redeem.post'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'robustness-test-padded-to-thirty-two-chars!'
  process.env.NUXT_HMAC_SESSION_KEY = 'robustness-test-hmac-key-padded-well-beyond-32-chars'

  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'rb', displayName: 'RB Region' })
    .returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'rb.svc',
      code: 'rb-svc',
      displayName: 'RB Svc',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  ouId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'rb-oid-1',
      email: 'rb-user@example.com',
      displayName: 'RB User',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  teammateId = tm!.id
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function bearerTeammate(): BearerTeammate {
  return {
    teammateId,
    email: 'rb-user@example.com',
    displayName: 'RB User',
    role: 'developer',
    regionId,
    // why(rls): orgPath must match the org_unit the teammate sits in; machine-rls fails closed on an empty path.
    orgPath: 'rb.svc',
    scope: 'tokenscope.read tokenscope.tag',
  }
}

async function connectClient(): Promise<McpRpcClient> {
  return connectDirect(t.db as never, bearerTeammate())
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text: string }> }).content
  return JSON.parse(content.find((c) => c.type === 'text')!.text)
}
const isErr = (res: unknown) => (res as { isError?: boolean }).isError === true

async function provision(client: McpRpcClient, instanceId?: string) {
  const res = await client.callTool({
    name: 'provision_emit',
    arguments: instanceId ? { instance_id: instanceId } : {},
  })
  return { res, body: parseToolJson(res) }
}

function ev(body: unknown, host = 'localhost:3450') {
  const headers: Record<string, string> = { host }
  return {
    method: 'POST',
    path: '/x',
    context: { params: {} },
    node: {
      req: {
        method: 'POST',
        url: '/x',
        body,
        get headers() {
          return { ...headers, 'content-type': 'application/json' }
        },
      },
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
async function redeem(body: unknown, host?: string) {
  return redeemHandler(ev(body, host) as unknown as Parameters<typeof redeemHandler>[0])
}

async function blockAudit(eventType: string) {
  await t.client.unsafe(
    `ALTER TABLE audit_event ADD CONSTRAINT test_block_audit CHECK (event_type <> '${eventType}') NOT VALID`,
  )
}
async function unblockAudit() {
  await t.client.unsafe(`ALTER TABLE audit_event DROP CONSTRAINT IF EXISTS test_block_audit`)
}

async function redeemableHandoffs(instanceId: string): Promise<number> {
  const rows = await t.client<{ n: string }[]>`
    SELECT COUNT(*)::text AS n FROM emit_handoff
     WHERE instance_id = ${instanceId}::uuid AND consumed_at IS NULL AND expires_at > now()`
  return Number(rows[0]!.n)
}

async function liveEmitCredentials(instanceId: string): Promise<number> {
  const rows = await t.client<{ n: string }[]>`
    SELECT COUNT(*)::text AS n FROM oauth_token
     WHERE instance_id = ${instanceId}::uuid AND scope = 'tokenscope.emit' AND revoked_at IS NULL`
  return Number(rows[0]!.n)
}

describe('AUTH-1 — /setup/redeem rolls back to a redeemable handoff on failure', () => {
  it('an audit failure mid-redeem leaves the handoff redeemable and the OLD credential live; retry succeeds', async () => {
    const client = await connectClient()

    const first = await provision(client)
    const instanceId = first.body.instance_id as string
    await redeem({ handoff_code: first.body.handoff_code as string })
    expect(await liveEmitCredentials(instanceId)).toBe(1)

    const second = await provision(client, instanceId)
    await client.close()
    const handoffCode = second.body.handoff_code as string
    expect(await redeemableHandoffs(instanceId)).toBe(1)

    await blockAudit('emit-provisioned')
    try {
      await expect(redeem({ handoff_code: handoffCode })).rejects.toThrow()

      expect(await redeemableHandoffs(instanceId)).toBe(1)
      expect(await liveEmitCredentials(instanceId)).toBe(1)
      const revoked = await t.client<{ n: string }[]>`
        SELECT COUNT(*)::text AS n FROM oauth_token
         WHERE instance_id = ${instanceId}::uuid AND revoked_at IS NOT NULL`
      expect(Number(revoked[0]!.n)).toBe(0)
    } finally {
      await unblockAudit()
    }

    const out = (await redeem({ handoff_code: handoffCode })) as { oauth_refresh_token: string }
    expect(out.oauth_refresh_token).toMatch(/.{20,}/)
    expect(await liveEmitCredentials(instanceId)).toBe(1)
    expect(await redeemableHandoffs(instanceId)).toBe(0)
  })
})

describe('AUTH-2 — provision_emit revoke→mint→audit is one serialized transaction', () => {
  it('two CONCURRENT provisions for the same instance leave exactly ONE redeemable handoff', async () => {
    const clientA = await connectClient()
    const clientB = await connectClient()

    const seed = await provision(clientA)
    const instanceId = seed.body.instance_id as string

    const [a, b] = await Promise.all([
      provision(clientA, instanceId),
      provision(clientB, instanceId),
    ])
    await clientA.close()
    await clientB.close()

    expect(isErr(a.res)).toBe(false)
    expect(isErr(b.res)).toBe(false)
    expect(a.body.instance_id).toBe(instanceId)
    expect(b.body.instance_id).toBe(instanceId)

    expect(await redeemableHandoffs(instanceId)).toBe(1)
  })

  it('an audit failure rolls the fresh handoff back — the PRIOR handoff stays redeemable, no orphan', async () => {
    const client = await connectClient()
    const first = await provision(client)
    const instanceId = first.body.instance_id as string
    const firstCode = first.body.handoff_code as string
    expect(await redeemableHandoffs(instanceId)).toBe(1)

    await blockAudit('emit-handoff-minted')
    try {
      const failed = await client.callTool({
        name: 'provision_emit',
        arguments: { instance_id: instanceId },
      })
      expect(isErr(failed)).toBe(true)

      expect(await redeemableHandoffs(instanceId)).toBe(1)
    } finally {
      await unblockAudit()
    }
    await client.close()

    const out = (await redeem({ handoff_code: firstCode })) as { instance_id: string }
    expect(out.instance_id).toBe(instanceId)
  })
})

describe('AUTH-1b — an untrusted origin costs the caller nothing', () => {
  it('refuses before consuming the handoff, leaving it redeemable and the old credential live', async () => {
    const client = await connectClient()
    const first = await provision(client)
    const instanceId = first.body.instance_id as string
    await redeem({ handoff_code: first.body.handoff_code as string })
    const credentialsBefore = await liveEmitCredentials(instanceId)

    const second = await provision(client, instanceId)
    const handoffCode = second.body.handoff_code as string
    expect(await redeemableHandoffs(instanceId)).toBe(1)

    const priorOrigin = process.env.APP_PUBLIC_ORIGIN
    const priorFd = process.env.AZURE_FRONT_DOOR_ID
    delete process.env.APP_PUBLIC_ORIGIN
    delete process.env.AZURE_FRONT_DOOR_ID
    try {
      await expect(
        redeem({ handoff_code: handoffCode }, 'internal.a1b2c3.eastus.azurecontainerapps.io'),
      ).rejects.toMatchObject({ statusCode: 500 })

      expect(await redeemableHandoffs(instanceId)).toBe(1)
      expect(await liveEmitCredentials(instanceId)).toBe(credentialsBefore)
    } finally {
      if (priorOrigin === undefined) delete process.env.APP_PUBLIC_ORIGIN
      else process.env.APP_PUBLIC_ORIGIN = priorOrigin
      if (priorFd === undefined) delete process.env.AZURE_FRONT_DOOR_ID
      else process.env.AZURE_FRONT_DOOR_ID = priorFd
    }

    process.env.APP_PUBLIC_ORIGIN = 'https://tokenscope.example.com'
    try {
      await redeem({ handoff_code: handoffCode }, 'internal.a1b2c3.eastus.azurecontainerapps.io')
      expect(await redeemableHandoffs(instanceId)).toBe(0)
    } finally {
      delete process.env.APP_PUBLIC_ORIGIN
    }
  })
})

describe('AUTH-1c — an unserveable stored tool is refused, and refusing costs nothing', () => {
  it('redeem 409s on an unknown tool instead of handing back a Claude bundle', async () => {
    const client = await connectClient()
    const first = await provision(client)
    const instanceId = first.body.instance_id as string
    await redeem({ handoff_code: first.body.handoff_code as string })
    expect(await liveEmitCredentials(instanceId)).toBe(1)

    const second = await provision(client, instanceId)
    const code = second.body.handoff_code as string

    await t.client.unsafe(
      `ALTER TABLE instance_attestation DISABLE TRIGGER instance_attestation_tool_nonblank`,
    )
    try {
      await t.client`UPDATE instance_attestation SET tool = 'vim' WHERE instance_id = ${instanceId}::uuid`
    } finally {
      await t.client.unsafe(
        `ALTER TABLE instance_attestation ENABLE TRIGGER instance_attestation_tool_nonblank`,
      )
    }

    await expect(redeem({ handoff_code: code })).rejects.toMatchObject({ statusCode: 409 })

    expect(await redeemableHandoffs(instanceId)).toBe(1)
    expect(await liveEmitCredentials(instanceId)).toBe(1)
  })

  it('the same redeem succeeds when the tool IS serveable (anti-vacuity control)', async () => {
    const client = await connectClient()
    const first = await provision(client)
    const instanceId = first.body.instance_id as string
    await redeem({ handoff_code: first.body.handoff_code as string })
    const second = await provision(client, instanceId)
    await expect(redeem({ handoff_code: second.body.handoff_code as string })).resolves.toBeTruthy()
    expect(await redeemableHandoffs(instanceId)).toBe(0)
  })
})
