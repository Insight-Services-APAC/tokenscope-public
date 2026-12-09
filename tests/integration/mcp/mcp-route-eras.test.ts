// @vitest-environment node
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sql } from 'drizzle-orm'
import { startTestDb, stopTestDb, type TestDb } from '../helpers/db'
import * as schema from '../../../drizzle/schema'
import type { Session } from '../../../server/utils/auth'
import registerHandler from '../../../server/api/v1/oauth/register.post'
import authorizePostHandler from '../../../server/api/v1/oauth/authorize.post'
import tokenHandler from '../../../server/api/v1/oauth/token.post'
import mcpHandler from '../../../server/api/v1/mcp/[...]'
import { issueEmitCredential } from '../../../server/auth/emit-credential'
import { refreshAccessToken } from '../../../server/auth/oauth'
import {
  callRoute,
  connectRpc,
  McpRpcClient,
  routeWire,
  type RpcClientOptions,
} from '../../helpers/mcp-rpc'

let t: TestDb
let regionId: string
let ouId: string
let teammateId: string
let readToken: string
let tagToken: string

const REDIRECT_URI = 'http://localhost:43117/callback'

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../fixtures/mcp-surface-1.32.json', import.meta.url), 'utf8'),
) as {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  prompts: Array<{
    name: string
    description: string
    arguments?: Array<{ name: string; description?: string; required?: boolean }>
  }>
  texts: Record<string, unknown[]>
}

type AnyHandler = (e: unknown) => Promise<unknown>
const call = (h: unknown, e: unknown) => (h as AnyHandler)(e)

function ev(opts: { method?: string; body?: unknown; session?: Session }) {
  const headers: Record<string, string> = {
    host: 'localhost:3450',
    origin: 'http://localhost:3450',
    'content-type': 'application/json',
  }
  const e = {
    method: opts.method ?? 'POST',
    path: '/x',
    context: { params: {} as Record<string, unknown> },
    node: {
      req: {
        method: opts.method ?? 'POST',
        url: '/x',
        body: opts.body,
        socket: { remoteAddress: '127.0.0.1' },
        headers,
        rawHeaders: Object.entries(headers).flat(),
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
        _ended: false,
        writeHead(status: number, headers?: Record<string, string | string[]>) {
          this.statusCode = status
          if (headers) for (const [k, v] of Object.entries(headers)) this.setHeader(k, v)
          return this
        },
        // why(invariant): the authorize handler answers with sendRedirect, which ends the response in a later tick; a fake without end() throws there, outside any await, and the mint hangs until the hook times out.
        end() {
          this._ended = true
          return this
        },
        get headersSent() {
          return this._ended
        },
      },
    },
  }
  if (opts.session) e.context['__tokenscope_session'] = opts.session
  return e
}

const userSession = (): Session =>
  ({
    teammateId,
    email: 'eras-user@example.com',
    displayName: 'Eras User',
    role: 'developer',
    regionId,
    orgPath: 'er.svc',
  }) as Session

async function mintAccessToken(scope: string): Promise<string> {
  const client = (await call(
    registerHandler,
    ev({ body: { client_name: 'Eras test', redirect_uris: [REDIRECT_URI] } }),
  )) as { client_id: string; client_secret: string }
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const authEv = ev({
    body: {
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      state: randomBytes(8).toString('hex'),
      action: 'approve',
    },
    session: userSession(),
  })
  await call(authorizePostHandler, authEv)
  const loc = authEv.node.res._headers['location'] as string
  const code = new URL(loc).searchParams.get('code')!
  const tok = (await call(
    tokenHandler,
    ev({
      body: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        client_id: client.client_id,
        client_secret: client.client_secret,
      },
    }),
  )) as { access_token: string }
  return tok.access_token
}

beforeAll(async () => {
  t = await startTestDb()
  process.env.DATABASE_URL = t.url
  process.env.NUXT_SESSION_SECRET = 'mcp-eras-test-padded-to-thirty-two-chars!'
  process.env.NUXT_HMAC_SESSION_KEY = 'mcp-eras-test-hmac-key-padded-well-beyond-32-chars'

  const [r] = await t.db.insert(schema.region).values({ code: 'er', displayName: 'Eras Region' }).returning()
  regionId = r!.id
  const [ou] = await t.db
    .insert(schema.orgUnit)
    .values({
      regionId,
      path: 'er.svc',
      code: 'er-svc',
      displayName: 'ER Svc',
      unitType: 'bu',
      isCostOwningUnit: true,
    })
    .returning()
  ouId = ou!.id
  const [tm] = await t.db
    .insert(schema.teammate)
    .values({
      entraOid: 'er-oid-1',
      email: 'eras-user@example.com',
      displayName: 'Eras User',
      role: 'developer',
      regionId,
      orgUnitId: ouId,
    })
    .returning()
  teammateId = tm!.id
  const [p] = await t.db
    .insert(schema.project)
    .values({
      code: 'ERAS-ALPHA',
      codeHash: createHash('sha256').update('ERAS-ALPHA').digest('hex'),
      displayName: 'Eras Alpha',
      type: 'client',
      regionId,
      costOwningUnitId: ouId,
      allocationMode: 'shared_pool',
    })
    .returning()
  await t.db.execute(sql`
    INSERT INTO project_assignment (project_id, teammate_id, effective)
    VALUES (${p!.id}::uuid, ${teammateId}::uuid, tstzrange(now() - interval '1 day', NULL, '[)'))
  `)
  await t.db
    .insert(schema.activityType)
    .values([{ regionId: null, label: 'coding', isStandard: true, sortOrder: 1 }])

  readToken = await mintAccessToken('tokenscope.read')
  tagToken = await mintAccessToken('tokenscope.read tokenscope.tag')
}, 90_000)

afterAll(async () => {
  await stopTestDb(t)
}, 30_000)

const ERAS: Array<{ label: string; opts: RpcClientOptions }> = [
  { label: 'legacy 2025-11-25', opts: { era: 'legacy', protocolVersion: '2025-11-25' } },
  { label: 'legacy 2025-06-18', opts: { era: 'legacy', protocolVersion: '2025-06-18' } },
  { label: 'modern 2026-07-28', opts: { era: 'modern' } },
]

function client(token: string | undefined, opts: RpcClientOptions): McpRpcClient {
  return new McpRpcClient(routeWire({ handler: mcpHandler, token }), opts)
}

function connected(token: string, opts: RpcClientOptions) {
  return connectRpc(routeWire({ handler: mcpHandler, token }), opts)
}

function stripSchemaNoise(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaNoise)
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node as Record<string, unknown>)
        .filter(([k]) => k !== '$schema' && k !== 'additionalProperties')
        .map(([k, v]) => [k, stripSchemaNoise(v)]),
    )
  }
  return node
}

function toolShape(tool: { name: string; description?: string; inputSchema: Record<string, unknown> }) {
  const schemaOf = stripSchemaNoise(tool.inputSchema) as {
    type?: string
    properties?: Record<string, { description?: string }>
    required?: string[]
  }
  const properties = schemaOf.properties ?? {}
  return {
    name: tool.name,
    description: tool.description,
    type: schemaOf.type,
    properties: Object.keys(properties).sort(),
    propertyDescriptions: Object.fromEntries(
      Object.entries(properties).map(([k, v]) => [k, v.description]),
    ),
    required: [...(schemaOf.required ?? [])].sort(),
  }
}

const text = (res: { content: Array<{ text: string }> }) => res.content[0]!.text

const PROMPT_CALLS: Array<{ name: string; arguments: Record<string, string> }> = [
  { name: 'tokenscope-setup', arguments: {} },
  { name: 'tag', arguments: {} },
  { name: 'tag', arguments: { session_id: 'sess-eras-1' } },
  { name: 'project', arguments: {} },
  { name: 'project', arguments: { project: 'ERAS-ALPHA' } },
  { name: 'usage', arguments: {} },
]

const MODERN_ENVELOPE_KEYS = new Set(['_meta', 'resultType'])

function withoutModernEnvelope<T extends object>(result: T): T {
  return Object.fromEntries(Object.entries(result).filter(([k]) => !MODERN_ENVELOPE_KEYS.has(k))) as T
}

async function captureSurface(c: McpRpcClient) {
  const tools = await c.listTools()
  const prompts = await c.listPrompts()
  const calls: Record<string, unknown> = {}
  calls['list_my_projects'] = text(await c.callTool({ name: 'list_my_projects' }))
  calls['list_activity_types'] = text(await c.callTool({ name: 'list_activity_types' }))
  calls['my_usage'] = text(await c.callTool({ name: 'my_usage' }))
  calls['resolve_repo_project hit'] = text(
    await c.callTool({ name: 'resolve_repo_project', arguments: { code: 'ERAS-ALPHA' } }),
  )
  calls['resolve_repo_project miss'] = text(
    await c.callTool({ name: 'resolve_repo_project', arguments: { code: 'NO-SUCH' } }),
  )
  const neither = await c.callTool({ name: 'resolve_repo_project', arguments: {} })
  calls['resolve_repo_project neither'] = [neither.isError, text(neither)]
  const noFields = await c.callTool({ name: 'tag_session', arguments: { session_id: 's' } })
  calls['tag_session neither field'] = [noFields.isError, text(noFields)]
  const notMine = await c.callTool({
    name: 'tag_session',
    arguments: { session_id: 'not-my-session', activity: 'Y' },
  })
  calls['tag_session not owned'] = [notMine.isError, text(notMine)]
  const provision = await c.callTool({ name: 'provision_emit', arguments: {} })
  const provisioned = JSON.parse(text(provision)) as Record<string, unknown>
  calls['provision_emit'] = {
    isError: provision.isError,
    keys: Object.keys(provisioned).sort(),
    tool: provisioned['tool'],
    expires_in: provisioned['expires_in'],
    redeem_url: provisioned['redeem_url'],
    note: provisioned['note'],
  }
  const gets = []
  for (const p of PROMPT_CALLS) {
    gets.push({ ...p, result: withoutModernEnvelope(await c.getPrompt(p)) })
  }
  return { tools, prompts, calls, gets }
}

describe('MCP route: legacy and modern clients see one surface', () => {
  const surfaces = new Map<string, Awaited<ReturnType<typeof captureSurface>>>()

  beforeAll(async () => {
    for (const era of ERAS) {
      surfaces.set(era.label, await captureSurface(await connected(tagToken, era.opts)))
    }
  }, 60_000)

  for (const era of ERAS) {
    describe(era.label, () => {
      it('negotiates through the real route', async () => {
        const c = await connected(readToken, era.opts)
        if (era.opts.era === 'modern') {
          expect(JSON.stringify(c.handshake)).toContain('2026-07-28')
        } else {
          expect(c.handshake).toMatchObject({ protocolVersion: era.opts.protocolVersion })
        }
      })

      it('lists the same tools as the 1.32 fixture: names, descriptions, argument sets, required', () => {
        const all = surfaces.get(era.label)!.tools.tools.map(toolShape)
        const NEWER = ['request_project', 'list_untagged', 'accept_suggestions', 'request_budget']
        for (const n of NEWER) expect(all.map((x) => x.name)).toContain(n)
        const got = all.filter((x) => !NEWER.includes(x.name))
        const want = FIXTURE.tools.map(toolShape)
        expect(got.map((x) => x.name).sort()).toEqual(want.map((x) => x.name).sort())
        for (const w of want) expect(got.find((x) => x.name === w.name)).toEqual(w)
      })

      it('lists the same prompts as the 1.32 fixture: names, descriptions, arguments', () => {
        const every = surfaces.get(era.label)!.prompts.prompts
        expect(every.map((p) => p.name)).toContain('how-we-attribute')
        const got = every.filter((p) => p.name !== 'how-we-attribute')
        expect(got.map((p) => p.name).sort()).toEqual(FIXTURE.prompts.map((p) => p.name).sort())
        for (const w of FIXTURE.prompts) {
          const g = got.find((p) => p.name === w.name)!
          expect(g.description).toBe(w.description)
          expect(g.arguments ?? []).toEqual(w.arguments ?? [])
        }
      })

      it('every prompt answers one user text message', () => {
        for (const g of surfaces.get(era.label)!.gets) {
          expect(g.result.messages).toHaveLength(1)
          expect(g.result.messages[0]!.role).toBe('user')
          expect(g.result.messages[0]!.content.type).toBe('text')
          expect(g.result.messages[0]!.content.text.length).toBeGreaterThan(200)
        }
      })
    })
  }

  it('the project and usage prompt texts are byte-identical to the 1.32 fixture on both eras (the setup and tag texts changed on purpose)', () => {
    for (const era of ERAS) {
      const gets = surfaces.get(era.label)!.gets
      for (const name of ['project', 'usage']) {
        const bare = gets.find((g) => g.name === name && Object.keys(g.arguments).length === 0)!
        expect(bare.result.messages).toEqual(FIXTURE.texts[name])
      }
    }
  })

  it('every tool call and prompt text is equal across eras', () => {
    const [first, ...rest] = ERAS.map((e) => surfaces.get(e.label)!)
    for (const other of rest) {
      expect(other.calls).toEqual(first!.calls)
      expect(other.gets).toEqual(first!.gets)
      expect(other.tools.tools.map(toolShape)).toEqual(first!.tools.tools.map(toolShape))
      expect(other.prompts.prompts).toEqual(first!.prompts.prompts)
    }
  })

  it('tool answers carry today’s content (not just equal to each other)', () => {
    const s = surfaces.get('modern 2026-07-28')!
    expect(JSON.parse(String(s.calls['list_my_projects'])).projects[0].code).toBe('ERAS-ALPHA')
    expect(s.calls['tag_session neither field']).toEqual([
      true,
      'Provide project_id and/or activity (null to clear).',
    ])
    expect(s.calls['resolve_repo_project neither']).toEqual([
      true,
      'Provide a project code or code_hash to resolve.',
    ])
  })

  it('a modern client that declares no elicitation gets the same tag_session answer', async () => {
    const c = await connected(tagToken, { era: 'modern', clientCapabilities: {} })
    const res = await c.callTool({ name: 'tag_session', arguments: { session_id: 's' } })
    expect(res.isError).toBe(true)
    expect(text(res)).toBe('Provide project_id and/or activity (null to clear).')
  })

  it('a modern client that declares form elicitation can still read every list', async () => {
    const c = await connected(tagToken, { era: 'modern', clientCapabilities: { elicitation: { form: {} } } })
    expect((await c.listTools()).tools).toHaveLength(FIXTURE.tools.length + 4)
    expect((await c.listPrompts()).prompts).toHaveLength(FIXTURE.prompts.length + 1)
  })

  it('a read-only token is refused by tag_session on both eras, naming the missing scope', async () => {
    for (const era of ERAS) {
      const c = await connected(readToken, era.opts)
      const res = await c.callTool({ name: 'tag_session', arguments: { session_id: 'x', activity: 'Y' } })
      expect(res.isError).toBe(true)
      expect(text(res)).toContain('tokenscope.tag')
    }
  })
})

describe('MCP route: gates run before the SDK, on both eras', () => {
  const PUBLIC_HOST = 'tokenscope.example.com'
  const TOPOLOGY_KEYS = [
    'APP_PUBLIC_ORIGIN',
    'AZURE_FRONT_DOOR_ID',
    'CONTAINER_APP_NAME',
    'CONTAINER_APP_ENV_DNS_SUFFIX',
    'CONTAINER_APP_HOSTNAME',
  ] as const

  async function withTopology(env: Partial<Record<string, string>>, fn: () => Promise<void>) {
    const saved = new Map(TOPOLOGY_KEYS.map((k) => [k, process.env[k]]))
    for (const k of TOPOLOGY_KEYS) Reflect.deleteProperty(process.env, k)
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v
    try {
      await fn()
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) Reflect.deleteProperty(process.env, k)
        else process.env[k] = v
      }
    }
  }

  for (const era of ERAS) {
    describe(era.label, () => {
      it('no bearer: 401 with the resource_metadata challenge', async () => {
        const res = await client(undefined, era.opts).rpc('tools/list')
        expect(res.status).toBe(401)
        expect(res.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource')
      })

      it('a token without tokenscope.read: 403 insufficient_scope', async () => {
        const cred = await issueEmitCredential(t.db as never, teammateId)
        const refreshed = await refreshAccessToken(t.db as never, cred.tokens.refresh_token, cred.clientId)
        const res = await client(refreshed.access_token, era.opts).rpc('tools/list')
        expect(res.status).toBe(403)
        expect(res.headers.get('www-authenticate')).toContain('insufficient_scope')
      })

      it('a foreign Origin: 403 with a JSON-RPC error body', async () => {
        const c = client(readToken, era.opts)
        const res = await c.rpc('tools/list', {}, { headers: { origin: 'http://evil.example' } })
        expect(res.status).toBe(403)
        expect(res.message?.error?.code).toBe(-32000)
        expect(res.message?.error?.message).toMatch(/Invalid Origin/)
      })

      it('the right host with a different port is a foreign Origin (exact match, not hostname)', async () => {
        const c = client(readToken, era.opts)
        const res = await c.rpc('tools/list', {}, { headers: { origin: 'http://localhost:9999' } })
        expect(res.status).toBe(403)
      })

      it('no Origin and the matching Origin are both served', async () => {
        const c = client(readToken, era.opts)
        expect((await c.rpc('tools/list', {}, { dropHeaders: ['origin'] })).status).toBe(200)
        expect((await c.rpc('tools/list')).status).toBe(200)
      })

      it('an unrelated Host: 403 Invalid Host header, decided before auth', async () => {
        await withTopology({ APP_PUBLIC_ORIGIN: `https://${PUBLIC_HOST}` }, async () => {
          const bad = await client(undefined, era.opts).rpc(
            'tools/list',
            {},
            { headers: { host: 'attacker.example' }, dropHeaders: ['origin'] },
          )
          expect(bad.status).toBe(403)
          expect(bad.message?.error?.message).toMatch(/Invalid Host header/)
          const good = await client(readToken, era.opts).rpc(
            'tools/list',
            {},
            { headers: { host: PUBLIC_HOST }, dropHeaders: ['origin'] },
          )
          expect(good.status).toBe(200)
        })
      })
    })
  }

  it('GET answers 405: the stateless transport has no stream to offer', async () => {
    const res = await callRoute(mcpHandler, {
      method: 'GET',
      headers: { authorization: `Bearer ${readToken}` },
    })
    expect(res.status).toBe(405)
  })

  it('a POST that is not JSON is refused by the SDK content-type check', async () => {
    const res = await callRoute(mcpHandler, {
      headers: { authorization: `Bearer ${readToken}`, 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(415)
  })
})
