// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import type { BearerTeammate } from '../../../server/auth/oauth-bearer'
import { requireOAuthBearer } from '../../../server/auth/oauth-bearer'
import { refreshAccessToken } from '../../../server/auth/oauth'
import { connectDirect, type McpRpcClient } from '../../helpers/mcp-rpc'
import redeemHandler from '../../../server/api/v1/setup/redeem.post'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string
let otherTeammateId: string

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'provision-test-padded-to-thirty-two-chars!!'
  process.env.NUXT_HMAC_SESSION_KEY = 'provision-test-hmac-key-padded-well-beyond-32-chars'

  const [r] = await t.db
    .insert(schema.region)
    .values({ code: 'pe', displayName: 'PE Region' })
    .returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'pe.svc',
      code: 'pe-svc',
      displayName: 'PE Svc',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  ouId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'pe-oid-1',
      email: 'pe-user@example.com',
      displayName: 'PE User',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  teammateId = tm!.id
  const [other] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'pe-oid-2',
      email: 'pe-other@example.com',
      displayName: 'PE Other',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  otherTeammateId = other!.id
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

function bearerTeammate(opts: { teammateId: string; scope?: string }): BearerTeammate {
  return {
    teammateId: opts.teammateId,
    email: 'pe-user@example.com',
    displayName: 'PE User',
    role: 'developer',
    regionId,
    // why(rls): orgPath must match the org_unit the teammate sits in; machine-rls fails closed on an empty path.
    orgPath: 'pe.svc',
    scope: opts.scope ?? 'tokenscope.read tokenscope.tag',
    instanceId: null,
    clientId: null,
  }
}

async function connectClient(teammate: BearerTeammate, publicOrigin?: string): Promise<McpRpcClient> {
  return connectDirect(t.db as never, teammate, { publicOrigin })
}

function parseToolJson(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text: string }> }).content
  return JSON.parse(content.find((c) => c.type === 'text')!.text)
}
const isErr = (res: unknown) => (res as { isError?: boolean }).isError === true
const errText = (res: unknown) => (res as { content: Array<{ text: string }> }).content[0]!.text

async function callProvision(client: McpRpcClient, instanceId?: string) {
  return client.callTool({
    name: 'provision_emit',
    arguments: instanceId ? { instance_id: instanceId } : {},
  })
}
async function provision(client: McpRpcClient, instanceId?: string) {
  const res = await callProvision(client, instanceId)
  return { res, body: parseToolJson(res) }
}

function ev(body: unknown, extraHeaders: Record<string, string | string[]> = {}) {
  const headers: Record<string, string | string[]> = { host: 'localhost:3450', ...extraHeaders }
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
async function redeem(body: unknown, extraHeaders: Record<string, string | string[]> = {}) {
  return redeemHandler(ev(body, extraHeaders) as unknown as Parameters<typeof redeemHandler>[0])
}
function bearerEvFor(token: string) {
  return {
    node: {
      req: {
        method: 'GET',
        url: '/x',
        headers: { authorization: `Bearer ${token}`, host: 'localhost:3450' },
      },
      res: {
        _headers: {} as Record<string, string>,
        statusCode: 200,
        getHeader() {},
        setHeader() {},
        removeHeader() {},
        appendHeader() {},
        get headersSent() {
          return false
        },
      },
    },
  }
}

describe('provision_emit MCP tool', () => {
  it('is listed alongside the other tools', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const { tools } = await client.listTools()
    expect(tools.map((x) => x.name)).toContain('provision_emit')
    await client.close()
  })

  it('creates the instance_attestation and returns a handoff — NOT the durable refresh token', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const { body } = await provision(client)

    expect(body.handoff_code).toMatch(/.{20,}/)
    expect(body.redeem_url).toBe('/api/v1/setup/redeem')
    expect(body.expires_in).toBe(300)
    expect(typeof body.instance_id).toBe('string')

    const serialized = JSON.stringify(body)
    expect(serialized).not.toMatch(/refresh_token/i)
    expect(serialized).not.toMatch(/oauth_refresh/i)
    expect(serialized).not.toMatch(/OTEL_/)

    const att = await t.client<
      {
        teammate_id: string
        state: string
        oid: string
        region_id: string
        org_unit_id: string
        project_code_hash: string | null
        ts_actual_end: Date | null
      }[]
    >`
      SELECT teammate_id::text AS teammate_id, attestation_state AS state, principal_oid AS oid,
             region_id::text AS region_id, org_unit_id::text AS org_unit_id,
             project_code_hash, ts_actual_end
        FROM instance_attestation WHERE instance_id = ${body.instance_id as string}::uuid`
    expect(att[0]).toMatchObject({
      teammate_id: teammateId,
      state: 'unassigned',
      oid: 'pe-oid-1',
      region_id: regionId,
      org_unit_id: ouId,
      project_code_hash: null,
      ts_actual_end: null,
    })

    const ho = await t.client<{ code_hash: string; consumed_at: Date | null }[]>`
      SELECT code_hash, consumed_at FROM emit_handoff WHERE instance_id = ${body.instance_id as string}::uuid`
    expect(ho).toHaveLength(1)
    expect(ho[0]!.code_hash).not.toBe(body.handoff_code)
    expect(ho[0]!.consumed_at).toBeNull()
    await client.close()
  })

  it('addresses the handoff at the SERVER that minted it when the origin is known', async () => {
    const origin = 'https://tokenscope.example.test'
    const client = await connectClient(bearerTeammate({ teammateId }), origin)
    const { body } = await provision(client)

    expect(body.redeem_url).toBe(`${origin}/api/v1/setup/redeem`)

    const command = String(body.redeem_command ?? '')
    expect(command).toContain('--api-base "$2"')
    expect(command.trimEnd()).toMatch(new RegExp(`"${origin}"$`))
    expect(command).not.toMatch(/""\s*$/)
  })

  it('falls back to a relative redeem URL when the origin is NOT trustworthy', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const { body } = await provision(client)
    expect(body.redeem_url).toBe('/api/v1/setup/redeem')
    expect(String(body.redeem_command ?? '')).not.toContain('--api-base')
  })

  it('the note names the local helpers and never suggests calling redeem_url directly', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const claude = String((await provision(client)).body.note ?? '')
    const copilotRes = await client.callTool({ name: 'provision_emit', arguments: { tool: 'copilot-cli' } })
    const copilot = String(parseToolJson(copilotRes).note ?? '')
    await client.close()

    expect(claude).toContain('claude-redeem.mjs')
    expect(claude).toContain('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <plugin>/scripts/claude-redeem.ps1')
    expect(claude).not.toMatch(/(?<!\/WindowsPowerShell\/v1\.0\/)powershell\.exe\s+-/)
    expect(copilot).toContain('copilot-redeem.mjs')
    expect(copilot).not.toContain('claude-redeem')
    for (const note of [claude, copilot]) {
      expect(note).not.toMatch(/\bPOST \{?handoff_code/i)
      expect(note).not.toMatch(/to redeem_url from/i)
      expect(note).toMatch(/Never call redeem_url yourself/)
    }
  })

  it('is idempotent for a repeated instance_id — reuses the instance, no unbounded creds/handoffs', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const first = await provision(client)
    const id = first.body.instance_id as string

    await provision(client, id)
    await provision(client, id)
    const last = await provision(client, id)
    expect(last.body.instance_id).toBe(id)

    const atts = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM instance_attestation WHERE instance_id = ${id}::uuid`
    expect(Number(atts[0]!.n)).toBe(1)

    const live = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM emit_handoff
       WHERE instance_id = ${id}::uuid AND consumed_at IS NULL AND expires_at > now()`
    expect(Number(live[0]!.n)).toBe(1)
    await client.close()
  })

  it('a supplied instance_id owned by ANOTHER teammate is NOT adopted — a fresh instance is minted', async () => {
    const otherClient = await connectClient(
      bearerTeammate({ teammateId: otherTeammateId, scope: 'tokenscope.read' }),
    )
    const otherProv = await provision(otherClient)
    const otherId = otherProv.body.instance_id as string
    await otherClient.close()

    const client = await connectClient(bearerTeammate({ teammateId }))
    const { body } = await provision(client, otherId)
    expect(body.instance_id).not.toBe(otherId)
    const own = await t.client<{ teammate_id: string }[]>`
      SELECT teammate_id::text AS teammate_id FROM instance_attestation WHERE instance_id = ${otherId}::uuid`
    expect(own[0]!.teammate_id).toBe(otherTeammateId)
    await client.close()
  })

  it('is REJECTED for an emit-only bearer (the isolation invariant — read→emit is one-way)', async () => {
    const client = await connectClient(bearerTeammate({ teammateId, scope: 'tokenscope.emit' }))
    const before = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM emit_handoff`
    const res = await callProvision(client)
    expect(isErr(res)).toBe(true)
    expect(errText(res)).toContain('tokenscope.read')
    const after = await t.client<{ n: string }[]>`SELECT COUNT(*)::text AS n FROM emit_handoff`
    expect(Number(after[0]!.n)).toBe(Number(before[0]!.n))
    await client.close()
  })
})

describe('setup/redeem endpoint', () => {
  async function freshHandoff() {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const { body } = await provision(client)
    await client.close()
    return body as { instance_id: string; handoff_code: string }
  }

  it('redeems a valid handoff → durable emit credential + a well-formed OTel bundle', async () => {
    const { instance_id, handoff_code } = await freshHandoff()
    const out = (await redeem({ handoff_code, instance_id })) as {
      instance_id: string
      oauth_refresh_token: string
      oauth_token_endpoint: string
      oauth_client_id: string
      unassigned: boolean
      telemetry: { claude: Record<string, string> }
    }

    expect(out.instance_id).toBe(instance_id)
    expect(out.oauth_refresh_token).toMatch(/.{20,}/)
    expect(out.oauth_token_endpoint).toContain('/api/v1/oauth/token')
    expect(out.oauth_client_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(out.unassigned).toBe(true)

    const c = out.telemetry.claude
    expect(c.OTEL_LOGS_EXPORTER).toBe('otlp')
    expect(c.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL).toBe('http/protobuf')
    expect(c.otel_headers_helper_url).toContain(`/api/v1/instances/${instance_id}/bearer`)
    expect(c.OTEL_RESOURCE_ATTRIBUTES).toContain(`tokenscope.instance_id=${instance_id}`)
    expect(c.OTEL_RESOURCE_ATTRIBUTES).toContain('tool=claude-code')
    expect(c.OTEL_RESOURCE_ATTRIBUTES).not.toContain('project.code_hash')
  })

  it('the minted emit credential is EMIT-scoped ONLY (no read/tag/widening) and bound to the instance', async () => {
    const { instance_id, handoff_code } = await freshHandoff()
    const out = (await redeem({ handoff_code })) as {
      oauth_refresh_token: string
      oauth_client_id: string
    }

    const refreshed = await refreshAccessToken(
      t.db as never,
      out.oauth_refresh_token,
      out.oauth_client_id,
    )
    expect(refreshed.scope).toBe('tokenscope.emit')

    const tm = await requireOAuthBearer(
      bearerEvFor(refreshed.access_token) as never,
      'tokenscope.emit',
      t.db as never,
    )
    expect(tm.teammateId).toBe(teammateId)
    await expect(
      requireOAuthBearer(
        bearerEvFor(refreshed.access_token) as never,
        'tokenscope.read',
        t.db as never,
      ),
    ).rejects.toMatchObject({ statusCode: 401 })

    const rows = await t.client<{ instance_id: string | null; scope: string }[]>`
      SELECT instance_id::text AS instance_id, scope FROM oauth_token
       WHERE instance_id = ${instance_id}::uuid AND revoked_at IS NULL`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ instance_id, scope: 'tokenscope.emit' })
  })

  it('re-provision + redeem rotates the prior emit credential — only ONE live per instance', async () => {
    const client = await connectClient(bearerTeammate({ teammateId }))
    const first = await provision(client)
    const id = first.body.instance_id as string
    await redeem({ handoff_code: first.body.handoff_code as string })

    const second = await provision(client, id)
    await redeem({ handoff_code: second.body.handoff_code as string })
    await client.close()

    const live = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM oauth_token
       WHERE instance_id = ${id}::uuid AND scope = 'tokenscope.emit' AND revoked_at IS NULL`
    expect(Number(live[0]!.n)).toBe(1)
    const revoked = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM oauth_token
       WHERE instance_id = ${id}::uuid AND revoked_at IS NOT NULL`
    expect(Number(revoked[0]!.n)).toBeGreaterThanOrEqual(1)
  })

  async function setupModeOf(instanceId: string): Promise<string | null> {
    const [row] = await t.client<{ setup_mode: string | null }[]>`
      SELECT setup_mode FROM instance_attestation WHERE instance_id = ${instanceId}::uuid`
    return row!.setup_mode
  }

  it('records X-TokenScope-Setup-Mode (mig 0150) — and the LATEST redeem wins, including a silent one', async () => {
    const first = await freshHandoff()
    await redeem({ handoff_code: first.handoff_code }, { 'x-tokenscope-setup-mode': 'emit-only' })
    expect(await setupModeOf(first.instance_id)).toBe('emit-only')

    const client = await connectClient(bearerTeammate({ teammateId }))
    const { body: second } = await provision(client, first.instance_id)
    await client.close()
    expect(second.instance_id).toBe(first.instance_id)
    await redeem({ handoff_code: second.handoff_code as string }, { 'x-tokenscope-setup-mode': 'full' })
    expect(await setupModeOf(first.instance_id)).toBe('full')

    const c2 = await connectClient(bearerTeammate({ teammateId }))
    const { body: third } = await provision(c2, first.instance_id)
    await c2.close()
    await redeem({ handoff_code: third.handoff_code as string })
    expect(await setupModeOf(first.instance_id)).toBeNull()
  })

  it.each(['degraded', 'FULL', 'full; DROP TABLE x', ''])(
    'an unrecognised setup mode %j is stored as NULL and the redeem still succeeds',
    async (mode) => {
      const { instance_id, handoff_code } = await freshHandoff()
      const out = (await redeem({ handoff_code }, { 'x-tokenscope-setup-mode': mode })) as { instance_id: string }
      expect(out.instance_id).toBe(instance_id)
      expect(await setupModeOf(instance_id)).toBeNull()
    },
  )

  it('rejects an unknown handoff (401)', async () => {
    await expect(
      redeem({ handoff_code: 'no-such-handoff-code-value-1234567890' }),
    ).rejects.toMatchObject({ statusCode: 401 })
  })

  it('rejects an already-used handoff — single-use (401 on the second redeem)', async () => {
    const { handoff_code } = await freshHandoff()
    await redeem({ handoff_code })
    await expect(redeem({ handoff_code })).rejects.toMatchObject({ statusCode: 401 })
  })

  it('rejects an expired handoff (401)', async () => {
    const { handoff_code } = await freshHandoff()
    await t.client.unsafe(
      `UPDATE emit_handoff SET expires_at = now() - interval '1 minute' WHERE consumed_at IS NULL`,
    )
    await expect(redeem({ handoff_code })).rejects.toMatchObject({ statusCode: 401 })
  })

  it('rejects an instance_id that does not match the handoff binding (401)', async () => {
    const { handoff_code } = await freshHandoff()
    await expect(redeem({ handoff_code, instance_id: randomUUID() })).rejects.toMatchObject({
      statusCode: 401,
    })
  })

  it('sets Cache-Control: no-store on the response', async () => {
    const { handoff_code } = await freshHandoff()
    const e = ev({ handoff_code })
    await redeemHandler(e as unknown as Parameters<typeof redeemHandler>[0])
    const cc = (e as { node: { res: { _headers: Record<string, string | string[]> } } }).node.res
      ._headers['cache-control']
    expect(cc).toBe('no-store')
  })
})

//
describe('provision_emit — per-teammate live-instance cap (fix 4)', () => {
  const ORIG_PER_TEAMMATE = process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE
  const ORIG_GLOBAL = process.env.MAX_LIVE_EMIT_INSTANCES

  let capSeq = 0
  async function freshCapTeammate(): Promise<string> {
    capSeq += 1
    const [tm] = await t.db
      .insert(schema.teammate)
      .values({
        entraOid: `pe-oid-cap-${capSeq}`,
        email: `pe-cap-${capSeq}@example.com`,
        displayName: 'PE Cap',
        role: 'developer',
        regionId,
        orgUnitId: ouId,
      })
      .returning()
    return tm!.id
  }

  afterEach(() => {
    if (ORIG_PER_TEAMMATE === undefined) delete process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE
    else process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = ORIG_PER_TEAMMATE
    if (ORIG_GLOBAL === undefined) delete process.env.MAX_LIVE_EMIT_INSTANCES
    else process.env.MAX_LIVE_EMIT_INSTANCES = ORIG_GLOBAL
  })

  async function liveInstanceCount(teammate: string): Promise<number> {
    const rows = await t.client<{ n: string }[]>`
      SELECT COUNT(*)::text AS n FROM instance_attestation
       WHERE teammate_id = ${teammate}::uuid AND ts_actual_end IS NULL AND ts_purged IS NULL`
    return Number(rows[0]!.n)
  }

  it('looping past the cap returns a quota-exceeded tool error, with NO extra attestation created', async () => {
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '3'
    const capTeammateId = await freshCapTeammate()
    const client = await connectClient(bearerTeammate({ teammateId: capTeammateId }))

    for (let i = 0; i < 3; i++) {
      const res = await callProvision(client)
      expect(isErr(res)).toBe(false)
    }
    expect(await liveInstanceCount(capTeammateId)).toBe(3)

    const overflow = await callProvision(client)
    expect(isErr(overflow)).toBe(true)
    expect(errText(overflow)).toMatch(/limit/i)
    expect(await liveInstanceCount(capTeammateId)).toBe(3)
    await client.close()
  })

  it('re-provisioning an EXISTING live instance still succeeds AT the cap (idempotent reuse never consumes quota)', async () => {
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '1'
    const capTeammateId = await freshCapTeammate()
    const client = await connectClient(bearerTeammate({ teammateId: capTeammateId }))

    const first = await provision(client)
    expect(isErr(first.res)).toBe(false)
    expect(await liveInstanceCount(capTeammateId)).toBe(1)

    const again = await provision(client, first.body.instance_id as string)
    expect(isErr(again.res)).toBe(false)
    expect(again.body.instance_id).toBe(first.body.instance_id)
    expect(await liveInstanceCount(capTeammateId)).toBe(1)

    const overflow = await callProvision(client)
    expect(isErr(overflow)).toBe(true)
    await client.close()
  })

  it('ended instances do not consume quota', async () => {
    process.env.MAX_LIVE_EMIT_INSTANCES_PER_TEAMMATE = '1'
    const capTeammateId = await freshCapTeammate()
    const client = await connectClient(bearerTeammate({ teammateId: capTeammateId }))

    const first = await provision(client)
    expect(await liveInstanceCount(capTeammateId)).toBe(1)
    await t.client.unsafe(
      `UPDATE instance_attestation SET ts_actual_end = now() WHERE instance_id = '${first.body.instance_id}'`,
    )
    expect(await liveInstanceCount(capTeammateId)).toBe(0)

    const second = await provision(client)
    expect(isErr(second.res)).toBe(false)
    expect(second.body.instance_id).not.toBe(first.body.instance_id)
    expect(await liveInstanceCount(capTeammateId)).toBe(1)
    await client.close()
  })
})
