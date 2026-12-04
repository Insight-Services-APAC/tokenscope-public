import { Socket } from 'node:net'
import { IncomingMessage, ServerResponse } from 'node:http'
import { createEvent, type H3Event } from 'h3'
import {
  createMcpHandler,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type AuthInfo,
} from '@modelcontextprotocol/server'
import { createMcpServer } from '../../server/utils/mcp'
import type { BearerTeammate } from '../../server/auth/oauth-bearer'

export type McpEra = 'legacy' | 'modern'

export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'] as const
export const MODERN_PROTOCOL_VERSION = '2026-07-28'

export const MCP_TEST_ORIGIN = 'http://localhost:3450'

export interface WireRequest {
  method?: string
  headers?: Record<string, string>
  dropHeaders?: string[]
  body?: unknown
}

export interface WireResponse {
  status: number
  headers: Headers
  text: string
  json: unknown
  thrown?: { statusCode: number; statusMessage?: string }
}

export interface McpWire {
  send(req: WireRequest): Promise<WireResponse>
  close(): Promise<void>
}

type JsonRpcMessage = {
  jsonrpc: '2.0'
  id?: number | string | null
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

function parseBody(contentType: string, text: string): unknown {
  if (text === '') return undefined
  if (contentType.includes('text/event-stream')) {
    const messages: unknown[] = []
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n')
      if (data) messages.push(JSON.parse(data))
    }
    const answer = messages.find((m) => (m as JsonRpcMessage).id !== undefined)
    return answer ?? messages[messages.length - 1]
  }
  try {
    return JSON.parse(text)
  } catch {
    // absent-ok: a non-JSON body (a plain-text 4xx) simply has no JSON-RPC message
    return undefined
  }
}

async function toWire(res: Response): Promise<WireResponse> {
  const text = await res.text()
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: parseBody(res.headers.get('content-type') ?? '', text),
  }
}

function lowerHeaders(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]))
}

function requestBodyText(body: unknown): string | undefined {
  if (body === undefined) return undefined
  return typeof body === 'string' ? body : JSON.stringify(body)
}

export function mcpEvent(req: WireRequest & { path?: string }): H3Event {
  const headers = lowerHeaders({
    host: 'localhost:3450',
    origin: MCP_TEST_ORIGIN,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    ...(req.headers ?? {}),
  })
  for (const h of req.dropHeaders ?? []) Reflect.deleteProperty(headers, h.toLowerCase())
  const nodeReq = new IncomingMessage(new Socket())
  nodeReq.method = req.method ?? 'POST'
  nodeReq.url = req.path ?? '/api/v1/mcp'
  nodeReq.headers = headers
  const payload = requestBodyText(req.body)
  if (payload !== undefined) nodeReq.push(Buffer.from(payload))
  nodeReq.push(null)
  return createEvent(nodeReq, new ServerResponse(nodeReq))
}

export function resultHeaders(event: H3Event): Headers {
  const out = new Headers()
  for (const [k, v] of Object.entries(event.node.res.getHeaders())) {
    if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(', ') : String(v))
  }
  return out
}

export async function callRoute(
  handler: unknown,
  req: WireRequest & { path?: string },
): Promise<WireResponse & { event: H3Event }> {
  const event = mcpEvent(req)
  try {
    const out = await (handler as (e: H3Event) => unknown)(event)
    if (out instanceof Response) return { ...(await toWire(out)), event }
    const text = JSON.stringify(out ?? null)
    return {
      status: event.node.res.statusCode,
      headers: resultHeaders(event),
      text,
      json: out,
      event,
    }
  } catch (err) {
    const e = err as { statusCode?: number; statusMessage?: string; message?: string }
    if (typeof e?.statusCode !== 'number') throw err
    return {
      status: e.statusCode,
      headers: resultHeaders(event),
      text: e.statusMessage ?? '',
      json: undefined,
      thrown: { statusCode: e.statusCode, statusMessage: e.statusMessage },
      event,
    }
  }
}

export function routeWire(opts: {
  handler: unknown
  token?: string
  headers?: Record<string, string>
}): McpWire {
  return {
    async send(req) {
      const auth = opts.token ? { authorization: `Bearer ${opts.token}` } : {}
      const res = await callRoute(opts.handler, {
        ...req,
        headers: { ...auth, ...(opts.headers ?? {}), ...(req.headers ?? {}) },
      })
      return {
        status: res.status,
        headers: res.headers,
        text: res.text,
        json: res.json,
        ...(res.thrown ? { thrown: res.thrown } : {}),
      }
    },
    async close() {},
  }
}

export function authInfoFor(teammate: BearerTeammate, publicOrigin?: string): AuthInfo {
  return {
    token: '',
    clientId: teammate.clientId ?? 'tokenscope',
    scopes: teammate.scope.split(' ').filter(Boolean),
    extra: { teammate, ...(publicOrigin ? { publicOrigin } : {}) },
  }
}

export function directWire(opts: {
  db: Parameters<typeof createMcpServer>[0]
  teammate: BearerTeammate
  publicOrigin?: string
}): McpWire {
  const handler = createMcpHandler(
    (ctx) =>
      createMcpServer(
        opts.db,
        typeof ctx.authInfo?.extra?.publicOrigin === 'string'
          ? ctx.authInfo.extra.publicOrigin
          : undefined,
      ),
    { legacy: 'stateless' },
  )
  const authInfo = authInfoFor(opts.teammate, opts.publicOrigin)
  return {
    async send(req) {
      const headers = lowerHeaders({
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(req.headers ?? {}),
      })
      for (const h of req.dropHeaders ?? []) Reflect.deleteProperty(headers, h.toLowerCase())
      const payload = requestBodyText(req.body)
      const res = await handler.fetch(
        new Request(`${MCP_TEST_ORIGIN}/api/v1/mcp`, {
          method: req.method ?? 'POST',
          headers,
          ...(payload !== undefined ? { body: payload } : {}),
        }),
        { authInfo },
      )
      return toWire(res)
    },
    close: () => handler.close(),
  }
}

export class McpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface RpcClientOptions {
  era?: McpEra
  protocolVersion?: string
  clientCapabilities?: Record<string, unknown>
  clientInfo?: { name: string; version: string }
}

type ToolsListed = { tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }> }
type PromptsListed = {
  prompts: Array<{
    name: string
    description?: string
    arguments?: Array<{ name: string; description?: string; required?: boolean }>
  }>
}
type PromptGot = { messages: Array<{ role: string; content: { type: string; text: string } }> }
type ToolResult = {
  content: Array<{ type: string; text: string }>
  isError?: boolean
  resultType?: string
  inputRequests?: Record<string, { method?: string; params?: { message?: string; requestedSchema?: Record<string, unknown>; url?: string } }>
  requestState?: string
}

// why(invariant): the SDK's Mcp-Name table (SEP-2243): the header must mirror this body field, or the request is refused before dispatch.
const NAME_HEADER_FIELD: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
}

function headerValue(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?base64?${Buffer.from(v, 'utf8').toString('base64')}?=`
}

export class McpRpcClient {
  readonly era: McpEra
  protocolVersion: string
  private nextId = 1
  private negotiated: string | undefined
  handshake: Record<string, unknown> | undefined

  constructor(
    readonly wire: McpWire,
    private readonly opts: RpcClientOptions = {},
  ) {
    this.era = opts.era ?? 'legacy'
    this.protocolVersion =
      opts.protocolVersion ??
      (this.era === 'modern' ? MODERN_PROTOCOL_VERSION : LEGACY_PROTOCOL_VERSIONS[0])
  }

  private get clientInfo() {
    return this.opts.clientInfo ?? { name: 'test-client', version: '1.0.0' }
  }

  async rpc(
    method: string,
    params: Record<string, unknown> = {},
    extra: Pick<WireRequest, 'headers' | 'dropHeaders'> = {},
  ): Promise<WireResponse & { message: JsonRpcMessage | undefined }> {
    const headers: Record<string, string> = {}
    let sent = params
    if (this.era === 'modern') {
      sent = {
        ...params,
        _meta: {
          ...((params._meta as Record<string, unknown> | undefined) ?? {}),
          [PROTOCOL_VERSION_META_KEY]: this.protocolVersion,
          [CLIENT_INFO_META_KEY]: this.clientInfo,
          [CLIENT_CAPABILITIES_META_KEY]: this.opts.clientCapabilities ?? {},
        },
      }
      headers['mcp-protocol-version'] = this.protocolVersion
      headers['mcp-method'] = method
      const nameField = Object.hasOwn(NAME_HEADER_FIELD, method) ? NAME_HEADER_FIELD[method] : undefined
      const nameValue = nameField ? params[nameField] : undefined
      if (typeof nameValue === 'string') headers['mcp-name'] = headerValue(nameValue)
    } else if (this.negotiated) {
      headers['mcp-protocol-version'] = this.negotiated
    }
    const wire = await this.wire.send({
      body: { jsonrpc: '2.0', id: this.nextId++, method, params: sent },
      headers: { ...headers, ...(extra.headers ?? {}) },
      ...(extra.dropHeaders ? { dropHeaders: extra.dropHeaders } : {}),
    })
    return { ...wire, message: wire.json as JsonRpcMessage | undefined }
  }

  async request<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await this.rpc(method, params)
    if (!res.message) {
      throw new Error(`${method}: HTTP ${res.status} with no JSON-RPC body: ${res.text.slice(0, 200)}`)
    }
    if (res.message.error) {
      throw new McpRpcError(res.message.error.code, res.message.error.message, res.message.error.data)
    }
    return res.message.result as T
  }

  async connect(): Promise<this> {
    if (this.era === 'modern') {
      this.handshake = await this.request('server/discover')
      return this
    }
    const init = await this.request<{ protocolVersion: string }>('initialize', {
      protocolVersion: this.protocolVersion,
      capabilities: this.opts.clientCapabilities ?? {},
      clientInfo: this.clientInfo,
    })
    this.handshake = init
    this.negotiated = init.protocolVersion
    const ack = await this.wire.send({
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      headers: { 'mcp-protocol-version': this.negotiated },
    })
    if (ack.status !== 202) throw new Error(`notifications/initialized answered HTTP ${ack.status}`)
    return this
  }

  listTools(): Promise<ToolsListed> {
    return this.request('tools/list')
  }

  callTool(p: {
    name: string
    arguments?: Record<string, unknown>
    inputResponses?: Record<string, unknown>
    requestState?: string
  }): Promise<ToolResult> {
    return this.request('tools/call', {
      name: p.name,
      arguments: p.arguments ?? {},
      ...(p.inputResponses ? { inputResponses: p.inputResponses } : {}),
      ...(p.requestState ? { requestState: p.requestState } : {}),
    })
  }

  listSkills(): Promise<{ skills: Array<{ uri: string; name?: string }> }> {
    return this.request('skills/list')
  }

  readResource(uri: string): Promise<{ contents: Array<{ uri: string; text?: string }> }> {
    return this.request('resources/read', { uri })
  }

  listPrompts(): Promise<PromptsListed> {
    return this.request('prompts/list')
  }

  getPrompt(p: { name: string; arguments?: Record<string, string> }): Promise<PromptGot> {
    return this.request('prompts/get', { name: p.name, arguments: p.arguments ?? {} })
  }

  close(): Promise<void> {
    return this.wire.close()
  }
}

export async function connectRpc(wire: McpWire, opts: RpcClientOptions = {}): Promise<McpRpcClient> {
  return new McpRpcClient(wire, opts).connect()
}

export async function connectDirect(
  db: Parameters<typeof createMcpServer>[0],
  teammate: BearerTeammate,
  opts: RpcClientOptions & { publicOrigin?: string } = {},
): Promise<McpRpcClient> {
  const { publicOrigin, ...clientOpts } = opts
  return connectRpc(directWire({ db, teammate, publicOrigin }), clientOpts)
}
